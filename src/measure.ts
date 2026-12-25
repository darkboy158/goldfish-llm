import type { Chat } from "./chat.ts";
import { look, settle, SHORT } from "./judge.ts";
import { buildPrompt, FEWEST_LINES, findCodes, type Prompt } from "./prompt.ts";
import type { ModelInfo, Overflow, Probe, Reply, Report, Shape } from "./types.ts";

export interface Options {
  /** Largest prompt to send, in tokens. */
  max: number;
  /** Ignore the time limit. */
  full: boolean;
  /** Longest wait we accept for one big prompt, in seconds. */
  patience: number;
}

export interface Hooks {
  /** Asks the server again for its setting. Needed because servers load the model on the first request. */
  lookUp(): Promise<ModelInfo>;
  onStep(text: string): void;
  /** Runs after the model is awake and before the first big prompt. */
  beforeBig(): Promise<void>;
  onSpeed(tokensPerSecond: number, plannedTokens: number): void;
}

export class CannotTest extends Error {
  constructor(message: string, public reply: Reply) { super(message); }
}

const SMALL = FEWEST_LINES;
const MEDIUM = SMALL * 4;
/** We test a little above a limit, not exactly on it. */
export const OVER = 1.12;
const UNDER = 0.9;
/** A whole test never sends more than this many times the largest prompt. The warning before a paid test says this number. */
export const MOST_IN_TOTAL = 10;
/** The same two steps when the sizes are only estimates, because the server gives no usable token count. */
const OVER_ROUGH = 1.5;
const UNDER_ROUGH = 0.7;

export type Measured = Pick<Report, "claims" | "setting" | "reads" | "overflow" | "testedUpTo" | "stoppedBecause" | "modelMisses" | "modelCanRepeat" | "countsUsable" | "probes"> & { model: ModelInfo; leans?: Report["leans"] };

/** English text costs 3 to 6 characters a token. Above this, tokens are missing from the count. */
const MOST_CHARS = 9;

/** Converts between filler lines and tokens, using the server's own counting on two small prompts. */
class Ruler {
  perLine = 11;
  baseChat = 330;
  baseStart = 170;
  usable = false;

  set(small: { p: Prompt; tokens?: number }, medium?: { p: Prompt; tokens?: number }) {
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
    // Without counts we keep the rough averages above, and say so in the report.
  }
  lines(tokens: number, shape: Shape) { return Math.max(SMALL, Math.round((tokens - this.base(shape)) / this.perLine)); }
  tokens(lines: number, shape: Shape) { return Math.round(this.base(shape) + lines * this.perLine); }
  private base(shape: Shape) { return shape === "chat" ? this.baseChat : this.baseStart; }
}

