/**
 * The separate set. Random servers that were not looked at while goldfish was being tuned.
 *   npm run holdout                 seed 20261225, 300 servers
 *   npm run holdout -- 5 100        seed 5, 100 servers
 *   npm run holdout -- 5 100 17     only server 17 of that set, with every probe
 *
 * Every case has a truth that follows from how the simulated server is built. Answers count as
 *   right     the verdict and the size are correct
 *   careful   "unclear" although the truth could have been found
 *   wrong     goldfish said something that is not true
 */
import type { Report, Verdict } from "../src/types.ts";
import { against } from "./run.ts";
import { seeded, TOKENIZERS, type Persona } from "./sims/model.ts";
import type { OverflowRule } from "./sims/overflow.ts";
import { rules, type Counting, type Face, type SimSpec, type ToolHabit } from "./sims/server.ts";

/** Behaviours that exist only here, so nothing in goldfish was written with them in mind. */
const dropToHalf: OverflowRule = (messages, render, ctx) => {
  if (render(messages).length <= ctx) return { kept: render(messages) };
  let rest = messages.slice(1);
  while (rest.length > 1 && render([messages[0]!, ...rest]).length > ctx / 2) rest = rest.slice(1);
  return { kept: render([messages[0]!, ...rest]).slice(-ctx) };
};
const summarise: OverflowRule = (messages, render, ctx) => {
  if (render(messages).length <= ctx) return { kept: render(messages) };
  let rest = messages.slice(1);
  const note = { role: "system", content: "Summary of the earlier conversation: the user shared several notes about people and places." };
  while (rest.length > 1 && render([note, ...rest]).length > ctx) rest = rest.slice(1);
  return { kept: render([note, ...rest]).slice(-ctx) };
};

const cuts: [string, OverflowRule][] = [
  ["ollamaTemplate", rules.ollamaTemplate], ["ollamaNoShift", rules.ollamaNoShift], ["ollamaNative", rules.ollamaNative],
  ["lmstudioMiddle", rules.lmstudioMiddle], ["keepNewest", rules.keepNewest], ["keepOldest", rules.keepOldest],
  ["cutMiddle", rules.cutMiddle], ["dropToHalf", dropToHalf], ["summarise", summarise],
];
const refuses: [string, OverflowRule][] = [["llamacpp", rules.llamacpp], ["vllm", rules.vllm], ["lmstudioError", rules.lmstudioError]];
const others: [string, OverflowRule][] = [["stops", rules.stops], ["crashes", rules.crashes]];

const seed = Number(process.argv[2] ?? 20261225);
const total = Number(process.argv[3] ?? 300);
const random = seeded(seed);
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
const weighted = <T>(list: [T, number][]): T => {
  let x = random() * list.reduce((a, [, w]) => a + w, 0);
  for (const [v, w] of list) { x -= w; if (x < 0) return v; }
  return list[0]![0];
};

interface Case { name: string; spec: SimSpec; want: Verdict[]; size?: number; tool: ToolHabit }

function make(): Case {
  const family = weighted<"cuts" | "refuses" | "others" | "none">([["cuts", 5], ["refuses", 3], ["others", 1], ["none", 2]]);
  const [ruleName, rule] = family === "cuts" ? pick(cuts) : family === "refuses" ? pick(refuses) : family === "others" ? pick(others) : ["noLimit", rules.noLimit] as const;
  const ctx = Math.round(1800 * Math.pow(30_000 / 1800, random()));
  const persona = weighted<Persona>([["good", 6], ["thinks", 2], ["chatty", 2], ["thinks-long", 1], ["moody", 1], ["short", 1.5], ["blank", 1]]);
  const counting = weighted<Counting>([["honest", 8], ["sent", 1.5], ["missing", 1], ["zero", 0.5], ["constant", 0.5], ["not-in-stream", 1]]);
  const face = pick<Face>(["ollama", "llamacpp", "vllm", "lmstudio", "plain"]);
  const claims = weighted<number>([[131_072, 4], [40_960, 1], [ctx, 1]]);
  const told = weighted<"yes" | "no" | "wrong">([["yes", 6], ["no", 3], ["wrong", 1]]);
  const says = family === "none" ? null : told === "yes" ? ctx : told === "no" ? null : Math.round(ctx * pick([2, 4]));
  const tool = weighted<ToolHabit>([["good", 6], ["text", 1], ["bad-json", 1], ["talks", 1], ["refuses", 1], ["stream-broken", 1], ["wrong-path", 0.5], ["object-args", 0.5]]);
  const spec: SimSpec = {
    face, ctx, rule, claims, says, persona, counting, tools: tool,
    tokenizer: weighted([[TOKENIZERS.digits, 1], [TOKENIZERS.long, 1], [TOKENIZERS.pieces, 1], [{ word: 3 + Math.floor(random() * 10), digits: pick([1, 3] as const) }, 2]]),
    overhead: 3 + Math.floor(random() * 10), seed: Math.floor(random() * 1e9),
    transport: weighted([["both", 6], ["stream-only", 1], ["whole-only", 1], ["always-stream", 1], ["no-usage-option", 1]]),
  };
  // Which signals can work at all?
  const usable = counting === "honest" || (counting === "not-in-stream" && spec.transport !== "stream-only" && spec.transport !== "always-stream");
  const sees = !["blank", "short", "moody"].includes(persona);
  const atTop = face !== "vllm" && face !== "plain" && ctx >= claims * 0.97;
  let want: Verdict[];
  if (family === "none") want = sees ? ["ok"] : ["forgets", "ok"];
  else if (atTop && ruleName !== "crashes") want = sees ? ["ok"] : ["ok", "forgets"];
  else if (family === "refuses") want = ["refuses"];
  else if (family === "others") want = [ruleName === "stops" ? "stops" : "crashes"];
  else want = ["cuts"];
  // With no usable count and nothing else to lean on, "unclear" is the correct answer, not a careful one.
  if (!usable && (counting === "sent" || !sees || says !== ctx || face === "plain") && family !== "refuses") want.push("unclear");
  return { name: `${face}/${ruleName} ctx=${ctx} says=${says} claims=${claims} ${persona} counts=${counting} ${spec.transport} tool=${tool}`, spec, want, size: family === "none" ? undefined : ctx, tool };
}

