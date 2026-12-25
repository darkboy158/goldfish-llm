/**
 * What each server does with a prompt that does not fit. Written from the servers' source code and
 * documentation. docs/SOURCES.md says which part comes from where, and which part is a guess.
 */
export interface Msg { role: string; content: string }
export interface Refusal { status: number; body: unknown; inStream?: boolean }
/** shifts: the server frees room while it writes, so a full context does not end the answer. */
export type Fit = { kept: string[]; shifts?: boolean } | { refuse: Refusal } | { stop: string[] } | { crash: true };
export type Render = (messages: Msg[]) => string[];
export type OverflowRule = (messages: Msg[], render: Render, ctx: number) => Fit;

const openaiError = (status: number, message: string, type: string, code: unknown = null) => ({ status, body: { error: { message, type, param: null, code } } });

/** Ollama, server/prompt.go chatPrompt: drop whole messages from the front, always keep system messages and the last one. */
function dropOldest(messages: Msg[], render: Render, ctx: number): string[] {
  const last = messages.length - 1;
  for (let i = 0; i <= last; i++) {
    const system = messages.slice(0, i).filter((m) => m.role === "system");
    const tokens = render([...system, ...messages.slice(i)]);
    if (tokens.length <= ctx || i === last) return tokens;
  }
  return [];
}

/** Ollama, models with an Ollama template: what is still too long is cut by tokens, down to about half (llm/llama_server.go). */
export const ollamaTemplate: OverflowRule = (messages, render, ctx) => {
  const tokens = dropOldest(messages, render, ctx);
  if (tokens.length <= ctx - 1) return { kept: tokens, shifts: true };
  const keep = 5; // num_keep 4, plus the start token
  const limit = ctx - Math.max(Math.floor((ctx - keep) / 2), 1);
  return { kept: [...tokens.slice(0, keep), ...tokens.slice(keep + tokens.length - limit)], shifts: true };
};

/** Ollama, models that cannot shift their context (vision models, deepseek2): an error instead of the second cut. */
export const ollamaNoShift: OverflowRule = (messages, render, ctx) => {
  const tokens = dropOldest(messages, render, ctx);
  if (tokens.length <= ctx - 1) return { kept: tokens };
  return { refuse: openaiError(400, "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length", "invalid_request_error") };
};

/** Ollama, models that use the template inside the GGUF file: the error comes from llama-server and names the sizes. */
export const ollamaNative: OverflowRule = (messages, render, ctx) => {
  const tokens = dropOldest(messages, render, ctx);
  if (tokens.length < ctx) return { kept: tokens, shifts: true };
  return { refuse: openaiError(400, `request (${tokens.length} tokens) exceeds the available context size (${ctx} tokens), try increasing it`, "invalid_request_error") };
};

/** llama.cpp server, tools/server/server-context.cpp. */
export const llamacpp: OverflowRule = (messages, render, ctx) => {
  const tokens = render(messages);
  if (tokens.length < ctx) return { kept: tokens };
  return { refuse: { status: 400, body: { error: {
    code: 400, message: `request (${tokens.length} tokens) exceeds the available context size (${ctx} tokens), try increasing it`,
    type: "exceed_context_size_error", n_prompt_tokens: tokens.length, n_ctx: ctx,
  } } } };
};

/** vLLM, vllm/entrypoints/serve/utils/api_utils.py get_max_tokens. */
export const vllm: OverflowRule = (messages, render, ctx) => {
  const tokens = render(messages);
  if (tokens.length <= ctx) return { kept: tokens };
  return { refuse: openaiError(400, `Input length (${tokens.length}) exceeds model's maximum context length (${ctx}).`, "BadRequestError", 400) };
};

/** LM Studio "truncateMiddle": keeps the system prompt and the first user message, cuts what follows. */
export const lmstudioMiddle: OverflowRule = (messages, render, ctx) => {
  const tokens = render(messages);
  if (tokens.length <= ctx) return { kept: tokens };
  const firstUser = messages.findIndex((m) => m.role === "user");
  const head = render(messages.slice(0, firstUser + 1)).length;
  const fill = ctx - 256; // a guess: leaves room for the answer
  if (head > ctx * 0.8) return { refuse: { status: 200, inStream: true, body: { error: { message: "The number of tokens to keep from the initial prompt is greater than the context length." } } } };
  return { kept: [...tokens.slice(0, head), ...tokens.slice(tokens.length - (fill - head))] };
};

/** LM Studio "rollingWindow": keeps the newest tokens and leaves room for the answer (a guess). */
export const keepNewest: OverflowRule = (messages, render, ctx) => {
  const tokens = render(messages);
  return { kept: tokens.length < ctx ? tokens : tokens.slice(-(ctx - 256)) };
};

/** Keeps the newest tokens but fills the context to the last place, so the answer has no room at all. */
export const fullToTheBrim: OverflowRule = (messages, render, ctx) => ({ kept: render(messages).slice(-ctx) });

/** LM Studio with its newer engine, as quoted in its bug tracker. The error arrives inside a stream with status 200. */
export const lmstudioError: OverflowRule = (messages, render, ctx) => {
  const tokens = render(messages);
  if (tokens.length < ctx) return { kept: tokens };
  return { refuse: { status: 200, inStream: true, body: { error: { message: `request (${tokens.length} tokens) exceeds the available context size (${ctx} tokens), try increasing it` } } } };
};

/** Keeps the front and drops the end, question included. */
export const keepOldest: OverflowRule = (messages, render, ctx) => ({ kept: render(messages).slice(0, ctx) });

/** A plain cut out of the exact middle of the text. */
export const cutMiddle: OverflowRule = (messages, render, ctx) => {
  const t = render(messages);
  return t.length <= ctx ? { kept: t } : { kept: [...t.slice(0, Math.floor(ctx / 2)), ...t.slice(t.length - Math.ceil(ctx / 2))] };
};

/** Gives an empty answer with finish_reason "length". */
export const stops: OverflowRule = (messages, render, ctx) => {
  const t = render(messages);
  return t.length < ctx ? { kept: t } : { stop: t };
};

export const crashes: OverflowRule = (messages, render, ctx) => {
  const t = render(messages);
  return t.length < ctx ? { kept: t } : { crash: true };
};

/** Reads everything, whatever its pages say. Always has room for the answer. */
export const noLimit: OverflowRule = (messages, render) => ({ kept: render(messages), shifts: true });
