#!/usr/bin/env node

// src/bin.ts
import { createInterface } from "node:readline/promises";

// src/cli.ts
import { parseArgs } from "node:util";

// src/address.ts
import { isIP } from "node:net";
var UserError = class extends Error {
};
function parseAddress(input) {
  let text2 = input.trim();
  if (/^\d{2,5}$/.test(text2)) text2 = `localhost:${text2}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text2)) text2 = `http://${text2}`;
  let url;
  try {
    url = new URL(text2);
  } catch {
    throw new UserError(`"${input}" is not an address I can use. Example: http://localhost:11434`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UserError(`Only http and https addresses work, not "${url.protocol}//".`);
  }
  if (url.username || url.password) {
    throw new UserError("Do not put a password in the address. Use --key-env NAME for a key.");
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|completions|models|responses)$/, "").replace(/\/v1$/, "");
  const host = url.hostname === "0.0.0.0" ? "127.0.0.1" : url.hostname;
  const root = `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}${path}`;
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  const self = bare === "localhost" || bare.endsWith(".localhost") || bare === "::1" || /^127\./.test(bare);
  return { root, api: `${root}/v1`, host: bare, self, near: self || isPrivate(bare) };
}
function isPrivate(host) {
  if (isIP(host) === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 169 && b === 254 || a === 100 && b >= 64 && b <= 127;
  }
  if (isIP(host) === 6) return /^(f[cd]|fe[89ab])/.test(host);
  return !host.includes(".") || /\.(local|lan|home|internal|home\.arpa)$/.test(host);
}

// src/http.ts
var MAX_BODY = 4e6;
var Broke = class extends Error {
};
async function request(url, opts) {
  const ctl = new AbortController();
  let timer;
  let quiet = false;
  const wake = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      quiet = true;
      ctl.abort();
    }, opts.quietMs);
  };
  const explain = (e) => {
    if (quiet) return new Broke(`no answer for ${Math.round(opts.quietMs / 1e3)} seconds`);
    const cause = e.cause;
    return new Broke(cause?.code ?? cause?.message ?? e.message);
  };
  wake();
  let res;
  try {
    res = await fetch(url, {
      method: opts.body === void 0 ? "GET" : "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "user-agent": "goldfish-llm",
        ...opts.body === void 0 ? {} : { "content-type": "application/json" },
        ...opts.key ? { authorization: `Bearer ${opts.key}` } : {}
      },
      body: opts.body === void 0 ? void 0 : JSON.stringify(opts.body),
      redirect: "manual",
      signal: ctl.signal
    });
  } catch (e) {
    clearTimeout(timer);
    throw explain(e);
  }
  async function* read() {
    const decoder = new TextDecoder();
    let size = 0;
    try {
      if (res.body) for await (const chunk of res.body) {
        wake();
        size += chunk.length;
        yield decoder.decode(chunk, { stream: true });
        if (size > MAX_BODY) {
          ctl.abort();
          return;
        }
      }
    } catch (e) {
      throw explain(e);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    status: res.status,
    type: res.headers.get("content-type") ?? "",
    location: res.headers.get("location") ?? void 0,
    body: read(),
    cancel: () => {
      clearTimeout(timer);
      ctl.abort();
    }
  };
}
async function text(raw) {
  let all = "";
  for await (const part of raw.body) all += part;
  return all;
}
async function info(url, key, body) {
  try {
    const raw = await request(url, { key, body, quietMs: 5e3 });
    const all = await text(raw);
    if (raw.status !== 200) return void 0;
    const data = JSON.parse(all);
    return data !== null && typeof data === "object" ? data : void 0;
  } catch {
    return void 0;
  }
}

