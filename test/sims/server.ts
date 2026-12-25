import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { answer, seeded, tokenize, TOKENIZERS, type Persona, type TokenizerSpec } from "./model.ts";
import * as rules from "./overflow.ts";
import type { Msg, OverflowRule } from "./overflow.ts";

export type Face = "ollama" | "llamacpp" | "vllm" | "lmstudio" | "plain";
export type Counting =
  | "honest"         // tokens the model really got
  | "sent"           // tokens before the cut: the server hides what it did
  | "missing" | "zero" | "constant"
  | "not-in-stream"; // only with a whole answer
export type ToolHabit = "good" | "text" | "bad-json" | "talks" | "refuses" | "stream-broken" | "wrong-path" | "object-args";

export interface SimSpec {
  face: Face;
  ctx: number;
  rule: OverflowRule;
  model?: string;
  claims?: number;
  /** What the information pages say, when it differs from the truth. null: they say nothing. */
  says?: number | null;
  persona?: Persona;
  counting?: Counting;
  tools?: ToolHabit;
  tokenizer?: TokenizerSpec;
  transport?: "both" | "stream-only" | "whole-only" | "always-stream" | "no-usage-option";
  key?: string;
  /** Prompt reading speed in tokens a second. */
  speed?: number;
  overhead?: number;
  /** Ollama: the model file pins num_ctx. */
  pinned?: boolean;
  slots?: number;
  cloud?: boolean;
  redirectTo?: string;
  hang?: boolean;
  strict?: string[];
  extraModels?: string[];
  seed?: number;
}

export interface Sim { url: string; seen: { path: string; body: any; auth?: string }[]; close(): Promise<void> }

