/** goldfish against simulated servers. Each server is built from its source code or documentation, see docs/SOURCES.md. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Chat } from "../src/chat.ts";
import { measure } from "../src/measure.ts";
import { against, run, shown } from "./run.ts";
import { TOKENIZERS } from "./sims/model.ts";
import { rules, startSim, type SimSpec } from "./sims/server.ts";

const ollama: SimSpec = { face: "ollama", ctx: 4096, rule: rules.ollamaTemplate, claims: 262_144 };
const near = (got: number | null, want: number, off = 0.1) => assert.ok(got !== null && Math.abs(got - want) / want <= off, `got ${got}, want about ${want}`);

test("Ollama with the 4k default: cuts silently, in both shapes, and half of a long system prompt is gone", async () => {
  const r = await against(ollama);
  assert.equal(r.verdict, "cuts");
  assert.equal(r.overflow, "cuts-silently");
  assert.equal(r.reads.tokens, 4096);
  assert.equal(r.claims, 262_144);
  assert.equal(r.exitCode, 1);
  const chat = r.probes.find((p) => p.shape === "chat" && p.result === "cut")!;
  assert.deepEqual(chat.codes, { red: true, blue: false, white: true, green: true, yellow: true }, "system message and newest messages survive, the oldest message does not");
  const start = r.probes.find((p) => p.shape === "start")!;
  assert.equal(start.codes.red, false, "the start of the agent's instructions is lost");
  near(start.counted!, 2048, 0.05);
  assert.match(JSON.stringify(r.fixes), /OLLAMA_CONTEXT_LENGTH=64000/);
});

test("Ollama vision model: cuts a chat silently but refuses a long system prompt", async () => {
  const r = await against({ ...ollama, rule: rules.ollamaNoShift });
  assert.equal(r.verdict, "cuts");
  assert.equal(r.probes.find((p) => p.shape === "start")!.result, "refused");
});

test("Ollama model with its GGUF template: the error of llama-server is understood", async () => {
  const r = await against({ ...ollama, rule: rules.ollamaNative });
  assert.equal(r.verdict, "cuts");
  assert.equal(r.probes.find((p) => p.shape === "start")!.limit, 4096);
});

test("Ollama with num_ctx pinned in the model file: the fix is a new Modelfile, not the environment variable", async () => {
  const r = await against({ ...ollama, ctx: 8192, pinned: true });
  assert.equal(r.reads.tokens, 8192);
  assert.match(JSON.stringify(r.fixes), /PARAMETER num_ctx 64000/);
  assert.doesNotMatch(JSON.stringify(r.fixes), /OLLAMA_CONTEXT_LENGTH/);
});

test("Ollama set to 64k: nothing lost, no fix, exit code 0", async () => {
  const r = await against({ ...ollama, ctx: 65_536 });
  assert.equal(r.verdict, "ok");
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.fixes, []);
  assert.equal(r.overflow, "not-reached");
  near(r.testedUpTo, 36_700, 0.02);
});

test("Ollama set to 64k with --full: finds the limit at 64k", async () => {
  const r = await against({ ...ollama, ctx: 65_536, claims: 262_144 }, ["--max", "80000"]);
  assert.equal(r.verdict, "cuts");
  assert.equal(r.reads.tokens, 65_536);
});

test("a server that is set to everything the model can read is not a problem", async () => {
  const r = await against({ ...ollama, ctx: 8192, claims: 8192 });
  assert.equal(r.verdict, "ok");
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.fixes, []);
});

test("llama.cpp: returns an error that names the size", async () => {
  const r = await against({ face: "llamacpp", ctx: 8192, rule: rules.llamacpp });
  assert.equal(r.verdict, "refuses");
  assert.equal(r.reads.tokens, 8192);
  assert.equal(r.server.kind, "llamacpp");
  assert.match(JSON.stringify(r.fixes), /-c 64000/);
});

test("vLLM: returns an error, the model's claim is not known", async () => {
  const r = await against({ face: "vllm", ctx: 16_384, rule: rules.vllm });
  assert.equal(r.verdict, "refuses");
  assert.equal(r.reads.tokens, 16_384);
  assert.equal(r.claims, null);
  assert.match(JSON.stringify(r.fixes), /--max-model-len/);
});

test("LM Studio, truncate middle: the start survives, the middle does not", async () => {
  const r = await against({ face: "lmstudio", ctx: 4096, rule: rules.lmstudioMiddle });
  assert.equal(r.verdict, "cuts");
  assert.equal(r.reads.tokens, 4096);
  assert.equal(r.probes.find((p) => p.result === "cut")!.seen, "cut-middle");
});

test("LM Studio, newer engine: an error inside a stream with status 200 is still an error", async () => {
  const r = await against({ face: "lmstudio", ctx: 4096, rule: rules.lmstudioError });
  assert.equal(r.verdict, "refuses");
  assert.equal(r.reads.tokens, 4096);
});

test("LM Studio, truncate middle, without a token count: the codes find the hole", async () => {
  for (const ctx of [4096, 11_000, 23_000]) {
    const told = await against({ face: "lmstudio", ctx, rule: rules.lmstudioMiddle, counting: "missing" });
    assert.equal(told.verdict, "cuts", `ctx ${ctx}`);
    assert.equal(told.reads.tokens, ctx);
    const silent = await against({ face: "lmstudio", ctx, rule: rules.lmstudioMiddle, counting: "missing", says: null });
    assert.equal(silent.verdict, "unclear", `ctx ${ctx}, no setting shown`);
  }
});

test("unknown server that says nothing about itself: the limit is found by growing the prompt", async () => {
  for (const ctx of [2048, 6000, 20_000]) {
    const r = await against({ face: "plain", ctx, rule: rules.keepNewest });
    assert.equal(r.verdict, "cuts", `ctx ${ctx}`);
    near(r.reads.tokens, ctx);
    assert.ok(r.reads.atLeast <= ctx * 1.03 && r.reads.lessThan! >= ctx * 0.97, `range ${r.reads.atLeast} to ${r.reads.lessThan} holds ${ctx}`);
  }
});

test("a server whose information page is wrong: the measurement wins", async () => {
  const less = await against({ ...ollama, ctx: 4096, says: 32_768 });
  assert.equal(less.verdict, "cuts");
  near(less.reads.tokens, 4096);
  const more = await against({ ...ollama, ctx: 16_384, says: 4096 });
  assert.equal(more.verdict, "cuts");
  near(more.reads.tokens, 16_384);
});

test("very small context: even the second small prompt does not fit", async () => {
  const r = await against({ ...ollama, ctx: 900 });
  assert.equal(r.verdict, "cuts");
  near(r.reads.tokens, 900, 0.15);
});

test("the end is cut instead of the start: still a silent cut, and goldfish does not guess which part", async () => {
  const r = await against({ face: "plain", ctx: 5000, rule: rules.keepOldest });
  assert.equal(r.verdict, "cuts");
  assert.ok(r.probes.some((p) => p.seen === "cut-unknown"));
});

test("empty answers above the limit are reported as stopping", async () => {
  const r = await against({ face: "plain", ctx: 5000, rule: rules.stops });
  assert.equal(r.verdict, "stops");
  near(r.reads.tokens, 5000);
  // Sizes that land right at the edge, where the answer itself gets cut off.
  for (const ctx of [2330, 4620, 5900, 6000, 6100, 9230]) {
    for (const [rule, verdict] of [[rules.stops, "stops"], [rules.crashes, "crashes"]] as const) {
      const edge = await against({ face: "plain", ctx, rule });
      assert.equal(edge.verdict, verdict, `ctx ${ctx}`);
      near(edge.reads.tokens, ctx);
    }
  }
});

test("a cut that leaves no room for the answer is still seen as a cut", async () => {
  const r = await against({ ...ollama, rule: rules.fullToTheBrim });
  assert.equal(r.verdict, "cuts");
  assert.equal(r.reads.tokens, 4096);
});

test("the same, with a token count that hides it: never 'ok'", async () => {
  for (const face of ["ollama", "plain"] as const) {
    assert.equal((await against({ ...ollama, face, rule: rules.fullToTheBrim, counting: "sent" })).verdict, "unclear", face);
  }
});

test("a server that dies on a long prompt", async () => {
  const r = await against({ face: "plain", ctx: 5000, rule: rules.crashes });
  assert.equal(r.verdict, "crashes");
  assert.equal(r.exitCode, 1);
});

// ---- the model is weak, the server is fine ----

test("weak model, nothing cut: the server is not blamed", async () => {
  for (const persona of ["short", "blank"] as const) {
    const r = await against({ face: "llamacpp", ctx: 65_536, rule: rules.llamacpp, persona });
    assert.equal(r.verdict, "forgets", persona);
    assert.equal(r.overflow, "not-reached", persona);
    assert.deepEqual(r.fixes, [], persona);
  }
});

test("weak model AND a server that cuts: the token count still proves the cut", async () => {
  for (const persona of ["short", "blank", "moody"] as const) {
    const r = await against({ ...ollama, persona });
    assert.equal(r.verdict, "cuts", persona);
    assert.equal(r.reads.tokens, 4096, persona);
  }
});

test("weak model, and a server that shows no setting: a bigger prompt settles it", async () => {
  const refuses = await against({ face: "vllm", ctx: 9000, rule: rules.vllm, persona: "short", says: null });
  assert.equal(refuses.verdict, "refuses");
  assert.equal(refuses.reads.tokens, 9000);
  assert.equal(refuses.modelMisses, true);
  const cuts = await against({ face: "plain", ctx: 9000, rule: rules.keepNewest, persona: "short" });
  assert.equal(cuts.verdict, "cuts");
  near(cuts.reads.tokens, 9000);
});

test("no token counts and everything the model can read: a rough size is no reason to complain", async () => {
  const r = await against({ face: "llamacpp", ctx: 11_000, claims: 11_000, rule: rules.stops, counting: "missing", says: null });
  assert.equal(r.verdict, "ok");
  assert.equal(r.reads.size, "estimated");
});

test("a prompt that arrived whole is not called cut because its size happens to equal a cut", async () => {
  for (const left of [4590, 4600, 4610, 9190, 9200, 9210, 9260]) {
    const r = await against({
      face: "plain", ctx: 27_000, persona: "short",
      rule: (messages, render, ctx) => { const t = render(messages); return { kept: t.length <= ctx ? t : t.slice(-left) }; },
    });
    assert.equal(r.verdict, "cuts", `cut to ${left}`);
    near(r.reads.tokens, 27_000);
    assert.ok(r.reads.atLeast < r.reads.lessThan!);
  }
});

test("weak model on a server that tells nothing about its size: no blame without proof", async () => {
  const r = await against({ face: "plain", ctx: 200_000, rule: rules.noLimit, persona: "short" });
  assert.notEqual(r.verdict, "cuts");
  assert.notEqual(r.verdict, "ok");
});

test("a model that thinks for a long time first still gets its answer read", async () => {
  for (const persona of ["thinks", "thinks-long"] as const) {
    const r = await against({ ...ollama, ctx: 8192, persona });
    assert.equal(r.verdict, "cuts", persona);
    assert.equal(r.modelMisses, false, persona);
  }
});

test("codes written as 123 456 count as found", async () => {
  assert.equal((await against({ ...ollama, ctx: 65_536, persona: "chatty" })).verdict, "ok");
});

// ---- the token count cannot be trusted ----

test("a server that hides the cut in its token count: unclear, leaning to a cut, never 'ok'", async () => {
  const r = await against({ ...ollama, counting: "sent" });
  assert.equal(r.verdict, "unclear");
  assert.equal(r.leans, "server-cut");
  assert.equal(r.exitCode, 2);
});

test("the same without any setting to compare with: unclear, no leaning", async () => {
  const r = await against({ face: "plain", ctx: 4096, rule: rules.keepNewest, counting: "sent" });
  assert.equal(r.verdict, "unclear");
  assert.equal(r.leans, undefined);
});

test("no usable token counts, but the server names its setting: codes and setting agree", async () => {
  for (const counting of ["missing", "zero", "constant"] as const) {
    const r = await against({ ...ollama, counting });
    assert.equal(r.verdict, "cuts", counting);
    assert.equal(r.countsUsable, false, counting);
    assert.equal(r.reads.tokens, 4096, counting);
  }
});

test("no usable token counts and no setting: unclear", async () => {
  const r = await against({ face: "plain", ctx: 4096, rule: rules.keepNewest, counting: "missing" });
  assert.equal(r.verdict, "unclear");
});

test("no usable token counts, nothing cut: the codes alone are enough", async () => {
  const r = await against({ face: "plain", ctx: 200_000, rule: rules.noLimit, counting: "missing" });
  assert.equal(r.verdict, "ok");
});

test("token counts that come only without streaming are used", async () => {
  const r = await against({ ...ollama, counting: "not-in-stream" });
  assert.equal(r.verdict, "cuts");
  assert.equal(r.countsUsable, true);
});

// ---- other tokenizers and other ways to talk ----

test("the size is right with very different tokenizers", async () => {
  for (const [name, tokenizer] of Object.entries(TOKENIZERS)) {
    for (const overhead of [3, 12]) {
      const r = await against({ face: "plain", ctx: 7000, rule: rules.keepNewest, tokenizer, overhead });
      assert.equal(r.verdict, "cuts", name);
      near(r.reads.tokens, 7000);
    }
  }
});

test("servers that only stream, never stream, or do not know the usage option", async () => {
  for (const transport of ["stream-only", "whole-only", "always-stream", "no-usage-option"] as const) {
    const r = await against({ ...ollama, transport });
    assert.equal(r.verdict, "cuts", transport);
    assert.equal(r.reads.tokens, 4096, transport);
    assert.equal(r.toolCall!.state, "works", transport);
  }
});

test("servers that reject single parameters are adapted to", async () => {
  const r = await against({ ...ollama, strict: ["reasoning_effort", "temperature", "max_tokens"] });
  assert.equal(r.verdict, "cuts");
});

test("API key: explained when missing, sent when given, never printed", async () => {
  for (const face of ["llamacpp", "plain"] as const) {
    const sim = await startSim({ face, ctx: 4096, rule: rules.llamacpp, key: "test-key-123" });
    const without = await run([sim.url, "--model", "sim-model"]);
    assert.equal(without.code, 3);
    assert.match(without.err, /wants an API key/);
    const wrong = await run([sim.url, "--model", "sim-model"], { env: { GOLDFISH_API_KEY: "nope-456" } });
    assert.match(wrong.err, /did not accept/);
    const right = await run([sim.url, "--model", "sim-model", "--key-env", "MY_KEY"], { env: { MY_KEY: "test-key-123" } });
    assert.equal(right.code, 1);
    assert.doesNotMatch(right.out + right.err + wrong.err, /test-key-123|nope-456/);
    await sim.close();
  }
});

test("a key in a well known variable of another service is not used", async () => {
  const sim = await startSim({ ...ollama });
  await run([sim.url, "--model", "sim-model"], { env: { OPENAI_API_KEY: "sk-secret" } });
  assert.ok(sim.seen.every((s) => s.auth === undefined));
  await sim.close();
});

// ---- tool calls ----

test("tool calls", async () => {
  const want = { good: "works", text: "printed-as-text", "bad-json": "broken-arguments", "wrong-path": "broken-arguments", "object-args": "broken-arguments", talks: "not-called", refuses: "refused", "stream-broken": "only-without-streaming" } as const;
  for (const [tools, state] of Object.entries(want)) {
    const r = await against({ ...ollama, ctx: 65_536, tools: tools as keyof typeof want });
    assert.equal(r.toolCall!.state, state, tools);
    assert.equal(r.exitCode, state === "works" ? 0 : state === "not-called" ? 2 : 1, tools);
    assert.equal(r.fixes.length, state === "works" || state === "not-called" ? 0 : 1, tools);
  }
});

test("vLLM without a tool parser gets the vLLM flags as the fix", async () => {
  const r = await against({ face: "vllm", ctx: 65_536, rule: rules.vllm, tools: "refuses" });
  assert.match(JSON.stringify(r.fixes), /--enable-auto-tool-choice --tool-call-parser/);
});

// ---- manners ----

test("nothing on the server is changed: only reading pages and normal chat requests", async () => {
  const sim = await startSim(ollama);
  await run([sim.url, "--model", "sim-model"]);
  const posts = sim.seen.filter((s) => s.body !== undefined);
  assert.ok(posts.every((s) => ["/v1/chat/completions", "/api/show"].includes(s.path)), posts.map((s) => s.path).join());
  assert.ok(posts.every((s) => !JSON.stringify(Object.keys(s.body)).match(/"(options|num_ctx|keep_alive)"/)));
  await sim.close();
});

test("a redirect to another address is not followed", async () => {
  const other = await startSim(ollama);
  const sim = await startSim({ ...ollama, redirectTo: other.url });
  const r = await run([sim.url, "--model", "sim-model"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /only talks to the address you give/);
  assert.equal(other.seen.length, 0);
  await sim.close();
  await other.close();
});

test("a server that never answers: gives up after --wait", async () => {
  const r = await shown({ ...ollama, hang: true }, ["--wait", "1"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /no answer for 1 seconds/);
});

test("a slow server: warned, and big steps are skipped", async () => {
  // 9,200 tokens take 3 seconds here and 18,400 take 6. The limit is between the two, with room for a busy computer.
  const sim = await startSim({ face: "plain", ctx: 200_000, rule: rules.noLimit, speed: 3000 });
  let speed = 0;
  const chat = new Chat(`${sim.url}/v1`, "sim-model", "unknown", 5000);
  const m = await measure(chat, {}, { max: 100_000, full: false, patience: 4.6 }, {
    lookUp: async () => ({}), onStep() {}, beforeBig: async () => {}, onSpeed: (s) => { speed = s; },
  });
  assert.ok(speed > 1000 && speed < 3100, `speed ${speed}`);
  assert.equal(m.stoppedBecause, "time");
  assert.equal(m.overflow, "not-reached");
  assert.ok(m.testedUpTo > 8000 && m.testedUpTo < 20_000, `tested ${m.testedUpTo}`);
  await sim.close();
});

test("wrong model name lists the right ones", async () => {
  const sim = await startSim(ollama);
  const r = await run([sim.url, "--model", "nope"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /does not know the model "nope"/);
  assert.match(r.err, /sim-model/);
  await sim.close();
});

test("no model given: used when there is one, listed when there are more", async () => {
  const one = await startSim({ ...ollama });
  assert.equal((await run([one.url])).code, 1);
  await one.close();
  const two = await startSim({ ...ollama, extraModels: ["other-model"] });
  const r = await run([two.url]);
  assert.equal(r.code, 3);
  assert.match(r.err, /Which model\?/);
  assert.match(r.err, /--model sim-model/);
  await two.close();
});

test("no prompt is larger than --max, and no whole test is larger than the warning says", async () => {
  const hard: SimSpec[] = [
    { ...ollama, says: null, persona: "short", counting: "sent", ctx: 3940, rule: rules.lmstudioMiddle },
    { face: "plain", ctx: 9000, rule: rules.crashes, persona: "moody", counting: "missing" },
    { face: "plain", ctx: 15_000, rule: rules.keepNewest, persona: "blank", counting: "sent" },
    { face: "plain", ctx: 200_000, rule: rules.noLimit, persona: "short" },
  ];
  for (const spec of hard) {
    const r = await against(spec, ["--max", "20000"]);
    assert.ok(r.probes.every((p) => p.sent <= 20_050), "one prompt");
    assert.ok(r.probes.reduce((n, p) => n + p.sent, 0) <= 200_000, "the whole test");
  }
});

test("a cloud model behind a local Ollama asks first", async () => {
  const sim = await startSim({ ...ollama, cloud: true });
  const r = await run([sim.url, "--model", "sim-model"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /does not run on your server/);
  assert.ok(sim.seen.every((s) => s.path !== "/v1/chat/completions"), "no prompt was sent");
  assert.equal((await run([sim.url, "--model", "sim-model", "--yes"])).code, 1);
  await sim.close();
});