function grade(c: Case, r: Report): { mark: "right" | "careful" | "wrong"; why: string } {
  if (!r.verdict) return { mark: "wrong", why: `no report: ${(r as unknown as { error: string }).error}` };
  if (!c.want.includes(r.verdict)) return { mark: r.verdict === "unclear" ? "careful" : "wrong", why: `said ${r.verdict}, truth ${c.want.join(" or ")}` };
  if (c.size && r.verdict !== "unclear" && r.reads.tokens !== null) {
    const off = Math.abs(r.reads.tokens - c.size) / c.size;
    // Without token counts goldfish knows the size only roughly, and says "about".
    if (off > (r.countsUsable ? 0.12 : 0.35)) return { mark: "wrong", why: `size ${r.reads.tokens}, truth ${c.size}` };
  }
  const state = r.toolCall?.state;
  const tool = { good: "works", text: "printed-as-text", "bad-json": "broken-arguments", talks: "not-called", refuses: "refused", "stream-broken": "only-without-streaming", "wrong-path": "broken-arguments", "object-args": "broken-arguments" }[c.tool];
  // On a server that cannot do both ways, only one of the two answers can be seen.
  const same = state === tool || (c.tool === "stream-broken" && (state === "works" || state === "printed-as-text") && (c.spec.transport !== "both" || c.spec.counting === "not-in-stream"));
  return same ? { mark: "right", why: "" } : { mark: "wrong", why: `tool said ${state}, truth ${tool}` };
}

const count = { right: 0, careful: 0, wrong: 0 };
let index = 0;
let most = 0, biggest = 0;
const cases = Array.from({ length: total }, make);
if (process.argv[4]) {
  for (const i of process.argv[4].split(",").map(Number)) {
    const r = await against(cases[i]!.spec);
    console.log(`\n#${i} ${cases[i]!.name}\n  ${r.verdict} leans=${r.leans} reads=${JSON.stringify(r.reads)} counts usable=${r.countsUsable}`);
    for (const x of r.probes ?? []) console.log(`  ${x.shape} sent=${x.sent} counted=${x.counted} ${x.seen} -> ${x.result} (${x.because.join(", ")}) lost: ${Object.entries(x.codes).filter(([, v]) => !v).map(([k]) => k).join(" ")}`);
  }
  process.exit();
}
await Promise.all(Array.from({ length: 6 }, async () => {
  while (index < cases.length) {
    const i = index++;
    const c = cases[i]!;
    const r = await against(c.spec);
    const g = grade(c, r);
    most = Math.max(most, (r.probes ?? []).reduce((n, p) => n + p.sent, 0));
    biggest = Math.max(biggest, ...(r.probes ?? []).map((p) => p.sent));
    count[g.mark]++;
    if (g.mark !== "right") console.log(`${g.mark.toUpperCase().padEnd(8)} #${i} ${c.name}\n         ${g.why}`);
  }
}));
console.log(`\nseed ${seed}, ${total} simulated servers: ${count.right} right, ${count.careful} careful, ${count.wrong} wrong`);
console.log(`largest prompt ${biggest} tokens, largest whole test ${most} tokens`);