export async function measure(chat: Chat, first: ModelInfo, opts: Options, hooks: Hooks): Promise<Measured> {
  const ruler = new Ruler();
  const probes: Probe[] = [];
  let model = first;
  let modelCanRepeat = true;
  let speed = Infinity;
  let stoppedBecause: Report["stoppedBecause"] = "test size";

  // 1. Two small prompts: load the model, learn its token counting, see whether it can repeat codes at all.
  hooks.onStep("Waking up the model");
  let small = await ask(chat, buildPrompt("chat", SMALL));
  if (small.reply.finish === "length" && !(small.found.blue && small.found.yellow) && small.reply.ok) {
    chat.room = 1500; // a thinking model used up the room before it answered
    small = await ask(chat, buildPrompt("chat", SMALL));
  }
  if (!small.reply.ok && small.reply.error?.kind !== "context") {
    throw new CannotTest(small.reply.error?.message ?? small.reply.broke ?? "no answer", small.reply);
  }
  if (small.reply.ok && small.reply.streamed && small.reply.promptTokens === undefined) {
    // Some servers leave the count out of a stream but send it with a whole answer.
    chat.stream = false;
    const whole = await ask(chat, buildPrompt("chat", SMALL));
    if (whole.reply.ok && whole.reply.promptTokens !== undefined) small = whole;
    else chat.stream = true;
  }
  model = { ...first, ...clean(await hooks.lookUp()) };

  hooks.onStep("Learning how this model counts tokens");
  let medium = await ask(chat, buildPrompt("chat", MEDIUM));
  if (medium.reply.broke) medium = await ask(chat, buildPrompt("chat", MEDIUM));
  const [t1, t2] = [small.reply.promptTokens, medium.reply.promptTokens];
  // 4.6 characters a token is a rough average, good enough for a prompt that did not even fit.
  const roughMedium = t1 ? t1 + (medium.p.chars - small.p.chars) / 4.6 : undefined;
  const mediumWasCut = medium.reply.ok && !!t1 && !!t2 && t1 !== t2 && !(medium.found.blue && medium.found.white && medium.found.green)
    && (t2 < t1 || (medium.p.chars - small.p.chars) / (t2 - t1) > MOST_CHARS);
  const mediumCounts = medium.reply.ok && !mediumWasCut;
  ruler.set({ p: small.p, tokens: small.reply.promptTokens }, { p: medium.p, tokens: mediumCounts ? medium.reply.promptTokens : undefined });
  modelCanRepeat = (small.found.blue && small.found.yellow) || (mediumCounts && medium.found.blue && medium.found.yellow);

  let low: Probe | undefined;   // largest prompt the server kept
  let high: Probe | undefined;  // smallest prompt it did not keep
  let growing = true;
  /** The codes got lost, but the count is full and the server shows no setting. Only a bigger prompt can tell why. */
  const suspects: Probe[] = [];

  const record = (shape: Shape, a: Asked, sent: number): Probe => {
    const counted = ruler.usable || mediumWasCut ? a.reply.promptTokens : undefined;
    const seen = look({ shape, sent, counted, codes: a.found, reply: a.reply, room: chat.room });
    const limit = a.reply.error?.limit;
    const probe: Probe = {
      shape, sent, counted, codes: a.found, seen,
      ...settle(seen, { sent, counted, setting: model.setting ?? undefined, modelCanRepeat }),
      ...(a.reply.error || a.reply.broke ? { error: a.reply.error?.message ?? a.reply.broke } : {}),
      ...(limit ? { limit } : {}),
      ms: Math.round(a.reply.ms),
    };
    probes.push(probe);
    return probe;
  };

  if (mediumCounts) {
    low = record("chat", medium, ruler.usable ? medium.reply.promptTokens! : ruler.tokens(MEDIUM, "chat"));
    speed = low.sent / ((medium.reply.firstMs ?? medium.reply.ms) / 1000);
    if (low.result !== "kept" && low.result !== "forgot") {
      // Its token count fits the first prompt, so nothing was cut here. It is our reference.
      low.result = "kept";
      low.because = ["token count"];
    }
  } else {
    // The context is so small that even the second small prompt did not fit.
    high = record("chat", medium, Math.round(roughMedium ?? ruler.tokens(MEDIUM, "chat")));
    const kept = small.reply.promptTokens ?? ruler.tokens(SMALL, "chat");
    if (small.reply.ok) low = record("chat", small, kept);
  }

  await hooks.beforeBig();

  const predicted = (tokens: number) => tokens / speed;
  const tooSlow = (tokens: number) => !opts.full && tokens > 9000 && predicted(tokens) > opts.patience;

  const missing = (x: Probe) => ["part-missing", "start-missing", "no-answer"].includes(x.seen);

  /** Codes got lost and nothing said why. A bigger prompt has shown what this server does at its limit: compare. */
  const weigh = (p: Probe, big: Probe) => {
    const counted = p.counted !== undefined && p.counted >= p.sent * SHORT;
    if (big.result === "refused" && big.limit && p.sent <= big.limit * (ruler.usable ? 1.03 : 1.4)) {
      p.result = "forgot"; p.because = ["the server's error names a bigger limit"];
    } else if (big.result === "cut" && big.counted !== undefined && counted) {
      // This server's counts are honest. A full count means the model forgot, a slightly low one means a small cut.
      // The same count for two different prompts is the size of the cut.
      const small = p.counted! < p.sent * 0.985 || (p.counted! < p.sent * 0.995 && Math.abs(p.counted! - big.counted) <= big.counted * 0.01);
      p.result = small ? "cut" : p.seen === "no-room" ? "kept" : "forgot";
      p.because = small ? ["codes", "token count"] : ["token count", "the count was right for a bigger prompt"];
    } else if (p.seen === "no-room" && counted && ["refused", "stopped", "broke"].includes(big.result)) {
      p.result = "kept"; p.because = ["token count", "a bigger prompt did not fit"]; // it filled the context to the last place
    }
  };

  /** Sends one long chat of about `target` tokens. Returns false when we should stop growing. */
  const step = async (target: number): Promise<boolean> => {
    if (tooSlow(target)) { stoppedBecause = "time"; return false; }
    const lines = ruler.lines(target, "chat");
    const sent = ruler.tokens(lines, "chat");
    hooks.onStep(`Sending a chat of about ${sent.toLocaleString("en-US")} tokens`);
    let a = await ask(chat, buildPrompt("chat", lines));
    if (a.reply.broke?.startsWith("no answer for")) { stoppedBecause = "time"; return false; }
    if (a.reply.broke) a = await ask(chat, buildPrompt("chat", lines));
    if (a.reply.error && a.reply.error.kind !== "context") throw new CannotTest(a.reply.error.message, a.reply);
    let p = record("chat", a, sent);
    if (p.seen === "no-room" && p.result === "unclear" && !growing) {
      // We hit the edge almost exactly. One size up shows what the server does past it.
      const bigger = ruler.lines(Math.min(Math.max(sent * OVER, sent + chat.room * 1.1), opts.max), "chat");
      const next = record("chat", await ask(chat, buildPrompt("chat", bigger)), ruler.tokens(bigger, "chat"));
      weigh(p, next);
      if ((p.result as Probe["result"]) === "kept" && (!low || p.sent > low.sent)) low = p;
      p = next;
    }
    if (missing(p) && modelCanRepeat && !suspects.length && predicted(sent) < 30) {
      // One miss can be bad luck. Ask again with new codes and keep the better answer.
      const again = record("chat", await ask(chat, buildPrompt("chat", lines)), sent);
      if (again.result === "kept" || again.result === "cut") p = again;
    }
    if (p.seen === "count-low") {
      // Every code survived, yet fewer tokens were counted. If the middle was cut, a bigger prompt shows it.
      const bigger = ruler.lines(Math.min(sent * 2, opts.max), "chat");
      const again = record("chat", await ask(chat, buildPrompt("chat", bigger)), ruler.tokens(bigger, "chat"));
      if (again.result === "cut") { p.result = "cut"; p.seen = "cut-middle"; p.because = ["codes", "token count"]; }
    }
    if (p.result === "unclear" && (missing(p) || p.seen === "no-room")) {
      if (growing && !high && (model.setting === undefined || p.sent <= model.setting)) { suspects.push(p); return true; }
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
    const known = N !== undefined && N * over <= cap;
    const sizes = known
      ? [Math.min(N * under, N - chat.room - 60), N * over]
      : [2300, 4600, 9200, 18_400, 36_700, 73_400, 146_800, 293_600, 587_200].filter((s) => s < cap * 0.8);
    if (N !== undefined && !known) sizes.splice(0, sizes.length, ...[4600, N * under].filter((s) => s < cap * 0.95), cap);
    else if (!known) sizes.push(cap);
    hooks.onSpeed(speed, sizes.reduce((a, b) => a + b, 0) * (known ? 1.5 : 1));
    for (const size of sizes) {
      if (size <= (low?.sent ?? 0) * 1.05) continue;
      growing = await step(size);
      if (!growing) break;
    }
    // The server read more than its own setting. Keep growing until something gives.
    while (growing && known && low && low.sent * 2 <= cap) growing = await step(low.sent * 2);
    growing = false;
    const found = high as Probe | undefined; // step() may have set it
    for (const p of suspects) {
      if (found) weigh(p, found);
      if ((p.result === "forgot" || p.result === "kept") && (!low || p.sent > low.sent)) low = p;
    }
    // What is still open is the smallest prompt that went wrong, so the answer stays "unclear".
    const open = suspects.find((p) => p.result === "unclear");
    if (open && !(found?.result === "refused" && found.limit)) high = open;
    const cutToo = suspects.find((p) => p.result === "cut" && p.sent > (low?.sent ?? 0));
    if (cutToo && found && cutToo.sent < found.sent) high = cutToo;
  }

  // 2. Close in on the limit when neither an error message nor the setting names it.
  const named = () => high?.limit ?? (model.setting && high && model.setting >= floor() * (ruler.usable ? 0.97 : 0.7)
    && model.setting <= high.sent * (ruler.usable ? 1.02 : 1.5) && (ruler.usable || floor() >= model.setting * 0.45) ? model.setting : undefined);
  const spent = () => probes.reduce((n, p) => n + p.sent, 0);
  for (let i = 0; i < 4 && high && !named() && floor() > 0 && high.sent / floor() > 1.12; i++) {
    if (spent() > opts.max * (MOST_IN_TOTAL - 4)) break; // one step sends at most three prompts, and one more follows
    const before = `${low?.sent} ${high.sent}`;
    await step(Math.sqrt(floor() * high.sent));
    if (`${low?.sent} ${high.sent}` === before) break;
  }

  let overflow: Overflow = "not-reached";
  let tokens: number | null = null;
  if (high) {
    stoppedBecause = "limit found";
    tokens = named() ?? Math.round(Math.sqrt(Math.max(floor(), 1) * high.sent) / 50) * 50;
    // 3. The same overflow, shaped like the first request of a coding agent.
    const target = Math.min(Math.max(tokens * 1.5, high.sent * 1.1), opts.max);
    const lines = ruler.lines(target, "start");
    const sent = ruler.tokens(lines, "start");
    hooks.onStep(`Sending a system prompt of about ${sent.toLocaleString("en-US")} tokens`);
    if (high.result === "broke") {
      overflow = "crashes";
    } else {
      record("start", await ask(chat, buildPrompt("start", lines)), sent);
      overflow = high.result === "unclear" ? "unclear" : probes.some((p) => p.result === "cut") ? "cuts-silently" : high.result === "refused" ? "returns-error"
        : high.result === "stopped" ? "stops" : "unclear";
    }
  }

  const modelMisses = probes.some((p) => p.result === "forgot") || !modelCanRepeat;
  const leans = overflow !== "unclear" ? undefined
    : model.setting !== undefined && high && high.sent > model.setting && (low?.result === "kept") ? "server-cut" as const
    : !modelCanRepeat ? "model-forgot" as const : undefined;
  return {
    model, claims: model.claims ?? null, setting: model.setting ?? null, overflow, leans, probes, modelMisses, modelCanRepeat, stoppedBecause,
    countsUsable: ruler.usable,
    testedUpTo: Math.max(0, ...probes.filter((p) => p.shape === "chat").map((p) => p.sent)),
    reads: {
      tokens, atLeast: Math.round(floor()), lessThan: high?.sent ?? null,
      size: named() ? "named" : ruler.usable ? "measured" : "estimated",
      confidence: !high ? "limit not reached" : overflow === "unclear" ? "disagree"
        : high.result === "cut" && high.because.length < 2 ? "one signal" : "two signals",
    },
  };
}

interface Asked { p: Prompt; reply: Reply; found: Probe["codes"] }

async function ask(chat: Chat, p: Prompt): Promise<Asked> {
  const reply = await chat.send(p.messages);
  return { p, reply, found: findCodes(p.codes, `${reply.text}\n${reply.thinking}`) };
}

function clean(m: ModelInfo): ModelInfo {
  return Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) as ModelInfo;
}