export async function startSim(spec: SimSpec, port = 0): Promise<Sim> {
  const s = {
    model: "sim-model", claims: 131_072, persona: "good" as Persona, counting: "honest" as Counting, tools: "good" as ToolHabit,
    tokenizer: TOKENIZERS.digits as TokenizerSpec, transport: "both", overhead: 4, seed: 7, ...spec,
  };
  const says = spec.says === undefined ? s.ctx : spec.says;
  const random = seeded(s.seed);
  const seen: Sim["seen"] = [];
  let loaded = false;

  const render = (messages: Msg[]): string[] => {
    const out: string[] = [];
    for (const m of messages) out.push("<|im_start|>", ...tokenize(`${m.role}\n${m.content}`, s.tokenizer), "<|im_end|>", ...Array(Math.max(0, s.overhead - 3)).fill("\n"));
    out.push("<|im_start|>", "assistant", "\n");
    return out;
  };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const list = () => {
    const ids = [s.model, ...(s.extraModels ?? [])];
    if (s.face === "vllm") return ids.map((id) => ({ id, object: "model", owned_by: "vllm", root: id, ...(says === null ? {} : { max_model_len: says }) }));
    if (s.face === "llamacpp") return ids.map((id) => ({ id, object: "model", owned_by: "llamacpp", meta: { n_ctx_train: s.claims, ...(says === null ? {} : { n_ctx: says }) } }));
    return ids.map((id) => ({ id, object: "model", owned_by: s.face === "ollama" ? "library" : "organization_owner" }));
  };

  function pages(path: string, body: any): unknown {
    if (path === "/v1/models") return { object: "list", data: list() };
    if (s.face === "ollama") {
      const full = `${s.model}:latest`;
      if (path === "/api/version") return { version: "0.0.0-sim" };
      if (path === "/api/ps") return { models: loaded && says !== null ? [{ name: full, model: full, context_length: says }] : [] };
      if (path === "/api/show") {
        if (body?.model !== s.model && body?.model !== full) return undefined;
        return {
          model_info: { "general.architecture": "simarch", "simarch.context_length": s.claims },
          parameters: s.pinned ? `stop                           "<|im_end|>"\nnum_ctx                        ${s.ctx}` : "",
          capabilities: s.tools === "refuses" ? ["completion"] : ["completion", "tools"],
          ...(s.cloud ? { remote_host: "https://ollama.com:443", remote_model: s.model } : {}),
        };
      }
    }
    if (s.face === "llamacpp" && path === "/props") return { default_generation_settings: says === null ? {} : { n_ctx: says }, total_slots: s.slots ?? 1 };
    if (s.face === "vllm" && path === "/version") return { version: "0.0.0-sim" };
    if (s.face === "lmstudio") {
      if (path === "/api/v1/models") {
        return { models: [{ type: "llm", key: s.model, max_context_length: s.claims, loaded_instances: loaded && says !== null ? [{ id: s.model, config: { context_length: says } }] : [] }] };
      }
      if (path === "/api/v0/models") {
        return { object: "list", data: [
          { id: s.model, type: "llm", state: loaded ? "loaded" : "not-loaded", max_context_length: s.claims, ...(loaded && says !== null ? { loaded_context_length: says } : {}) },
          { id: "text-embedding-sim", type: "embeddings", state: "not-loaded", max_context_length: 2048 },
        ] };
      }
    }
    return undefined;
  }

  async function chat(body: any, res: ServerResponse): Promise<void> {
    loaded = true;
    if (body.model !== s.model && body.model !== `${s.model}:latest`) {
      return json(res, 404, { error: { message: `model "${body.model}" not found, try pulling it first`, type: "not_found_error", param: null, code: null } });
    }
    for (const field of s.strict ?? []) if (body[field] !== undefined) return json(res, 400, { error: { message: `Unsupported parameter: '${field}'.${field === "max_tokens" ? " Use 'max_completion_tokens' instead." : ""}`, type: "invalid_request_error", param: field, code: "unsupported_parameter" } });
    if (s.transport === "stream-only" && !body.stream) return json(res, 400, { error: { message: "Stream must be set to true", type: "invalid_request_error" } });
    if (s.transport === "whole-only" && body.stream) return json(res, 400, { error: { message: "streaming is not supported by this server", type: "invalid_request_error" } });
    if (s.transport === "no-usage-option" && body.stream_options) return json(res, 400, { detail: "Extra inputs are not permitted: stream_options" });

    const stream = s.transport === "always-stream" || body.stream === true;
    const messages: Msg[] = body.messages;
    const before = render(messages).length;
    const fit = s.rule(messages, render, s.ctx);
    if ("crash" in fit) { res.destroy(); return; }
    if ("refuse" in fit) {
      if (!fit.refuse.inStream || !stream) return json(res, fit.refuse.inStream ? 400 : fit.refuse.status, fit.refuse.body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: error\ndata: ${JSON.stringify(fit.refuse.body)}\n\n`);
      return;
    }
    const kept = "kept" in fit ? fit.kept : fit.stop;
    if (s.speed) await new Promise((r) => setTimeout(r, (kept.length / s.speed!) * 1000));
    const room = body.max_tokens ?? body.max_completion_tokens ?? 1000;
    let said = answer(kept, s.persona, "kept" in fit && fit.shifts ? room : Math.min(room, Math.max(1, s.ctx - kept.length)), random);
    if ("stop" in fit) said = { text: "", thinking: "", out: 0, finish: "length" };

    let calls: any[] | undefined;
    if (body.tools) {
      if (s.tools === "refuses") {
        return json(res, 400, { error: { message: s.face === "vllm" ? "\"auto\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set" : `registry.ollama.ai/library/${s.model} does not support tools`, type: "invalid_request_error", param: null, code: null } });
      }
      const habit = s.tools === "stream-broken" ? (stream ? "text" : "good") : s.tools;
      const call = (args: unknown) => [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: args } }];
      said = { text: "", thinking: "", out: 20, finish: "stop" };
      if (habit === "good") calls = call("{\"path\": \"notes/todo.txt\"}");
      if (habit === "bad-json") calls = call("{\"path\": \"notes/todo.txt\"");
      if (habit === "wrong-path") calls = call("{\"file\": \"notes\"}");
      if (habit === "object-args") calls = call({ path: "notes/todo.txt" });
      if (habit === "text") said.text = "<tool_call>\n{\"name\": \"read_file\", \"arguments\": {\"path\": \"notes/todo.txt\"}}\n</tool_call>";
      if (habit === "talks") said.text = "I would use read_file for that. What does the file contain?";
    }

    const counted = { honest: kept.length, "not-in-stream": kept.length, sent: before, zero: 0, constant: 512, missing: undefined }[s.counting];
    const usage = counted === undefined || (s.counting === "not-in-stream" && stream) ? undefined
      : { prompt_tokens: counted, completion_tokens: said.out, total_tokens: counted + said.out };
    const finish = calls ? "tool_calls" : said.finish;
    const thinkingField = s.face === "ollama" ? "reasoning" : "reasoning_content";
    if (!stream) {
      return json(res, 200, { id: "x", object: "chat.completion", model: s.model, choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: said.text, ...(said.thinking ? { [thinkingField]: said.thinking } : {}), ...(calls ? { tool_calls: calls } : {}) } }], ...(usage ? { usage } : {}) });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (x: unknown) => res.write(`data: ${JSON.stringify(x)}\n\n`);
    const delta = (d: unknown, finish_reason: string | null = null) => send({ id: "x", object: "chat.completion.chunk", model: s.model, choices: [{ index: 0, delta: d, finish_reason }] });
    delta({ role: "assistant", content: "" });
    for (const part of said.thinking.match(/.{1,40}/gs) ?? []) delta({ [thinkingField]: part });
    for (const part of said.text.match(/.{1,9}/gs) ?? []) delta({ content: part });
    if (calls) {
      const whole = calls[0].function.arguments;
      if (typeof whole !== "string") delta({ tool_calls: calls });
      else {
        delta({ tool_calls: [{ ...calls[0], function: { name: "read_file", arguments: "" } }] });
        for (const part of whole.match(/.{1,6}/gs) ?? []) delta({ tool_calls: [{ index: 0, function: { arguments: part } }] });
      }
    }
    delta({}, finish);
    if (usage && (body.stream_options?.include_usage || s.transport === "always-stream")) send({ id: "x", object: "chat.completion.chunk", choices: [], usage });
    res.end("data: [DONE]\n\n");
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const part of req) raw += part;
    const path = (req.url ?? "/").split("?")[0]!;
    let body: any;
    try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
    seen.push({ path, body, auth: req.headers.authorization });
    if (s.redirectTo) { res.writeHead(307, { location: s.redirectTo + path }); res.end(); return; }
    // llama.cpp answers /v1/models without a key, the others do not.
    if (s.key && req.headers.authorization !== `Bearer ${s.key}` && !(s.face === "llamacpp" && path === "/v1/models")) {
      return json(res, 401, { error: { message: "Invalid API Key", type: "authentication_error", code: 401 } });
    }
    if (path === "/v1/chat/completions" && req.method === "POST") {
      if (s.hang) return;
      return chat(body, res);
    }
    const page = pages(path, body);
    if (page !== undefined) return json(res, 200, page);
    // LM Studio answers unknown pages with status 200 and an error text.
    if (s.face === "lmstudio") return json(res, 200, { error: `Unexpected endpoint or method. (${req.method} ${path})` });
    return json(res, 404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

export { rules };
