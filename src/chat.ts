import { Broke, request, text, type Raw } from "./http.ts";
import type { ApiError, Reply, ServerKind, ToolCall } from "./types.ts";

export interface Message { role: "system" | "user" | "assistant"; content: string }

/**
 * Sends chat requests the way an agent does (streaming, usage included), and adapts when the
 * server does not accept part of the request. Each adaptation is tried once.
 */
export class Chat {
  requests = 0;
  promptTokens = 0;
  stream = true;
  private usageInStream = true;
  private temperature = true;
  private quietThinking = true;
  private limitField: "max_tokens" | "max_completion_tokens" = "max_tokens";
  /** Room for the answer. Raised once when a model spends it all on thinking. */
  room = 160;

  constructor(
    private api: string,
    private model: string,
    private kind: ServerKind,
    private quietMs: number,
    private key?: string,
  ) {}

  private body(messages: Message[], tools?: unknown[]) {
    const b: Record<string, unknown> = { model: this.model, messages, stream: this.stream, [this.limitField]: this.room };
    if (this.temperature) b.temperature = 0;
    if (this.stream && this.usageInStream) b.stream_options = { include_usage: true };
    if (tools) b.tools = tools;
    if (this.quietThinking) {
      if (this.kind === "ollama") b.reasoning_effort = "none";
      if (this.kind === "llamacpp" || this.kind === "vllm") b.chat_template_kwargs = { enable_thinking: false };
    }
    return b;
  }

  async send(messages: Message[], tools?: unknown[]): Promise<Reply> {
    const tried = new Set<string>();
    for (;;) {
      const reply = await this.once(messages, tools);
      const change = reply.error && !["context", "auth", "money"].includes(reply.error.kind)
        ? this.adapt(reply.error.message) : undefined;
      if (!change || tried.has(change)) return reply;
      tried.add(change);
      if (change === "stream") this.stream = !this.stream;
      if (change === "usage") this.usageInStream = false;
      if (change === "limit") this.limitField = "max_completion_tokens";
      if (change === "thinking") this.quietThinking = false;
      if (change === "temperature") this.temperature = false;
    }
  }

  private adapt(message: string): string | undefined {
    if (/stream_options|include_usage/i.test(message) && this.usageInStream) return "usage";
    if (/\bstream(ing)?\b/i.test(message)) return "stream";
    if (/max_completion_tokens/i.test(message)) return "limit";
    if (/reasoning|thinking|chat_template_kwargs/i.test(message) && this.quietThinking) return "thinking";
    if (/temperature/i.test(message) && this.temperature) return "temperature";
    return undefined;
  }

  private async once(messages: Message[], tools?: unknown[]): Promise<Reply> {
    this.requests++;
    const started = performance.now();
    const reply: Reply = { ok: false, status: 0, text: "", thinking: "", toolCalls: [], ms: 0, streamed: false };
    let raw: Raw;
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
}

async function readStream(raw: Raw, reply: Reply, started: number): Promise<void> {
  let buffer = "";
  let events = 0;
  let done = false;
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { done = true; return; }
    let j: any;
    try { j = JSON.parse(data); } catch { return; }
    events++;
    if (j?.error) { reply.error = readError(raw.status, data); return; }
    const choice = j?.choices?.[0];
    if (choice?.delta) {
      addPart(reply, choice.delta);
      if (reply.firstMs === undefined && (reply.text || reply.thinking || reply.toolCalls.length)) reply.firstMs = performance.now() - started;
    }
    if (choice?.finish_reason) { reply.finish = choice.finish_reason; }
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

function readWhole(body: string, reply: Reply): void {
  let j: any;
  try { j = JSON.parse(body); } catch {
    reply.error = { kind: "other", status: reply.status, message: "The answer was not JSON. Is this the address of a model server?" };
    return;
  }
  const message = j?.choices?.[0]?.message;
  if (j?.error || !message) { reply.error = readError(reply.status, body); return; }
  addPart(reply, message);
  reply.finish = j.choices[0].finish_reason ?? undefined;
  readUsage(j.usage, reply);
}

function readUsage(usage: any, reply: Reply): void {
  if (Number.isFinite(usage?.prompt_tokens)) reply.promptTokens = usage.prompt_tokens;
  if (Number.isFinite(usage?.completion_tokens)) reply.outTokens = usage.completion_tokens;
}

function addPart(reply: Reply, part: any): void {
  if (typeof part.content === "string") reply.text += part.content;
  const thinking = part.reasoning_content ?? part.reasoning;
  if (typeof thinking === "string") reply.thinking += thinking;
  if (!Array.isArray(part.tool_calls)) return;
  for (const [i, call] of part.tool_calls.entries()) {
    const at: number = Number.isInteger(call?.index) ? call.index : i;
    const slot: ToolCall = (reply.toolCalls[at] ??= { args: "" });
    if (call?.id) slot.id = call.id;
    if (call?.function?.name) slot.name = (slot.name ?? "") + call.function.name;
    const args = call?.function?.arguments;
    if (typeof args === "string") slot.args += args;
    else if (args !== undefined && args !== null) slot.args = `(not a string) ${JSON.stringify(args)}`;
  }
}

const SIZE = /context (length|size|window)|context_length|maximum context|n_ctx|tokens to keep from the initial prompt|prompt is (too long|longer)|too many tokens|exceeds? .{0,40}(tokens|context)/i;
const MONEY = /quota|billing|credit|payment|rate.?limit/i;

export function readError(status: number, body: string): ApiError {
  let e: any;
  try { const j = JSON.parse(body); e = j?.error ?? j?.detail ?? j; } catch { /* plain text or HTML */ }
  let message = typeof e === "string" ? e : typeof e?.message === "string" ? e.message : "";
  if (!message) message = /<html|<!doctype/i.test(body) ? "The server answered with a web page, not with JSON." : body.trim();
  message = message.replace(/\s+/g, " ").slice(0, 400) || `HTTP ${status} without an explanation`;
  let kind: ApiError["kind"] = "other";
  if (status === 401 || status === 403) kind = "auth";
  else if (status === 402 || status === 429 || MONEY.test(message)) kind = "money";
  else if (e?.type === "exceed_context_size_error" || e?.code === "context_length_exceeded" || SIZE.test(message)) kind = "context";
  else if (/tool/i.test(message)) kind = "tools";
  else if (status === 404 || /model.{0,80}(not found|does not exist)/i.test(message)) kind = "model";
  return { kind, status, message, limit: kind === "context" ? readLimit(e, message) : undefined };
}

function readLimit(e: any, message: string): number | undefined {
  if (Number.isInteger(e?.n_ctx) && e.n_ctx > 0) return e.n_ctx;
  const m = /context (?:length|size|window)(?: is| of)?\s*\(?\s*(\d[\d,]*)/i.exec(message);
  const n = m ? Number(m[1]!.replace(/,/g, "")) : NaN;
  return n >= 128 ? n : undefined;
}
