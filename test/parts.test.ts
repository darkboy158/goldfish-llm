import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAddress } from "../src/address.ts";
import { readError } from "../src/chat.ts";
import { look, settle, type Evidence } from "../src/judge.ts";
import { buildPrompt, findCodes } from "../src/prompt.ts";
import { chooseLook, safe } from "../src/style.ts";
import { judgeTool } from "../src/tools.ts";
import type { Reply } from "../src/types.ts";
import { run } from "./run.ts";

test("addresses people really type", () => {
  const same = ["http://localhost:11434", "localhost:11434", "11434", "http://localhost:11434/", "http://localhost:11434/v1", "http://localhost:11434/v1/", "http://localhost:11434/v1/chat/completions"];
  for (const a of same) assert.equal(parseAddress(a).api, "http://localhost:11434/v1", a);
  assert.equal(parseAddress("https://openrouter.ai/api/v1").api, "https://openrouter.ai/api/v1");
  assert.equal(parseAddress("http://0.0.0.0:8000").api, "http://127.0.0.1:8000/v1");
  assert.throws(() => parseAddress("ftp://x"));
  assert.throws(() => parseAddress("http://user:pw@localhost"));
  assert.throws(() => parseAddress("http://"));
});

test("which addresses are on your own network", () => {
  for (const a of ["localhost:1", "127.0.0.1:1", "[::1]:1", "192.168.1.4:1", "10.0.0.3:1", "172.20.0.2:1", "100.101.102.103:1", "gpu-box:1", "gpu.local:1", "http://[fd00::1]:80"]) assert.equal(parseAddress(a).near, true, a);
  for (const a of ["https://api.example.com", "8.8.8.8:1", "172.32.0.1:1", "100.128.0.1:1", "http://localhost.example.com", "http://10.example.com", "http://[2001:db8::1]"]) assert.equal(parseAddress(a).near, false, a);
});

test("errors about size, in the words of each server", () => {
  const sizes: [string, number | undefined][] = [
    [`{"error":{"code":400,"message":"request (5000 tokens) exceeds the available context size (4096 tokens), try increasing it","type":"exceed_context_size_error","n_prompt_tokens":5000,"n_ctx":4096}}`, 4096],
    [`{"error":{"message":"Input length (17000) exceeds model's maximum context length (16384).","type":"BadRequestError","param":null,"code":400}}`, 16384],
    [`{"error":{"message":"This model's maximum context length is 8,192 tokens. However, your prompt contains 90000 characters","type":"BadRequestError"}}`, 8192],
    [`{"error":{"message":"the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length"}}`, undefined],
    [`{"error":"The number of tokens to keep from the initial prompt is greater than the context length."}`, undefined],
    [`{"error":{"message":"too long","code":"context_length_exceeded"}}`, undefined],
  ];
  for (const [body, limit] of sizes) {
    const e = readError(400, body);
    assert.equal(e.kind, "context", body);
    assert.equal(e.limit, limit, body);
  }
});

test("errors that only look like size errors", () => {
  const cases: [number, string, string][] = [
    [429, `{"error":{"message":"Rate limit reached: 30000 tokens per minute exceeded"}}`, "money"],
    [400, `{"error":{"message":"You exceeded your current quota of tokens"}}`, "money"],
    [401, `{"error":{"message":"Invalid API Key"}}`, "auth"],
    [404, `{"error":{"message":"model \\"x\\" not found, try pulling it first"}}`, "model"],
    [400, `{"error":{"message":"registry.ollama.ai/library/x does not support tools"}}`, "tools"],
    [500, `model runner has unexpectedly stopped`, "other"],
    [502, `<html><body>Bad gateway</body></html>`, "other"],
  ];
  for (const [status, body, kind] of cases) assert.equal(readError(status, body).kind, kind, body);
});

const quiet = { text: "none", thinking: "", finish: "stop" };
const all = { red: true, blue: true, white: true, green: true, yellow: true };
const ev = (x: Partial<Evidence>): Evidence => ({ shape: "chat", sent: 5000, counted: 5000, codes: all, reply: quiet, room: 160, ...x });

