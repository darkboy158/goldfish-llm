import type { CodeName, Probe, Reply, Report, Seen, Shape } from "./types.ts";

/** A count this far below what we sent cannot be explained by uneven filler text. */
export const SHORT = 0.93;

export interface Evidence {
  shape: Shape;
  sent: number;
  counted?: number;
  codes: Record<CodeName, boolean>;
  reply: Pick<Reply, "error" | "broke" | "finish" | "text" | "thinking" | "outTokens">;
  /** Tokens we allowed for the answer. */
  room: number;
}

/** True when the server reads everything the model can, as far as the test can tell the two sizes apart. */
export function readsAll(claims: number | null | undefined, reads: Report["reads"]): boolean {
  if (!claims || reads.tokens === null) return false;
  if (reads.size === "named") return reads.tokens >= claims * 0.97;
  if (reads.size === "measured") return (reads.lessThan ?? 0) >= claims * 0.97;
  return reads.tokens >= claims * 0.75;
}

/** Reads one answer on its own. No knowledge of the server's setting here. */
export function look(e: Evidence): Seen {
  if (e.reply.error?.kind === "context") return "refused";
  if (e.reply.broke) return "broke";
  const { red, blue, white, green, yellow } = e.codes;
  // In a chat the system message is often protected, so the oldest message is the honest "start".
  const start = e.shape === "chat" ? blue : red;
  const middle = white && green && (e.shape === "chat" || blue);
  const short = e.counted !== undefined && e.counted < e.sent * SHORT;
  // Without a count of the answer: no tokenizer makes a token out of less than one character.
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

/**
 * Three signals: the codes, the server's token count, and the server's own setting.
 * Two that agree are enough. When they pull in different directions the answer is "unclear".
 */
export function settle(
  seen: Seen,
  ctx: { sent: number; counted?: number; setting?: number; modelCanRepeat: boolean },
): Pick<Probe, "result" | "because"> {
  const full = ctx.counted !== undefined && ctx.counted >= ctx.sent * SHORT;
  const roomy = ctx.setting !== undefined && ctx.sent <= ctx.setting * 0.97;
  const tight = ctx.setting !== undefined && ctx.sent > ctx.setting;
  switch (seen) {
    case "refused": return { result: "refused", because: ["server error"] };
    case "broke": return { result: "broke", because: ["connection"] };
    case "stopped": return { result: "stopped", because: ["empty answer"] };
    case "no-room":
      // A prompt above the setting was accepted and left the context full to the last place: it was cut to fit.
      if (ctx.counted === undefined && ctx.modelCanRepeat && tight) return { result: "cut", because: ["no room left for the answer", "server setting"] };
      return { result: "unclear", because: [full ? "token count says kept" : "no usable token count", "no room left for the answer"] };
    case "read": return { result: "kept", because: full ? ["codes", "token count"] : ["codes"] };
    case "cut-start":
    case "cut-middle":
    case "cut-unknown":
      return { result: "cut", because: ctx.modelCanRepeat && seen !== "cut-unknown" ? ["codes", "token count"] : ["token count"] };
    case "count-low":
      return { result: "unclear", because: ["codes say kept", "token count says cut"] };
    case "part-missing":
      // The start is there and the count is full. A weak model often misses the middle of a long prompt.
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
