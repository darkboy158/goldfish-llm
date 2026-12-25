export type ServerKind = "ollama" | "lmstudio" | "llamacpp" | "vllm" | "unknown";

export interface ServerInfo {
  kind: ServerKind;
  /** Name to print, for example "Ollama 0.32.1". */
  label: string;
  models: string[];
  loaded: string[];
}

export interface ModelInfo {
  /** Largest context the model says it supports. */
  claims?: number;
  /** Context the server says it is using for this model right now. */
  setting?: number;
  /** Ollama only: the model file itself pins num_ctx, so an environment variable would not change it. */
  pinned?: boolean;
  /** llama.cpp only: number of parallel slots. */
  slots?: number;
  /** The server passes the request on to a machine elsewhere (Ollama cloud models). */
  runsElsewhere?: string;
}

export type CodeName = "red" | "blue" | "white" | "green" | "yellow";
export type Codes = Record<CodeName, string>;

/**
 * "chat": a long session. A short system message, then many turns.
 * "start": how a coding agent opens. A very long system message, then one short question.
 */
export type Shape = "chat" | "start";

export interface ApiError {
  kind: "context" | "auth" | "money" | "model" | "tools" | "redirect" | "other";
  status: number;
  message: string;
  /** Context size named inside the error, if any. */
  limit?: number;
}

export interface ToolCall { id?: string; name?: string; args: string }

export interface Reply {
  ok: boolean;
  status: number;
  error?: ApiError;
  /** The connection broke before a full answer arrived. */
  broke?: string;
  text: string;
  thinking: string;
  toolCalls: ToolCall[];
  finish?: string;
  promptTokens?: number;
  outTokens?: number;
  ms: number;
  firstMs?: number;
  streamed: boolean;
}

/** What one request showed, before the server's own setting is taken into account. */
export type Seen =
  | "read"          // the start came back
  | "cut-start"     // the start is gone and the server counted fewer tokens
  | "cut-middle"    // the start came back, the middle did not, fewer tokens counted
  | "cut-unknown"   // fewer tokens counted and no code came back at all: something was cut, we cannot say what
  | "refused"       // the server returned an error about the size
  | "stopped"       // the server gave up with an empty, cut-off answer
  | "no-room"       // everything was counted, but the context was so full that the answer was cut off
  | "broke"         // the connection or the model process died
  | "part-missing"  // the start came back, a later part did not, and the token count does not confirm a cut
  | "start-missing" // the start did not come back, but the token count does not confirm a cut
  | "count-low"     // every code came back, but the count is too low
  | "no-answer";    // no code came back, not even the one next to the question

export interface Probe {
  shape: Shape;
  /** Tokens we believe we sent, from the server's own counting on small prompts. */
  sent: number;
  /** Tokens the server says it read. */
  counted?: number;
  codes: Record<CodeName, boolean>;
  seen: Seen;
  /** Final reading, after comparing with the server's setting. */
  result: "kept" | "cut" | "refused" | "stopped" | "broke" | "forgot" | "unclear";
  /** Which signals support the result. */
  because: string[];
  error?: string;
  limit?: number;
  ms: number;
}

export type Overflow = "cuts-silently" | "returns-error" | "stops" | "crashes" | "not-reached" | "unclear";

export type ToolState = "works" | "printed-as-text" | "broken-arguments" | "refused" | "not-called" | "only-without-streaming" | "failed";
export interface ToolResult { state: ToolState; detail: string }

export interface Fix { title: string; steps: { text: string; command?: string }[]; note?: string; source?: string }

export type Verdict = "ok" | "cuts" | "refuses" | "stops" | "crashes" | "forgets" | "unclear";

export interface Report {
  tool: "goldfish-llm";
  version: string;
  address: string;
  server: { kind: ServerKind; label: string };
  model: string;
  verdict: Verdict;
  /** For "unclear": which way the evidence leans. */
  leans?: "server-cut" | "model-forgot";
  claims: number | null;
  setting: number | null;
  reads: {
    tokens: number | null;
    atLeast: number;
    lessThan: number | null;
    /**
     * "named": the server's setting or its error names the number, and the test agrees with it.
     * "measured": between atLeast and lessThan. "estimated": the same, but without a usable token
     * count, so it can be off by half.
     */
    size: "named" | "measured" | "estimated";
    /** "two signals": code and token count agree. "one signal": only one of them could be used. */
    confidence: "two signals" | "one signal" | "disagree" | "limit not reached";
  };
  overflow: Overflow;
  testedUpTo: number;
  stoppedBecause: "limit found" | "test size" | "time";
  modelMisses: boolean;
  /** false: the model could not repeat a code even from a tiny prompt, so only the token count could be used. */
  modelCanRepeat: boolean;
  countsUsable: boolean;
  probes: Probe[];
  toolCall: ToolResult | null;
  fixes: Fix[];
  cost: { requests: number; promptTokens: number; seconds: number };
  exitCode: number;
}