test("reading one answer", () => {
  assert.equal(look(ev({})), "read");
  assert.equal(look(ev({ counted: undefined })), "read");
  assert.equal(look(ev({ counted: 4800 })), "read", "a small difference in the count is normal");
  assert.equal(look(ev({ counted: 4000 })), "count-low");
  assert.equal(look(ev({ counted: 4000, codes: { ...all, green: false } })), "cut-middle");
  assert.equal(look(ev({ codes: { ...all, green: false } })), "part-missing");
  assert.equal(look(ev({ counted: 4000, codes: { ...all, white: false } })), "cut-middle");
  assert.equal(look(ev({ counted: undefined, codes: { ...all, white: false } })), "part-missing", "without a count, a missing middle is not 'read'");
  assert.equal(look(ev({ counted: undefined, codes: { ...all, yellow: false } })), "part-missing");
  assert.equal(look(ev({ counted: 4000, codes: { ...all, blue: false } })), "cut-start");
  assert.equal(look(ev({ codes: { ...all, blue: false } })), "start-missing");
  assert.equal(look(ev({ shape: "start", codes: { ...all, red: false } })), "start-missing");
  assert.equal(look(ev({ codes: { red: false, blue: false, white: false, green: false, yellow: false } })), "no-answer");
  assert.equal(look(ev({ counted: 4000, codes: { red: false, blue: false, white: false, green: false, yellow: false } })), "cut-unknown");
  const none = { red: false, blue: false, white: false, green: false, yellow: false };
  assert.equal(look(ev({ codes: none, reply: { ...quiet, finish: "length", outTokens: 9 } })), "no-room");
  assert.equal(look(ev({ codes: none, reply: { ...quiet, finish: "length", outTokens: 160 } })), "no-answer", "a talkative model is not a full context");
  assert.equal(look(ev({ codes: none, reply: { ...quiet, text: "", finish: "length", outTokens: 0 } })), "stopped");
});

test("two signals must agree before the server is blamed", () => {
  const base = { sent: 5000, modelCanRepeat: true };
  assert.equal(settle("start-missing", { ...base, counted: 5000, setting: 32_768 }).result, "forgot");
  assert.equal(settle("start-missing", { ...base, counted: 5000, setting: 4096 }).result, "unclear");
  assert.equal(settle("start-missing", { ...base, counted: 5000 }).result, "unclear");
  assert.equal(settle("start-missing", { ...base, setting: 4096 }).result, "cut");
  assert.equal(settle("start-missing", { ...base, setting: 4096, modelCanRepeat: false }).result, "unclear");
  assert.equal(settle("start-missing", base).result, "unclear");
  assert.equal(settle("part-missing", { ...base, setting: 4096 }).result, "cut");
  assert.equal(settle("part-missing", { ...base, counted: 5000, setting: 4096 }).result, "unclear", "above the setting, a full count does not explain a missing middle");
  assert.equal(settle("part-missing", { ...base, counted: 5000, setting: 32_768 }).result, "kept", "a missed middle with a full count and room to spare is the model's miss");
  assert.equal(settle("part-missing", base).result, "unclear");
  assert.equal(settle("cut-start", { ...base, counted: 4000 }).result, "cut");
});

test("the long prompt holds each code once, in the right place, and new codes every time", () => {
  for (const shape of ["chat", "start"] as const) {
    const p = buildPrompt(shape, 200);
    const text = p.messages.map((m) => m.content).join("\n");
    for (const code of Object.values(p.codes)) assert.equal(text.split(code).length, 2);
    const at = (["red", "blue", "white", "green", "yellow"] as const).map((n) => text.indexOf(p.codes[n]));
    assert.deepEqual(at, [...at].sort((a, b) => a - b));
    assert.ok(p.messages.at(-1)!.content.includes(p.codes.yellow));
    assert.notDeepEqual(p.codes, buildPrompt(shape, 200).codes);
  }
  const chat = buildPrompt("chat", 200);
  assert.ok(!chat.messages[0]!.content.includes(chat.codes.blue), "the blue code must not sit in the protected system message");
});