// src/chat.ts
var Chat = class {
  constructor(api, model, kind, quietMs, key) {
    this.api = api;
    this.model = model;
    this.kind = kind;
    this.quietMs = quietMs;
    this.key = key;
  }
  api;
  model;
  kind;
  quietMs;
  key;
  requests = 0;
  promptTokens = 0;
  stream = true;
  usageInStream = true;
  temperature = true;
  quietThinking = true;
  limitField = "max_tokens";
  /** Room for the answer. Raised once when a model spends it all on thinking. */
  room = 160;
  body(messages, tools) {
    const b = { model: this.model, messages, stream: this.stream, [this.limitField]: this.room };
    if (this.temperature) b.temperature = 0;
    if (this.stream && this.usageInStream) b.stream_options = { include_usage: true };
    if (tools) b.tools = tools;
    if (this.quietThinking) {
      if (this.kind === "ollama") b.reasoning_effort = "none";
      if (this.kind === "llamacpp" || this.kind === "vllm") b.chat_template_kwargs = { enable_thinking: false };
    }
    return b;
  }
  async send(messages, tools) {
    const tried = /* @__PURE__ */ new Set();
    for (; ; ) {
      const reply = await this.once(messages, tools);
      const change = reply.error && !["context", "auth", "money"].includes(reply.error.kind) ? this.adapt(reply.error.message) : void 0;
      if (!change || tried.has(change)) return reply;
      tried.add(change);
      if (change === "stream") this.stream = !this.stream;
      if (change === "usage") this.usageInStream = false;
      if (change === "limit") this.limitField = "max_completion_tokens";
      if (change === "thinking") this.quietThinking = false;
      if (change === "temperature") this.temperature = false;
    }
  }
  adapt(message) {
    if (/stream_options|include_usage/i.test(message) && this.usageInStream) return "usage";
    if (/\bstream(ing)?\b/i.test(message)) return "stream";
    if (/max_completion_tokens/i.test(message)) return "limit";
    if (/reasoning|thinking|chat_template_kwargs/i.test(message) && this.quietThinking) return "thinking";
    if (/temperature/i.test(message) && this.temperature) return "temperature";
    return void 0;
  }
  async once(messages, tools) {
    this.requests++;
    const started = performance.now();
    const reply = { ok: false, status: 0, text: "", thinking: "", toolCalls: [], ms: 0, streamed: false };
    let raw;
    try {
      raw = await request(`${this.api}/chat/completions`, { body: this.body(messages, tools), key: this.key, quietMs: this.quietMs });
      reply.status = raw.status;
      if (raw.status >= 300 && raw.status < 400) {
        reply.error = { kind: "redirect", status: raw.status, message: `The server wants to send us to ${raw.location ?? "another address"}. goldfish only talks to the address you give.` };
      } else if (raw.status >= 400) {
        reply.error = readError(raw.status, await text(raw));
      } else if (raw.type.includes("event-stream")) {
        reply.streamed = true;
        await readStream(raw, reply, started);
      } else {
        readWhole(await text(raw), reply);
      }
    } catch (e) {
      if (!(e instanceof Broke)) throw e;
      reply.broke = e.message;
    }
    reply.ms = performance.now() - started;
    reply.ok = !reply.error && !reply.broke;
    this.promptTokens += reply.promptTokens ?? 0;
    return reply;
  }
};
async function readStream(raw, reply, started) {
  let buffer = "";
  let events = 0;
  let done = false;
  const handle = (line) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      done = true;
      return;
    }
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    events++;
    if (j?.error) {
      reply.error = readError(raw.status, data);
      return;
    }
    const choice = j?.choices?.[0];
    if (choice?.delta) {
      addPart(reply, choice.delta);
      if (reply.firstMs === void 0 && (reply.text || reply.thinking || reply.toolCalls.length)) reply.firstMs = performance.now() - started;
    }
    if (choice?.finish_reason) {
      reply.finish = choice.finish_reason;
    }
    readUsage(j?.usage, reply);
  };
  for await (const part of raw.body) {
    buffer += part;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    lines.forEach(handle);
  }
  if (buffer) handle(buffer);
  if (!reply.error && events === 0) reply.broke = "the server sent an empty stream";
  else if (!reply.error && !done && !reply.finish) reply.broke = "the stream ended in the middle of the answer";
}
function readWhole(body, reply) {
  let j;
  try {
    j = JSON.parse(body);
  } catch {
    reply.error = { kind: "other", status: reply.status, message: "The answer was not JSON. Is this the address of a model server?" };
    return;
  }
  const message = j?.choices?.[0]?.message;
  if (j?.error || !message) {
    reply.error = readError(reply.status, body);
    return;
  }
  addPart(reply, message);
  reply.finish = j.choices[0].finish_reason ?? void 0;
  readUsage(j.usage, reply);
}
function readUsage(usage, reply) {
  if (Number.isFinite(usage?.prompt_tokens)) reply.promptTokens = usage.prompt_tokens;
  if (Number.isFinite(usage?.completion_tokens)) reply.outTokens = usage.completion_tokens;
}
function addPart(reply, part) {
  if (typeof part.content === "string") reply.text += part.content;
  const thinking = part.reasoning_content ?? part.reasoning;
  if (typeof thinking === "string") reply.thinking += thinking;
  if (!Array.isArray(part.tool_calls)) return;
  for (const [i, call] of part.tool_calls.entries()) {
    const at = Number.isInteger(call?.index) ? call.index : i;
    const slot = reply.toolCalls[at] ??= { args: "" };
    if (call?.id) slot.id = call.id;
    if (call?.function?.name) slot.name = (slot.name ?? "") + call.function.name;
    const args = call?.function?.arguments;
    if (typeof args === "string") slot.args += args;
    else if (args !== void 0 && args !== null) slot.args = `(not a string) ${JSON.stringify(args)}`;
  }
}
var SIZE = /context (length|size|window)|context_length|maximum context|n_ctx|tokens to keep from the initial prompt|prompt is (too long|longer)|too many tokens|exceeds? .{0,40}(tokens|context)/i;
var MONEY = /quota|billing|credit|payment|rate.?limit/i;
function readError(status, body) {
  let e;
  try {
    const j = JSON.parse(body);
    e = j?.error ?? j?.detail ?? j;
  } catch {
  }
  let message = typeof e === "string" ? e : typeof e?.message === "string" ? e.message : "";
  if (!message) message = /<html|<!doctype/i.test(body) ? "The server answered with a web page, not with JSON." : body.trim();
  message = message.replace(/\s+/g, " ").slice(0, 400) || `HTTP ${status} without an explanation`;
  let kind = "other";
  if (status === 401 || status === 403) kind = "auth";
  else if (status === 402 || status === 429 || MONEY.test(message)) kind = "money";
  else if (e?.type === "exceed_context_size_error" || e?.code === "context_length_exceeded" || SIZE.test(message)) kind = "context";
  else if (/tool/i.test(message)) kind = "tools";
  else if (status === 404 || /model.{0,80}(not found|does not exist)/i.test(message)) kind = "model";
  return { kind, status, message, limit: kind === "context" ? readLimit(e, message) : void 0 };
}
function readLimit(e, message) {
  if (Number.isInteger(e?.n_ctx) && e.n_ctx > 0) return e.n_ctx;
  const m = /context (?:length|size|window)(?: is| of)?\s*\(?\s*(\d[\d,]*)/i.exec(message);
  const n2 = m ? Number(m[1].replace(/,/g, "")) : NaN;
  return n2 >= 128 ? n2 : void 0;
}

// src/detect.ts
var num = (v) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : void 0;
async function knock(at, key) {
  try {
    const raw = await request(`${at.api}/models`, { key, quietMs: 15e3 });
    await text(raw);
    return { up: true, needsKey: raw.status === 401 || raw.status === 403 };
  } catch (e) {
    return { up: false, why: e.message };
  }
}
async function findServer(at, key) {
  const [list, ollama, props, lm1, lm0, version2] = await Promise.all([
    info(`${at.api}/models`, key),
    info(`${at.root}/api/version`, key),
    info(`${at.root}/props`, key),
    info(`${at.root}/api/v1/models`, key),
    info(`${at.root}/api/v0/models`, key),
    info(`${at.root}/version`, key)
  ]);
  const data = Array.isArray(list?.data) ? list.data : [];
  const notChat = /* @__PURE__ */ new Set();
  for (const m of [...lm1?.models ?? [], ...lm0?.data ?? []]) if (/embedding/.test(m?.type ?? "")) notChat.add(m.key ?? m.id);
  const models = data.map((m) => String(m?.id ?? "")).filter((id) => id && !notChat.has(id) && !/embed/i.test(id));
  const base = { models, loaded: [] };
  if (typeof ollama?.version === "string") {
    const ps = await info(`${at.root}/api/ps`, key);
    return { ...base, kind: "ollama", label: `Ollama ${ollama.version}`, loaded: (ps?.models ?? []).map((m) => String(m?.name)) };
  }
  if (num(props?.default_generation_settings?.n_ctx) || data.some((m) => m?.owned_by === "llamacpp")) {
    return { ...base, kind: "llamacpp", label: "llama.cpp server" };
  }
  if (Array.isArray(lm1?.models) || (lm0?.data ?? []).some((m) => num(m?.max_context_length))) {
    const loaded = (lm0?.data ?? []).filter((m) => m?.state === "loaded").map((m) => String(m.id));
    return { ...base, kind: "lmstudio", label: "LM Studio", loaded };
  }
  if (data.some((m) => m?.owned_by === "vllm")) {
    return { ...base, kind: "vllm", label: typeof version2?.version === "string" ? `vLLM ${version2.version}` : "vLLM" };
  }
  return { ...base, kind: "unknown", label: "OpenAI-compatible server" };
}
async function lookUp(at, server, model, key) {
  if (server.kind === "ollama") {
    const [show, ps] = await Promise.all([
      info(`${at.root}/api/show`, key, { model }),
      info(`${at.root}/api/ps`, key)
    ]);
    const facts = show?.model_info ?? {};
    const claimKey = Object.keys(facts).find((k) => k.endsWith(".context_length"));
    const full = model.includes(":") ? model : `${model}:latest`;
    const running = (ps?.models ?? []).find((m2) => m2?.name === full || m2?.model === full || m2?.name === model);
    const pin = /^\s*num_ctx\s+(\d+)/m.exec(typeof show?.parameters === "string" ? show.parameters : "");
    return {
      claims: num(claimKey && facts[claimKey]),
      // /api/ps shows the size in use now. /api/show knows it only when somebody set it on purpose.
      setting: num(running?.context_length) ?? num(show?.serving_context_length),
      pinned: pin !== null,
      runsElsewhere: show?.remote_host || (/(-|:)cloud$/.test(model) ? "ollama.com" : void 0)
    };
  }
  if (server.kind === "lmstudio") {
    const [v1, v0] = await Promise.all([info(`${at.root}/api/v1/models`, key), info(`${at.root}/api/v0/models`, key)]);
    const a = (v1?.models ?? []).find((m2) => m2?.key === model || m2?.loaded_instances?.some((i) => i?.id === model));
    const instance = a?.loaded_instances?.find((i) => i?.id === model) ?? a?.loaded_instances?.[0];
    const b = (v0?.data ?? []).find((m2) => m2?.id === model);
    return {
      claims: num(a?.max_context_length) ?? num(b?.max_context_length),
      setting: num(instance?.config?.context_length) ?? num(b?.loaded_context_length)
    };
  }
  const list = await info(`${at.api}/models`, key);
  const m = (Array.isArray(list?.data) ? list.data : []).find((x) => x?.id === model) ?? (list?.data?.length === 1 ? list.data[0] : void 0);
  if (server.kind === "llamacpp") {
    const props = await info(`${at.root}/props`, key);
    return {
      claims: num(m?.meta?.n_ctx_train),
      setting: num(props?.default_generation_settings?.n_ctx) ?? num(m?.meta?.n_ctx) ?? num(m?.context_length),
      slots: num(props?.total_slots)
    };
  }
  if (server.kind === "vllm") return { setting: num(m?.max_model_len) };
  return { claims: num(m?.context_length) ?? num(m?.context_window) ?? num(m?.max_context_length), setting: num(m?.max_model_len) };
}

// src/fixes.ts
var AGENT_SIZE = 64e3;
function contextFix(kind, model, m, limit, at, platform) {
  if (m.claims !== void 0 && limit >= m.claims * 0.97) return void 0;
  const want = limit < AGENT_SIZE ? AGENT_SIZE : limit * 2;
  const size = Math.min(want, m.claims ?? want);
  const note = "A bigger context needs more memory. If the model gets slow or does not load, try half of this number.";
  const title = m.claims ? `Give the model ${size.toLocaleString("en-US")} tokens` : "Give the model more room";
  if (kind === "ollama") {
    const source = "https://docs.ollama.com/context-length";
    if (m.pinned) {
      const name = `${model.split(":")[0].split("/").pop()}-${Math.round(size / 1e3)}k`;
      return {
        title,
        note,
        source: "https://docs.ollama.com/api/openai-compatibility",
        steps: [
          { text: "This model file sets its own num_ctx, so the server setting does not reach it. Make a copy with a bigger one. Put these two lines in a file called Modelfile:", command: `FROM ${model}
PARAMETER num_ctx ${size}` },
          { text: `Then run this, and use the model name ${name}:`, command: `ollama create ${name} -f Modelfile` }
        ]
      };
    }
    const steps = [{ text: "In the Ollama app: open Settings and move the context length slider." }];
    const local = at.self ? platform : "";
    if (local === "win32") steps.push({ text: "Or without the app, in PowerShell, after you quit Ollama:", command: `$env:OLLAMA_CONTEXT_LENGTH=${size}; ollama serve` });
    else if (local === "linux") {
      steps.push({ text: "If Ollama runs as a service, run this command and add the two lines:", command: "systemctl edit ollama.service" });
      steps.push({ text: "", command: `[Service]
Environment="OLLAMA_CONTEXT_LENGTH=${size}"` });
      steps.push({ text: "Then restart it:", command: "systemctl daemon-reload && systemctl restart ollama" });
    } else steps.push({ text: "Or without the app, after you quit Ollama:", command: `OLLAMA_CONTEXT_LENGTH=${size} ollama serve` });
    return { title, steps, note, source };
  }
  if (kind === "lmstudio") {
    return {
      title,
      note,
      source: "https://lmstudio.ai/docs/cli/local-models/load",
      steps: [
        { text: "Load the model again with a bigger context:", command: `lms load ${model} --context-length ${size}` },
        { text: "To keep it after a restart: My Models, gear icon next to the model, Context Length." }
      ]
    };
  }
  if (kind === "llamacpp") {
    const many = (m.slots ?? 1) > 1;
    return {
      title,
      note,
      source: "https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md",
      steps: [
        { text: "Start llama-server again with a bigger context:", command: `llama-server -m your-model.gguf -c ${size}` },
        ...many ? [{ text: `This server has ${m.slots} parallel slots. If you set --parallel yourself, -c is shared between them, so multiply it or use --parallel 1.` }] : []
      ]
    };
  }
  if (kind === "vllm") {
    return {
      title,
      note,
      source: "https://docs.vllm.ai/en/latest/configuration/engine_args.html",
      steps: [{ text: "Start vLLM again with a bigger limit (64,000 is good for agents, but do not go above what the model supports):", command: `vllm serve ${model} --max-model-len ${size}` }]
    };
  }
  return { title, note, steps: [{ text: 'goldfish does not know this server, so it cannot name the exact setting. Look for "context length", "context size" or "num_ctx" in its settings.' }] };
}
function toolFix(kind, model, t) {
  if (t.state === "works" || t.state === "not-called") return void 0;
  const title = "Get tool calls working";
  if (kind === "ollama") {
    return {
      title,
      source: "https://docs.ollama.com/capabilities/tool-calling",
      steps: [{ text: 'Check that this model supports tools. The list called Capabilities must contain "tools". If it does not, pick another model.', command: `ollama show ${model}` }]
    };
  }
  if (kind === "llamacpp") {
    return {
      title,
      source: "https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md",
      steps: [{ text: "Start llama-server with --jinja. Some models also need a tool template:", command: "llama-server -m your-model.gguf --jinja --chat-template-file your-template.jinja" }]
    };
  }
  if (kind === "vllm") {
    return {
      title,
      source: "https://docs.vllm.ai/en/latest/features/tool_calling.html",
      steps: [{ text: "Start vLLM with a tool parser that fits your model. The page below lists which one:", command: `vllm serve ${model} --enable-auto-tool-choice --tool-call-parser hermes` }]
    };
  }
  if (kind === "lmstudio") {
    return {
      title,
      source: "https://lmstudio.ai/docs/developer/openai-compat/tools",
      steps: [{ text: "LM Studio could not read the call that the model wrote. Pick a model that was trained for tool use. Small models often write calls in a wrong format." }]
    };
  }
  return { title, steps: [{ text: `Try another model that supports tools, or look for "tool call parser" in the server's settings.` }] };
}

// src/judge.ts
var SHORT = 0.93;
function readsAll(claims, reads) {
  if (!claims || reads.tokens === null) return false;
  if (reads.size === "named") return reads.tokens >= claims * 0.97;
  if (reads.size === "measured") return (reads.lessThan ?? 0) >= claims * 0.97;
  return reads.tokens >= claims * 0.75;
}
function look(e) {
  if (e.reply.error?.kind === "context") return "refused";
  if (e.reply.broke) return "broke";
  const { red, blue, white, green, yellow } = e.codes;
  const start = e.shape === "chat" ? blue : red;
  const middle = white && green && (e.shape === "chat" || blue);
  const short = e.counted !== void 0 && e.counted < e.sent * SHORT;
  const wrote = e.reply.outTokens ?? e.reply.text.length + e.reply.thinking.length;
  const cutOff = !short && e.reply.finish === "length" && wrote < e.room * 0.9;
  if (start) {
    if (!short) return middle && yellow ? "read" : cutOff ? "no-room" : "part-missing";
    return middle ? "count-low" : "cut-middle";
  }
  if (!e.reply.text.trim() && !e.reply.thinking.trim() && e.reply.finish === "length") return "stopped";
  if (cutOff) return "no-room";
  if (short) return yellow || middle ? "cut-start" : "cut-unknown";
  return yellow || middle ? "start-missing" : "no-answer";
}
function settle(seen, ctx) {
  const full = ctx.counted !== void 0 && ctx.counted >= ctx.sent * SHORT;
  const roomy = ctx.setting !== void 0 && ctx.sent <= ctx.setting * 0.97;
  const tight = ctx.setting !== void 0 && ctx.sent > ctx.setting;
  switch (seen) {
    case "refused":
      return { result: "refused", because: ["server error"] };
    case "broke":
      return { result: "broke", because: ["connection"] };
    case "stopped":
      return { result: "stopped", because: ["empty answer"] };
    case "no-room":
      if (ctx.counted === void 0 && ctx.modelCanRepeat && tight) return { result: "cut", because: ["no room left for the answer", "server setting"] };
      return { result: "unclear", because: [full ? "token count says kept" : "no usable token count", "no room left for the answer"] };
    case "read":
      return { result: "kept", because: full ? ["codes", "token count"] : ["codes"] };
    case "cut-start":
    case "cut-middle":
    case "cut-unknown":
      return { result: "cut", because: ctx.modelCanRepeat && seen !== "cut-unknown" ? ["codes", "token count"] : ["token count"] };
    case "count-low":
      return { result: "unclear", because: ["codes say kept", "token count says cut"] };
    case "part-missing":
      if (full && (roomy || !ctx.modelCanRepeat && !tight)) return { result: "kept", because: ["token count"] };
    // falls through
    case "start-missing":
    case "no-answer":
      if (full && roomy) return { result: "forgot", because: ["token count", "server setting"] };
      if (full && !ctx.modelCanRepeat && !tight) return { result: "forgot", because: ["token count", "same miss on a tiny prompt"] };
      if (full) return { result: "unclear", because: ["codes say cut", "token count says kept"] };
      if (seen !== "no-answer" && ctx.modelCanRepeat && tight) return { result: "cut", because: ["codes", "server setting"] };
      return { result: "unclear", because: ["codes say cut", "no usable token count"] };
  }
}

// src/prompt.ts
import { randomInt } from "node:crypto";
var TURNS = 8;
var FEWEST_LINES = TURNS * 2;
var who = ["The farmer", "The teacher", "A driver", "The baker", "Her brother", "The nurse", "A painter", "The guard"];
var did = ["walked to", "looked at", "talked about", "went past", "thought about", "asked about", "came back to", "waited near"];
var what = ["the old bridge", "the green house", "the small garden", "the long road", "the quiet river", "the open market", "the stone wall", "the blue door"];
var when = ["in the morning", "after lunch", "before the rain", "late at night", "on the first day", "during the winter", "at the same time", "without a word"];
function filler(lines, seed) {
  let s = seed >>> 0;
  const shuffled = (list) => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      s = Math.imul(s, 1664525) + 1013904223 >>> 0;
      const j = (s >>> 16) % (i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const all = [];
  while (all.length < lines) {
    const [a, b, c, d] = [who, did, what, when].map(shuffled);
    for (let i = 0; i < a.length; i++) all.push(`${a[i]} ${b[i]} ${c[i]} ${d[i]}.`);
  }
  return all.slice(0, lines);
}
function newCodes() {
  const used = /* @__PURE__ */ new Set();
  while (used.size < 5) used.add(String(randomInt(1e5, 1e6)));
  const [red, blue, white, green, yellow] = [...used];
  return { red, blue, white, green, yellow };
}
var say = (name, codes) => `The ${name} code is ${codes[name]}. Remember it.`;
var QUESTION = "Now answer from this conversation only. Write down the red code, the blue code, the white code, the green code and the yellow code, one per line, like this: red 000000. If you cannot see a code, write: none.";
function buildPrompt(shape, lines, seed = randomInt(2 ** 31)) {
  const codes = newCodes();
  const all = filler(Math.max(lines, FEWEST_LINES), seed);
  const messages = [];
  if (shape === "chat") {
    messages.push({ role: "system", content: `You are a careful assistant. ${say("red", codes)}` });
    for (let t = 0; t < TURNS; t++) {
      const part = all.slice(Math.floor(t * all.length / TURNS), Math.floor((t + 1) * all.length / TURNS)).join("\n");
      const code = t === 0 ? `${say("blue", codes)}
` : t === 1 ? `${say("white", codes)}
` : t === TURNS / 2 ? `${say("green", codes)}
` : "";
      messages.push({ role: "user", content: `${code}Notes, part ${t + 1}:
${part}` });
      messages.push({ role: "assistant", content: "I have read this part." });
    }
  } else {
    const q = Math.floor(all.length / 4);
    messages.push({
      role: "system",
      content: [
        `You are a careful assistant. ${say("red", codes)}`,
        "Background notes:",
        ...all.slice(0, q),
        say("blue", codes),
        ...all.slice(q, q * 2),
        say("white", codes),
        ...all.slice(q * 2, q * 3),
        say("green", codes),
        ...all.slice(q * 3)
      ].join("\n")
    });
  }
  messages.push({ role: "user", content: `${say("yellow", codes)}
${QUESTION}` });
  return { messages, codes, chars: messages.reduce((n2, m) => n2 + m.content.length, 0) };
}
function findCodes(codes, answer) {
  const flat = answer.replace(/(\d)[ ,._-](?=\d)/g, "$1");
  const has = (n2) => answer.includes(codes[n2]) || flat.includes(codes[n2]);
  return { red: has("red"), blue: has("blue"), white: has("white"), green: has("green"), yellow: has("yellow") };
}

// src/measure.ts
var CannotTest = class extends Error {
  constructor(message, reply) {
    super(message);
    this.reply = reply;
  }
  reply;
};
var SMALL = FEWEST_LINES;
var MEDIUM = SMALL * 4;
var OVER = 1.12;
var UNDER = 0.9;
var MOST_IN_TOTAL = 10;
var OVER_ROUGH = 1.5;
var UNDER_ROUGH = 0.7;
var MOST_CHARS = 9;
var Ruler = class {
  perLine = 11;
  baseChat = 330;
  baseStart = 170;
  usable = false;
  set(small, medium) {
    if (small.tokens && medium?.tokens && medium.tokens > small.tokens) {
      const perLine = (medium.tokens - small.tokens) / (MEDIUM - SMALL);
      const perToken = (medium.p.chars - small.p.chars) / (medium.tokens - small.tokens);
      if (perToken > 1.4 && perToken < MOST_CHARS) {
        this.usable = true;
        this.perLine = perLine;
        this.baseChat = Math.max(0, small.tokens - perLine * SMALL);
        this.baseStart = this.baseChat * 0.5;
        return;
      }
    }
  }
  lines(tokens, shape) {
    return Math.max(SMALL, Math.round((tokens - this.base(shape)) / this.perLine));
  }
  tokens(lines, shape) {
    return Math.round(this.base(shape) + lines * this.perLine);
  }
  base(shape) {
    return shape === "chat" ? this.baseChat : this.baseStart;
  }
};
async function measure(chat, first, opts, hooks) {
  const ruler = new Ruler();
  const probes = [];
  let model = first;
  let modelCanRepeat = true;
  let speed = Infinity;
  let stoppedBecause = "test size";
  hooks.onStep("Waking up the model");
  let small = await ask(chat, buildPrompt("chat", SMALL));
  if (small.reply.finish === "length" && !(small.found.blue && small.found.yellow) && small.reply.ok) {
    chat.room = 1500;
    small = await ask(chat, buildPrompt("chat", SMALL));
  }
  if (!small.reply.ok && small.reply.error?.kind !== "context") {
    throw new CannotTest(small.reply.error?.message ?? small.reply.broke ?? "no answer", small.reply);
  }
  if (small.reply.ok && small.reply.streamed && small.reply.promptTokens === void 0) {
    chat.stream = false;
    const whole2 = await ask(chat, buildPrompt("chat", SMALL));
    if (whole2.reply.ok && whole2.reply.promptTokens !== void 0) small = whole2;
    else chat.stream = true;
  }
  model = { ...first, ...clean(await hooks.lookUp()) };
  hooks.onStep("Learning how this model counts tokens");
  let medium = await ask(chat, buildPrompt("chat", MEDIUM));
  if (medium.reply.broke) medium = await ask(chat, buildPrompt("chat", MEDIUM));
  const [t1, t2] = [small.reply.promptTokens, medium.reply.promptTokens];
  const roughMedium = t1 ? t1 + (medium.p.chars - small.p.chars) / 4.6 : void 0;
  const mediumWasCut = medium.reply.ok && !!t1 && !!t2 && t1 !== t2 && !(medium.found.blue && medium.found.white && medium.found.green) && (t2 < t1 || (medium.p.chars - small.p.chars) / (t2 - t1) > MOST_CHARS);
  const mediumCounts = medium.reply.ok && !mediumWasCut;
  ruler.set({ p: small.p, tokens: small.reply.promptTokens }, { p: medium.p, tokens: mediumCounts ? medium.reply.promptTokens : void 0 });
  modelCanRepeat = small.found.blue && small.found.yellow || mediumCounts && medium.found.blue && medium.found.yellow;
  let low;
  let high;
  let growing = true;
  const suspects = [];
  const record = (shape, a, sent) => {
    const counted = ruler.usable || mediumWasCut ? a.reply.promptTokens : void 0;
    const seen = look({ shape, sent, counted, codes: a.found, reply: a.reply, room: chat.room });
    const limit = a.reply.error?.limit;
    const probe = {
      shape,
      sent,
      counted,
      codes: a.found,
      seen,
      ...settle(seen, { sent, counted, setting: model.setting ?? void 0, modelCanRepeat }),
      ...a.reply.error || a.reply.broke ? { error: a.reply.error?.message ?? a.reply.broke } : {},
      ...limit ? { limit } : {},
      ms: Math.round(a.reply.ms)
    };
    probes.push(probe);
    return probe;
  };
  if (mediumCounts) {
    low = record("chat", medium, ruler.usable ? medium.reply.promptTokens : ruler.tokens(MEDIUM, "chat"));
    speed = low.sent / ((medium.reply.firstMs ?? medium.reply.ms) / 1e3);
    if (low.result !== "kept" && low.result !== "forgot") {
      low.result = "kept";
      low.because = ["token count"];
    }
  } else {
    high = record("chat", medium, Math.round(roughMedium ?? ruler.tokens(MEDIUM, "chat")));
    const kept = small.reply.promptTokens ?? ruler.tokens(SMALL, "chat");
    if (small.reply.ok) low = record("chat", small, kept);
  }
  await hooks.beforeBig();
  const predicted = (tokens2) => tokens2 / speed;
  const tooSlow = (tokens2) => !opts.full && tokens2 > 9e3 && predicted(tokens2) > opts.patience;
  const missing = (x) => ["part-missing", "start-missing", "no-answer"].includes(x.seen);
  const weigh = (p, big) => {
    const counted = p.counted !== void 0 && p.counted >= p.sent * SHORT;
    if (big.result === "refused" && big.limit && p.sent <= big.limit * (ruler.usable ? 1.03 : 1.4)) {
      p.result = "forgot";
      p.because = ["the server's error names a bigger limit"];
    } else if (big.result === "cut" && big.counted !== void 0 && counted) {
      const small2 = p.counted < p.sent * 0.985 || p.counted < p.sent * 0.995 && Math.abs(p.counted - big.counted) <= big.counted * 0.01;
      p.result = small2 ? "cut" : p.seen === "no-room" ? "kept" : "forgot";
      p.because = small2 ? ["codes", "token count"] : ["token count", "the count was right for a bigger prompt"];
    } else if (p.seen === "no-room" && counted && ["refused", "stopped", "broke"].includes(big.result)) {
      p.result = "kept";
      p.because = ["token count", "a bigger prompt did not fit"];
    }
  };
  const step = async (target) => {
    if (tooSlow(target)) {
      stoppedBecause = "time";
      return false;
    }
    const lines = ruler.lines(target, "chat");
    const sent = ruler.tokens(lines, "chat");
    hooks.onStep(`Sending a chat of about ${sent.toLocaleString("en-US")} tokens`);
    let a = await ask(chat, buildPrompt("chat", lines));
    if (a.reply.broke?.startsWith("no answer for")) {
      stoppedBecause = "time";
      return false;
    }
    if (a.reply.broke) a = await ask(chat, buildPrompt("chat", lines));
    if (a.reply.error && a.reply.error.kind !== "context") throw new CannotTest(a.reply.error.message, a.reply);
    let p = record("chat", a, sent);
    if (p.seen === "no-room" && p.result === "unclear" && !growing) {
      const bigger = ruler.lines(Math.min(Math.max(sent * OVER, sent + chat.room * 1.1), opts.max), "chat");
      const next = record("chat", await ask(chat, buildPrompt("chat", bigger)), ruler.tokens(bigger, "chat"));
      weigh(p, next);
      if (p.result === "kept" && (!low || p.sent > low.sent)) low = p;
      p = next;
    }
    if (missing(p) && modelCanRepeat && !suspects.length && predicted(sent) < 30) {
      const again = record("chat", await ask(chat, buildPrompt("chat", lines)), sent);
      if (again.result === "kept" || again.result === "cut") p = again;
    }
    if (p.seen === "count-low") {
      const bigger = ruler.lines(Math.min(sent * 2, opts.max), "chat");
      const again = record("chat", await ask(chat, buildPrompt("chat", bigger)), ruler.tokens(bigger, "chat"));
      if (again.result === "cut") {
        p.result = "cut";
        p.seen = "cut-middle";
        p.because = ["codes", "token count"];
      }
    }
    if (p.result === "unclear" && (missing(p) || p.seen === "no-room")) {
      if (growing && !high && (model.setting === void 0 || p.sent <= model.setting)) {
        suspects.push(p);
        return true;
      }
      if (high && missing(p)) weigh(p, high);
    }
    if (p.result === "kept" || p.result === "forgot") {
      if (!low || p.sent > low.sent) low = p;
      return true;
    }
    if (!high || p.sent < high.sent) high = p;
    return false;
  };
  const floor = () => Math.max(low?.sent ?? 0, high?.result === "cut" ? high.counted ?? 0 : 0);
  if (!high) {
    const N = model.setting;
    const cap = opts.max;
    const [under, over] = ruler.usable ? [UNDER, OVER] : [UNDER_ROUGH, OVER_ROUGH];
    const known = N !== void 0 && N * over <= cap;
    const sizes = known ? [Math.min(N * under, N - chat.room - 60), N * over] : [2300, 4600, 9200, 18400, 36700, 73400, 146800, 293600, 587200].filter((s) => s < cap * 0.8);
    if (N !== void 0 && !known) sizes.splice(0, sizes.length, ...[4600, N * under].filter((s) => s < cap * 0.95), cap);
    else if (!known) sizes.push(cap);
    hooks.onSpeed(speed, sizes.reduce((a, b) => a + b, 0) * (known ? 1.5 : 1));
    for (const size of sizes) {
      if (size <= (low?.sent ?? 0) * 1.05) continue;
      growing = await step(size);
      if (!growing) break;
    }
    while (growing && known && low && low.sent * 2 <= cap) growing = await step(low.sent * 2);
    growing = false;
    const found = high;
    for (const p of suspects) {
      if (found) weigh(p, found);
      if ((p.result === "forgot" || p.result === "kept") && (!low || p.sent > low.sent)) low = p;
    }
    const open = suspects.find((p) => p.result === "unclear");
    if (open && !(found?.result === "refused" && found.limit)) high = open;
    const cutToo = suspects.find((p) => p.result === "cut" && p.sent > (low?.sent ?? 0));
    if (cutToo && found && cutToo.sent < found.sent) high = cutToo;
  }
  const named = () => high?.limit ?? (model.setting && high && model.setting >= floor() * (ruler.usable ? 0.97 : 0.7) && model.setting <= high.sent * (ruler.usable ? 1.02 : 1.5) && (ruler.usable || floor() >= model.setting * 0.45) ? model.setting : void 0);
  const spent = () => probes.reduce((n2, p) => n2 + p.sent, 0);
  for (let i = 0; i < 4 && high && !named() && floor() > 0 && high.sent / floor() > 1.12; i++) {
    if (spent() > opts.max * (MOST_IN_TOTAL - 4)) break;
    const before = `${low?.sent} ${high.sent}`;
    await step(Math.sqrt(floor() * high.sent));
    if (`${low?.sent} ${high.sent}` === before) break;
  }
  let overflow = "not-reached";
  let tokens = null;
  if (high) {
    stoppedBecause = "limit found";
    tokens = named() ?? Math.round(Math.sqrt(Math.max(floor(), 1) * high.sent) / 50) * 50;
    const target = Math.min(Math.max(tokens * 1.5, high.sent * 1.1), opts.max);
    const lines = ruler.lines(target, "start");
    const sent = ruler.tokens(lines, "start");
    hooks.onStep(`Sending a system prompt of about ${sent.toLocaleString("en-US")} tokens`);
    if (high.result === "broke") {
      overflow = "crashes";
    } else {
      record("start", await ask(chat, buildPrompt("start", lines)), sent);
      overflow = high.result === "unclear" ? "unclear" : probes.some((p) => p.result === "cut") ? "cuts-silently" : high.result === "refused" ? "returns-error" : high.result === "stopped" ? "stops" : "unclear";
    }
  }
  const modelMisses = probes.some((p) => p.result === "forgot") || !modelCanRepeat;
  const leans = overflow !== "unclear" ? void 0 : model.setting !== void 0 && high && high.sent > model.setting && low?.result === "kept" ? "server-cut" : !modelCanRepeat ? "model-forgot" : void 0;
  return {
    model,
    claims: model.claims ?? null,
    setting: model.setting ?? null,
    overflow,
    leans,
    probes,
    modelMisses,
    modelCanRepeat,
    stoppedBecause,
    countsUsable: ruler.usable,
    testedUpTo: Math.max(0, ...probes.filter((p) => p.shape === "chat").map((p) => p.sent)),
    reads: {
      tokens,
      atLeast: Math.round(floor()),
      lessThan: high?.sent ?? null,
      size: named() ? "named" : ruler.usable ? "measured" : "estimated",
      confidence: !high ? "limit not reached" : overflow === "unclear" ? "disagree" : high.result === "cut" && high.because.length < 2 ? "one signal" : "two signals"
    }
  };
}
async function ask(chat, p) {
  const reply = await chat.send(p.messages);
  return { p, reply, found: findCodes(p.codes, `${reply.text}
${reply.thinking}`) };
}
function clean(m) {
  return Object.fromEntries(Object.entries(m).filter(([, v]) => v !== void 0));
}

// src/style.ts
var TONES = {
  bold: { 256: "1", 16: "1" },
  bad: { 256: "38;5;130", 16: "31" },
  fine: { 256: "38;5;29", 16: "32" },
  badBand: { 256: "1;38;5;231;48;5;130", 16: "1;97;41" },
  fineBand: { 256: "1;38;5;231;48;5;29", 16: "30;42" },
  openBand: { 256: "1;38;5;231;48;5;243", 16: "7" }
};
function chooseLook(o) {
  const { env } = o;
  const forced = env.FORCE_COLOR !== void 0 && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false";
  let color = 0;
  if (!o.noColor && !env.NO_COLOR && env.TERM !== "dumb") {
    if (forced) color = env.FORCE_COLOR === "1" ? 16 : 256;
    else if (o.tty) color = o.depth >= 8 ? 256 : o.depth >= 4 ? 16 : 0;
  }
  const lang = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  const oldTerminal = env.TERM === "linux" || env.TERM === "dumb" || o.platform !== "win32" && lang !== "" && !/utf-?8/i.test(lang);
  return { color, ascii: o.ascii ?? oldTerminal, width: Math.max(48, Math.min(o.columns ?? 80, 84)) };
}
function paint(look2, tone, text2) {
  if (look2.color === 0 || text2 === "") return text2;
  return `\x1B[${TONES[tone][look2.color]}m${text2}\x1B[0m`;
}
function wrap(text2, width) {
  const lines = [];
  let line = "";
  for (const word of text2.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}
var safe = (s) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

// src/report.ts
var n = (v) => v.toLocaleString("en-US");
var about = (v) => n(v >= 1e3 ? Math.round(v / 10) * 10 : v);
function headline(r) {
  const limit = r.reads.tokens ?? 0;
  const size = `${r.reads.size === "named" ? "" : "about "}${n(limit)} tokens`;
  const top = readsAll(r.claims, r.reads);
  switch (r.verdict) {
    case "cuts":
      return { tone: "bad", big: `Goldfish. This server reads ${size}, then forgets.`, small: "Everything above that is cut away. No error, no warning." };
    case "refuses":
      return { tone: "bad", big: `This server reads ${size}, not more.`, small: "Longer prompts get an error. Nothing is lost in silence." };
    case "stops":
      return { tone: "bad", big: `This server reads ${size}, then stops answering.`, small: "Longer prompts come back empty." };
    case "crashes":
      return { tone: "bad", big: `This server breaks above ${size}.`, small: "The connection died twice at the same size." };
    case "forgets":
      return { tone: "bad", big: "The server read it all. The model did not remember it.", small: r.modelCanRepeat ? "Nothing was cut. The model could not repeat a number from the start of the prompt. That is a weak model, not a wrong setting." : "The server counted every token. But this model cannot repeat a number even from a tiny prompt, so the result rests on the server's count alone. Try a stronger model to be sure." };
    case "unclear":
      return {
        tone: "open",
        big: "Unclear. The signals do not agree.",
        small: r.leans === "server-cut" ? "A part of the prompt was lost right where the server's setting ends. But the server says it read all of it. Most likely the server cuts, and its token count is wrong." : r.leans === "model-forgot" ? "The model cannot repeat a number even from a tiny prompt, so it cannot help to answer this. Try a stronger model on the same server." : "A part of a long prompt did not come back, and nothing else confirms why. The server may cut it, or the model may be too weak. Try a stronger model on the same server."
      };
    case "ok":
      if (r.reads.tokens !== null && top) {
        return { tone: "fine", big: `This server reads all the model can: ${size}.`, small: r.overflow === "cuts-silently" ? "Above that it cuts without a warning, so keep prompts shorter." : "Longer prompts get an error." };
      }
      return { tone: "fine", big: `Nothing lost. We sent ${about(r.testedUpTo)} tokens and all of them were read.`, small: "" };
  }
}
function render(r, look2) {
  const out = [];
  const margin = "  ";
  const inner = look2.width - 4;
  const c = (tone, s) => paint(look2, tone, s);
  const band = (mood, s) => look2.color ? paint(look2, `${mood}Band`, ` ${s} `) : ` ${s} `;
  const FULL = look2.ascii ? "#" : "█", LOST = look2.ascii ? "." : "░", HALF = look2.ascii ? "|" : "▌";
  const add = (s = "") => out.push(s ? margin + s : "");
  const marked = (name, word, mood, words) => wrap(words, inner - 22 - word.length - 2).forEach((l, i) => add(i === 0 ? `${name.padEnd(21)}${band(mood, word)} ${l}` : " ".repeat(22 + word.length + 2) + l));
  const para = (s) => wrap(s, inner).forEach((l) => add(l));
  add();
  add(`${c("bold", "goldfish")}  ${safe(r.model)} on ${safe(r.server.label)}`);
  add(r.address);
  add();
  const h = headline(r);
  const big = wrap(h.big, inner);
  big.forEach((l) => out.push(` ${band(h.tone, l.padEnd(Math.max(...big.map((x) => x.length))))}`.replace(/ +$/, "")));
  if (h.small) para(h.small);
  add();
  const limitShown = r.reads.tokens;
  const rows = [
    { name: "The model claims", value: r.claims, text: r.claims === null ? "not told by this server" : "" },
    { name: "The server is set to", value: r.setting, text: r.setting === null ? "not told by this server" : "" },
    { name: r.verdict === "unclear" ? "It seems to read" : limitShown !== null ? "It really reads" : "It really read", value: limitShown ?? r.testedUpTo, text: "", tone: limitShown !== null && r.verdict !== "ok" ? "bad" : "fine" }
  ];
  const biggest = Math.max(...rows.map((x) => x.value ?? 0), 1);
  const numbers = rows.map((x) => x.value === null ? "?" : x === rows[2] && limitShown === null ? `${about(x.value)}+` : n(x.value));
  const numWidth = Math.max(...numbers.map((s) => s.length));
  const barWidth = Math.max(10, inner - 22 - numWidth - 2);
  rows.forEach((x, i) => {
    const cells = x.value === null ? 0 : x.value / biggest * barWidth;
    let bar = x.value === null ? x.text : cells < 1 ? HALF : FULL.repeat(Math.round(cells));
    if (x.value !== null) bar = x.tone ? c(x.tone, bar) : bar;
    const share = i === 2 && r.claims && limitShown !== null && limitShown < r.claims * 0.5 ? ` ${percent(limitShown / r.claims)} of the claim` : "";
    const label = `${x.name.padEnd(21)} ${numbers[i].padStart(numWidth)}`;
    add(`${i === 2 ? c("bold", label) : label}  ${bar}${share && cells + share.length < barWidth ? share : ""}`);
  });
  if (limitShown === null && r.stoppedBecause !== "limit found") {
    add();
    para(r.stoppedBecause === "time" ? `We stopped at ${about(r.testedUpTo)} tokens because this server is slow and the next step would take long. Use --full to keep going.` : `We stopped at ${about(r.testedUpTo)} tokens. ${r.setting && r.setting > r.testedUpTo ? `Use --max ${Math.ceil(r.setting * 1.13 / 1e3) * 1e3} to test the server's setting too.` : "Use --max to test bigger prompts."}`);
  } else if (r.reads.lessThan !== null && r.reads.size !== "named" && r.verdict !== "unclear") {
    add(`Measured: more than ${about(r.reads.atLeast)}, less than ${about(r.reads.lessThan)}.`);
  }
  if (!r.countsUsable) para("This server gives no usable token count, so the sizes are estimates. They can be off by half.");
  add();
  const strips = ["chat", "start"].map((shape) => {
    const list = r.probes.filter((p) => p.shape === shape && ["cut", "refused", "stopped", "broke", "unclear"].includes(p.result));
    return list.find((p) => p.result === "cut") ?? list.at(-1);
  }).filter((p) => p !== void 0);
  if (strips.length) {
    add(c("bold", "What arrived when we sent more"));
    for (const p of strips) {
      const failed = { refused: ["ERROR", "The server refused it."], stopped: ["EMPTY", "The answer came back empty."], broke: ["BROKE", "The connection broke."] }[p.result];
      if (failed) {
        marked(p.shape === "chat" ? "A long chat" : "A long system prompt", failed[0], "bad", `${about(p.sent)} tokens sent. ${failed[1]}`);
        continue;
      }
      const w = Math.min(44, inner - 22);
      const s = strip(p, w, r.modelMisses);
      const bar = s.parts.map(([kind, size]) => kind === "kept" ? FULL.repeat(size) : c("bad", LOST.repeat(size))).join("");
      add(`${(p.shape === "chat" ? "A long chat" : "A long system prompt").padEnd(21)} ${bar}`);
      wrap(s.words, inner - 22).forEach((l) => add(" ".repeat(22) + l));
    }
    add();
  }
  if (r.modelMisses && r.verdict !== "forgets" && r.verdict !== "unclear") {
    para("Also: this model missed a number that the server did deliver. The result above rests on the server's own token count.");
    add();
  }
  if (r.toolCall) {
    const good = r.toolCall.state === "works";
    const label = { works: "works", "printed-as-text": "BROKEN", "broken-arguments": "BROKEN", refused: "REFUSED", "not-called": "unclear", "only-without-streaming": "BROKEN", failed: "FAILED" }[r.toolCall.state];
    marked("Tool call", label, good ? "fine" : label === "unclear" ? "open" : "bad", safe(r.toolCall.detail));
    add();
  }
  for (const fix of r.fixes) {
    add(c("bold", `Fix: ${fix.title}`));
    for (const s of fix.steps) {
      if (s.text) para(s.text);
      if (s.command) s.command.split("\n").forEach((l) => add(`    ${c("bold", safe(l))}`));
    }
    if (fix.note) para(fix.note);
    if (fix.source) add(`Source: ${fix.source}`);
    add();
  }
  if (r.fixes.length) {
    para("Then run goldfish again.");
    add();
  }
  para(`${r.cost.requests} requests, ${n(r.cost.promptTokens)} prompt tokens, ${duration(r.cost.seconds)}. No setting was changed.`);
  add();
  return out.join("\n");
}
function strip(p, width, weak) {
  const sent = `${about(p.sent)} tokens sent`;
  if (p.result === "unclear") return { parts: [["lost", Math.round(width / 4)], ["kept", width - Math.round(width / 4)]], words: `${sent}. ${p.seen === "part-missing" ? "A part" : p.seen === "no-answer" ? "Nothing" : "The start"} ${p.seen === "no-answer" ? "came" : "did not come"} back, but the server ${p.counted === void 0 ? "gives no usable token count" : `says it read ${about(p.counted)}`}.` };
  const read = p.counted !== void 0 && p.counted < p.sent ? p.counted : void 0;
  const lost = Math.max(1, Math.min(width - 2, Math.round((read !== void 0 ? 1 - read / p.sent : 0.25) * width)));
  const count = read !== void 0 ? `${about(p.sent)} tokens sent, ${about(read)} read.` : `${sent}.`;
  if (p.seen === "cut-middle" || p.seen === "part-missing") {
    const a = Math.round((width - lost) / 2);
    return { parts: [["kept", a], ["lost", lost], ["kept", width - a - lost]], words: `${count} LOST: the middle.` };
  }
  if (p.seen === "cut-unknown" || p.seen === "no-room") return { parts: [["kept", width - lost], ["lost", lost]], words: `${count} LOST: a part, we cannot tell which one.` };
  if (p.shape === "start") return { parts: [["lost", lost], ["kept", width - lost]], words: `${count} LOST: the start of the instructions.` };
  if (p.codes.red) return { parts: [["kept", 1], ["lost", lost], ["kept", width - lost - 1]], words: `${count} LOST: the oldest messages. Kept: the system prompt.` };
  return { parts: [["lost", lost], ["kept", width - lost]], words: `${count} LOST: the oldest messages${weak ? "" : " and the system prompt"}.` };
}
var percent = (x) => x < 1e-3 ? "under 0.1%" : x < 0.1 ? `${(x * 100).toFixed(1)}%` : `${Math.round(x * 100)}%`;
var duration = (s) => s < 1 ? "under a second" : s < 90 ? `${Math.round(s)} seconds` : `${Math.round(s / 60)} minutes`;

// src/tools.ts
var TOOLS = [{
  type: "function",
  function: {
    name: "read_file",
    description: "Read a text file from the project and return its content.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Path of the file, for example src/main.py" } },
      required: ["path"]
    }
  }
}];
var ASK = [
  { role: "system", content: "You are a coding agent. You cannot see files yourself. Use the read_file tool to read them." },
  { role: "user", content: "Read the file notes/todo.txt now." }
];
async function checkTools(chat) {
  const room = chat.room;
  chat.room = Math.max(room, 400);
  try {
    let result = judgeTool(await chat.send(ASK, TOOLS));
    if (result.state === "not-called") result = judgeTool(await chat.send(ASK, TOOLS));
    if (chat.stream && ["printed-as-text", "broken-arguments", "failed"].includes(result.state)) {
      chat.stream = false;
      const whole2 = judgeTool(await chat.send(ASK, TOOLS));
      chat.stream = true;
      if (whole2.state === "works") {
        return { state: "only-without-streaming", detail: "The call is correct without streaming, but broken with streaming. Most agents use streaming." };
      }
    }
    return result;
  } finally {
    chat.room = room;
  }
}
function judgeTool(r) {
  if (r.error) return { state: r.error.kind === "tools" || r.status === 400 ? "refused" : "failed", detail: r.error.message };
  if (r.broke) return { state: "failed", detail: r.broke };
  const calls = r.toolCalls.filter(Boolean);
  const call = calls.find((c) => c.name === "read_file") ?? calls[0];
  if (!call) {
    const t = r.text + r.thinking;
    const printed = /read_file/.test(r.text) && /<\/?tool_call|<\|?tool|<function|\[TOOL_CALLS\]|"(arguments|parameters|name)"\s*:/.test(r.text);
    if (printed) return { state: "printed-as-text", detail: "The model asked for the tool, but the call arrived as plain text. An agent cannot run it." };
    return { state: "not-called", detail: t.trim() ? "The model answered with words and did not ask for the tool." : "The model sent an empty answer." };
  }
  if (call.name !== "read_file") return { state: "broken-arguments", detail: `The call has the wrong tool name: "${call.name ?? ""}".` };
  let args;
  try {
    args = JSON.parse(call.args);
  } catch {
    return { state: "broken-arguments", detail: "The arguments of the call are not valid JSON." };
  }
  if (typeof args?.path !== "string" || !args.path.includes("todo.txt")) {
    return { state: "broken-arguments", detail: "The call came back without the file path we asked for." };
  }
  return { state: "works", detail: "The call came back correctly formed." };
}

// src/cli.ts
var version = "0.1.0";
var HELP = `
  goldfish-llm ${version}
  How much of your prompt does your model server really read?

  goldfish-llm <address> --model <name>

  Examples
    goldfish-llm http://localhost:11434 --model qwen3      Ollama
    goldfish-llm http://localhost:1234                     LM Studio, lists the models
    goldfish-llm http://localhost:8080 --json              llama.cpp, for scripts

  Options
    -m, --model <name>    Model to test. Not needed when the server has only one.
        --max <tokens>    Largest prompt to send. Normal: 36,700, enough to test a
                          32k setting. For an address on the internet: 16,000.
        --full            Test up to the server's own setting, with no time limit.
                          A slow computer may need many minutes.
        --no-tools        Skip the tool call test.
        --key-env <NAME>  Name of the environment variable that holds the API key.
                          Without it, GOLDFISH_API_KEY is used if it is set.
        --yes             Do not ask before testing an address on the internet.
        --wait <seconds>  Longest silence to accept from the server. Normal: 300.
        --json            Print the result as JSON.
        --ascii           Plain characters only.
        --no-color        No colours. NO_COLOR works too.
    -h, --help            This text.
        --version         Version number.

  Exit codes
    0  nothing wrong found        2  unclear
    1  a problem was found        3  the test could not run

  goldfish sends requests only to the address you give. It changes no settings.
`;
async function main(argv, io2) {
  let json = argv.includes("--json");
  let look2 = { color: 0, ascii: true, width: 80 };
  const status = new Status(io2, json);
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          model: { type: "string", short: "m" },
          max: { type: "string" },
          wait: { type: "string" },
          "key-env": { type: "string" },
          full: { type: "boolean" },
          "no-tools": { type: "boolean" },
          yes: { type: "boolean", short: "y" },
          json: { type: "boolean" },
          ascii: { type: "boolean" },
          "no-color": { type: "boolean" },
          help: { type: "boolean", short: "h" },
          version: { type: "boolean" }
        }
      });
    } catch (e) {
      throw new UserError(`${e.message.split(". ")[0]}. See goldfish-llm --help`);
    }
    const o = parsed.values;
    json = o.json ?? false;
    look2 = chooseLook({ tty: io2.outTty, depth: io2.depth, columns: io2.columns, env: io2.env, noColor: o["no-color"], ascii: o.ascii, platform: io2.platform });
    if (o.version) {
      io2.out(`${version}
`);
      return 0;
    }
    if (o.help || parsed.positionals.length === 0) {
      io2.out(HELP);
      return o.help ? 0 : 3;
    }
    if (parsed.positionals.length > 1) throw new UserError(`One address at a time, please. I got ${parsed.positionals.length}.`);
    const at = parseAddress(parsed.positionals[0]);
    const key = readKey(o["key-env"], io2.env);
    const wait = whole(o.wait, "--wait", 1, 86400) ?? 300;
    const maxGiven = whole(o.max, "--max", 2e3, 1e7);
    status.show("Looking for the server");
    const door = await knock(at, key);
    if (!door.up) throw new UserError(cannotReach(at, door.why));
    const server = await findServer(at, key);
    if (door.needsKey) throw new UserError(needKey(key !== void 0));
    const model = chooseModel(o.model, server.models, server.loaded, at);
    const before = await lookUp(at, server, model, key);
    const away = !at.near || before.runsElsewhere !== void 0;
    let max = maxGiven ?? (away ? 16e3 : 36700);
    if (o.full && !maxGiven && before.setting) max = Math.max(max, Math.ceil(before.setting * OVER));
    if (away && !o.yes) {
      status.clear();
      const where = before.runsElsewhere ? `This model does not run on your server. It runs at ${safe(String(before.runsElsewhere))}.` : `${at.host} is not on your own network.`;
      io2.err(`
  ${where}
  The test sends up to about ${(max * MOST_IN_TOTAL).toLocaleString("en-US")} tokens. If you pay per token, this costs money.
`);
      if (!io2.inTty) {
        io2.err("  Nothing was sent to the model. Add --yes to run the test, or --max to make it smaller.\n\n");
        return 3;
      }
      if (!await io2.confirm("  Run the test? [y/N] ")) {
        io2.err("  Stopped. Nothing was sent to the model.\n\n");
        return 3;
      }
    }
    const started = performance.now();
    const chat = new Chat(at.api, model, server.kind, wait * 1e3, key);
    let toolCall = null;
    let m;
    try {
      m = await measure(chat, before, { max, full: o.full ?? false, patience: 45 }, {
        lookUp: () => lookUp(at, server, model, key),
        onStep: (s) => status.show(s),
        beforeBig: async () => {
          if (!o["no-tools"]) {
            status.show("Trying a tool call");
            toolCall = await checkTools(chat);
          }
        },
        onSpeed: (speed, planned) => {
          const seconds = planned / speed;
          if (seconds > 60 && !json) {
            status.clear();
            io2.err(`
  This server reads about ${Math.round(speed)} tokens a second. The test can take ${duration(seconds)}. Ctrl+C stops it.
`);
          }
        }
      });
    } catch (e) {
      if (e instanceof CannotTest) throw new UserError(explainFailure(e, model, server.models, key !== void 0));
      throw e;
    }
    const report = finish(m, { at, server, model, toolCall, platform: io2.platform, chat, seconds: (performance.now() - started) / 1e3 });
    status.clear();
    io2.out(json ? `${JSON.stringify(report, null, 2)}
` : render(report, look2));
    return report.exitCode;
  } catch (e) {
    status.clear();
    if (!(e instanceof UserError)) throw e;
    if (json) io2.out(`${JSON.stringify({ tool: "goldfish-llm", version, error: e.message, exitCode: 3 }, null, 2)}
`);
    else io2.err(`
${e.message.split("\n").map((l) => `  ${l}`).join("\n")}

`);
    return 3;
  }
}
function finish(m, x) {
  const limit = m.reads.tokens;
  const limited = limit !== null && !readsAll(m.claims, m.reads);
  let verdict = m.modelMisses ? "forgets" : "ok";
  if (m.overflow === "unclear") verdict = "unclear";
  else if (limited) verdict = { "cuts-silently": "cuts", "returns-error": "refuses", stops: "stops", crashes: "crashes" }[m.overflow] ?? "ok";
  else if (m.overflow === "crashes") verdict = "crashes";
  const t = x.toolCall?.state;
  const toolBad = t !== void 0 && t !== "works" && t !== "not-called";
  const fixes = [
    limited && limit !== null && verdict !== "unclear" || m.leans === "server-cut" ? contextFix(x.server.kind, x.model, m.model, limit ?? 0, x.at, x.platform) : void 0,
    x.toolCall ? toolFix(x.server.kind, x.model, x.toolCall) : void 0
  ].filter((f) => f !== void 0);
  const exitCode = !["ok", "unclear"].includes(verdict) || toolBad ? 1 : verdict === "unclear" || t === "not-called" ? 2 : 0;
  return {
    tool: "goldfish-llm",
    version,
    address: x.at.root,
    server: { kind: x.server.kind, label: x.server.label },
    model: x.model,
    verdict,
    ...m.leans ? { leans: m.leans } : {},
    claims: m.claims,
    setting: m.setting,
    reads: m.reads,
    overflow: m.overflow,
    testedUpTo: m.testedUpTo,
    stoppedBecause: m.stoppedBecause,
    modelMisses: m.modelMisses,
    modelCanRepeat: m.modelCanRepeat,
    countsUsable: m.countsUsable,
    probes: m.probes,
    toolCall: x.toolCall,
    fixes,
    cost: { requests: x.chat.requests, promptTokens: x.chat.promptTokens, seconds: Math.round(x.seconds * 10) / 10 },
    exitCode
  };
}
function readKey(name, env) {
  if (name === void 0) return env.GOLDFISH_API_KEY || void 0;
  if (!env[name]) throw new UserError(/^[A-Z_][A-Z0-9_]*$/i.test(name) ? `The environment variable ${name} is empty.` : "--key-env wants the NAME of an environment variable, not the key itself.");
  return env[name];
}
function whole(v, name, min, max) {
  if (v === void 0) return void 0;
  const k = /^([\d.,_]+)\s*k$/i.exec(v);
  const value = k ? Number(k[1].replace(/[,_]/g, "")) * 1e3 : Number(v.replace(/[,_]/g, ""));
  if (!Number.isInteger(value) || value < min || value > max) throw new UserError(`${name} needs a whole number from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}.`);
  return value;
}
function chooseModel(asked, models, loaded, at) {
  if (asked) return asked;
  if (models.length === 1) return models[0];
  if (models.length === 0) throw new UserError("The server lists no chat models. Load one first, or name it with --model.");
  const list = models.slice(0, 20).map((m) => `    ${safe(m)}${loaded.includes(m) ? "   (loaded)" : ""}`);
  if (models.length > 20) list.push(`    and ${models.length - 20} more`);
  const pick = loaded.find((m) => models.includes(m)) ?? models[0];
  throw new UserError(`Which model? This server has ${models.length}:

${list.join("\n")}

For example: goldfish-llm ${at.root} --model ${safe(pick)}`);
}
var cannotReach = (at, why) => `Nothing answers at ${at.root} (${safe(why ?? "no answer")}).
Is the server running? Usual addresses: Ollama http://localhost:11434, LM Studio http://localhost:1234,
llama.cpp http://localhost:8080, vLLM http://localhost:8000.`;
var needKey = (had) => had ? "The server did not accept this API key." : "This server wants an API key.\nPut it in the environment variable GOLDFISH_API_KEY, or name your own variable with --key-env NAME.";
function explainFailure(e, model, models, hadKey) {
  const kind = e.reply.error?.kind;
  const said = safe(e.message);
  if (kind === "auth") return needKey(hadKey);
  if (kind === "money") return `The server refused for a reason that is not about size: ${said}`;
  if (kind === "model") return `The server does not know the model "${safe(model)}".${models.length ? `
It has: ${models.slice(0, 12).map(safe).join(", ")}` : ""}
It said: ${said}`;
  if (kind === "redirect") return said;
  return `The test could not run. The server said: ${said}`;
}
var Status = class {
  constructor(io2, json) {
    this.io = io2;
    this.json = json;
  }
  io;
  json;
  timer;
  since = 0;
  show(textNow) {
    if (!this.io.errTty || this.json) return;
    this.clear();
    this.since = Date.now();
    const draw = () => {
      const s = Math.round((Date.now() - this.since) / 1e3);
      this.io.err(`\r\x1B[2K  ${textNow} ...${s > 1 ? ` ${s}s` : ""}`);
    };
    draw();
    this.timer = setInterval(draw, 1e3);
    this.timer.unref();
  }
  clear() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = void 0;
    this.io.err("\r\x1B[2K");
  }
};

// src/bin.ts
var io = {
  out: (s) => void process.stdout.write(s),
  err: (s) => void process.stderr.write(s),
  env: process.env,
  platform: process.platform,
  outTty: process.stdout.isTTY ?? false,
  errTty: process.stderr.isTTY ?? false,
  inTty: process.stdin.isTTY ?? false,
  depth: process.stdout.isTTY ? process.stdout.getColorDepth() : 1,
  columns: process.stdout.columns,
  async confirm(q) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const a = await rl.question(q);
    rl.close();
    return /^y(es)?$/i.test(a.trim());
  }
};
process.stdout.on("error", (e) => {
  if (e.code === "EPIPE") process.exit();
  throw e;
});
main(process.argv.slice(2), io).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`
  goldfish itself failed. Please report this: ${e.stack}
`);
    process.exitCode = 3;
  }
);