test("finding codes in answers", () => {
  const codes = { red: "123456", blue: "222333", white: "444888", green: "987654", yellow: "555111" };
  assert.deepEqual(findCodes(codes, "red 123456, blue: 222 333, white 444888, green 987,654"), { red: true, blue: true, white: true, green: true, yellow: false });
  assert.deepEqual(findCodes(codes, "red 12345, blue 000000"), { red: false, blue: false, white: false, green: false, yellow: false });
});

test("tool calls that are fine must not be called broken", () => {
  const reply = (x: Partial<Reply>): Reply => ({ ok: true, status: 200, text: "", thinking: "", toolCalls: [], ms: 1, streamed: true, ...x });
  const call = (args: string, name = "read_file") => reply({ toolCalls: [{ id: "1", name, args }] });
  assert.equal(judgeTool(call(`{"path":"./notes/todo.txt"}`)).state, "works");
  assert.equal(judgeTool(call(`{ "path": "notes\\\\todo.txt", "encoding": "utf8" }`)).state, "works");
  assert.equal(judgeTool(reply({ text: "Let me look.", toolCalls: [{ name: "read_file", args: `{"path":"notes/todo.txt"}` }] })).state, "works");
  assert.equal(judgeTool(reply({ text: "I cannot read files." })).state, "not-called");
  assert.equal(judgeTool(reply({ text: `I would call read_file with the path notes/todo.txt.` })).state, "not-called");
  assert.equal(judgeTool(reply({ text: `[TOOL_CALLS] [{"name": "read_file", "arguments": {}}]` })).state, "printed-as-text");
});

test("colour rules", () => {
  const base = { tty: true, depth: 8, env: {}, platform: "linux" };
  assert.equal(chooseLook(base).color, 256);
  assert.equal(chooseLook({ ...base, depth: 4 }).color, 16);
  assert.equal(chooseLook({ ...base, tty: false }).color, 0);
  assert.equal(chooseLook({ ...base, env: { NO_COLOR: "1" } }).color, 0);
  assert.equal(chooseLook({ ...base, env: { TERM: "dumb" } }).color, 0);
  assert.equal(chooseLook({ ...base, tty: false, env: { FORCE_COLOR: "1" } }).color, 16);
  assert.equal(chooseLook({ ...base, env: { LANG: "C" } }).ascii, true);
  assert.equal(chooseLook({ ...base, env: { LANG: "en_US.UTF-8" } }).ascii, false);
});

test("text from a server cannot send control codes to the terminal", () => {
  assert.equal(safe("a\x1b[2Jb\x07\x9b"), "a [2Jb  ");
});

test("command line mistakes are explained, with exit code 3", async () => {
  for (const [args, message] of [
    [["localhost:1", "--max", "abc"], /--max needs a whole number/],
    [["localhost:1", "--nope"], /Unknown option/],
    [["a", "b"], /One address at a time/],
    [["localhost:1", "--key-env", "sk-1234-abcd"], /NAME of an environment variable/],
    [["localhost:1"], /Nothing answers at http:\/\/localhost:1/],
  ] as [string[], RegExp][]) {
    const r = await run(args);
    assert.equal(r.code, 3);
    assert.match(r.err, message);
    assert.equal(r.out, "");
  }
  assert.equal((await run(["--help"])).code, 0);
  assert.equal((await run([])).code, 3);
});

test("an address on the internet: nothing is sent without a yes", async () => {
  // example.invalid can never exist, so this also shows the order: reach first, then ask.
  const r = await run(["https://api.example.invalid", "--model", "x"]);
  assert.equal(r.code, 3);
  const j = await run(["https://api.example.invalid", "--model", "x", "--json"]);
  assert.equal(JSON.parse(j.out).exitCode, 3);
});
