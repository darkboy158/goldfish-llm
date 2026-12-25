import { readsAll } from "./judge.ts";
import { paint, safe, wrap, type Look } from "./style.ts";
import type { Probe, Report } from "./types.ts";

const n = (v: number) => v.toLocaleString("en-US");
const about = (v: number) => n(v >= 1000 ? Math.round(v / 10) * 10 : v);

type Mood = "bad" | "fine" | "open";

export function headline(r: Report): { tone: Mood; big: string; small: string } {
  const limit = r.reads.tokens ?? 0;
  const size = `${r.reads.size === "named" ? "" : "about "}${n(limit)} tokens`;
  const top = readsAll(r.claims, r.reads);
  switch (r.verdict) {
    case "cuts": return { tone: "bad", big: `Goldfish. This server reads ${size}, then forgets.`, small: "Everything above that is cut away. No error, no warning." };
    case "refuses": return { tone: "bad", big: `This server reads ${size}, not more.`, small: "Longer prompts get an error. Nothing is lost in silence." };
    case "stops": return { tone: "bad", big: `This server reads ${size}, then stops answering.`, small: "Longer prompts come back empty." };
    case "crashes": return { tone: "bad", big: `This server breaks above ${size}.`, small: "The connection died twice at the same size." };
    case "forgets": return { tone: "bad", big: "The server read it all. The model did not remember it.", small: r.modelCanRepeat
      ? "Nothing was cut. The model could not repeat a number from the start of the prompt. That is a weak model, not a wrong setting."
      : "The server counted every token. But this model cannot repeat a number even from a tiny prompt, so the result rests on the server's count alone. Try a stronger model to be sure." };
    case "unclear":
      return {
        tone: "open", big: "Unclear. The signals do not agree.",
        small: r.leans === "server-cut" ? "A part of the prompt was lost right where the server's setting ends. But the server says it read all of it. Most likely the server cuts, and its token count is wrong."
          : r.leans === "model-forgot" ? "The model cannot repeat a number even from a tiny prompt, so it cannot help to answer this. Try a stronger model on the same server."
          : "A part of a long prompt did not come back, and nothing else confirms why. The server may cut it, or the model may be too weak. Try a stronger model on the same server.",
      };
    case "ok":
      if (r.reads.tokens !== null && top) {
        return { tone: "fine", big: `This server reads all the model can: ${size}.`, small: r.overflow === "cuts-silently" ? "Above that it cuts without a warning, so keep prompts shorter." : "Longer prompts get an error." };
      }
      return { tone: "fine", big: `Nothing lost. We sent ${about(r.testedUpTo)} tokens and all of them were read.`, small: "" };
  }
}

export function render(r: Report, look: Look): string {
  const out: string[] = [];
  const margin = "  ";
  const inner = look.width - 4;
  const c = (tone: "bold" | "bad" | "fine", s: string) => paint(look, tone, s);
  /** Words on a coloured band. The band sticks out one space on each side, so the words stay in their column. */
  const band = (mood: Mood, s: string) => (look.color ? paint(look, `${mood}Band`, ` ${s} `) : ` ${s} `);
  const FULL = look.ascii ? "#" : "█", LOST = look.ascii ? "." : "░", HALF = look.ascii ? "|" : "▌";
  const add = (s = "") => out.push(s ? margin + s : "");
  /** A row with a word that stands out, then an explanation. */
  const marked = (name: string, word: string, mood: Mood, words: string) => wrap(words, inner - 22 - word.length - 2)
    .forEach((l, i) => add(i === 0 ? `${name.padEnd(21)}${band(mood, word)} ${l}` : " ".repeat(22 + word.length + 2) + l));
  const para = (s: string) => wrap(s, inner).forEach((l) => add(l));

  add();
  add(`${c("bold", "goldfish")}  ${safe(r.model)} on ${safe(r.server.label)}`);
  add(r.address);
  add();

  const h = headline(r);
  const big = wrap(h.big, inner);
  big.forEach((l) => out.push(` ${band(h.tone, l.padEnd(Math.max(...big.map((x) => x.length))))}`.replace(/ +$/, "")));
  if (h.small) para(h.small);
  add();

  // Three numbers on one scale. The gap is the message.
  const limitShown = r.reads.tokens;
  const rows: { name: string; value: number | null; text: string; tone?: "bad" | "fine" }[] = [
    { name: "The model claims", value: r.claims, text: r.claims === null ? "not told by this server" : "" },
    { name: "The server is set to", value: r.setting, text: r.setting === null ? "not told by this server" : "" },
    { name: r.verdict === "unclear" ? "It seems to read" : limitShown !== null ? "It really reads" : "It really read", value: limitShown ?? r.testedUpTo, text: "", tone: limitShown !== null && r.verdict !== "ok" ? "bad" : "fine" },
  ];
  const biggest = Math.max(...rows.map((x) => x.value ?? 0), 1);
  const numbers = rows.map((x) => (x.value === null ? "?" : x === rows[2] && limitShown === null ? `${about(x.value)}+` : n(x.value)));
  const numWidth = Math.max(...numbers.map((s) => s.length));
  const barWidth = Math.max(10, inner - 22 - numWidth - 2);
  rows.forEach((x, i) => {
    const cells = x.value === null ? 0 : (x.value / biggest) * barWidth;
    let bar = x.value === null ? x.text : cells < 1 ? HALF : FULL.repeat(Math.round(cells));
    if (x.value !== null) bar = x.tone ? c(x.tone, bar) : bar;
    const share = i === 2 && r.claims && limitShown !== null && limitShown < r.claims * 0.5 ? ` ${percent(limitShown / r.claims)} of the claim` : "";
    const label = `${x.name.padEnd(21)} ${numbers[i]!.padStart(numWidth)}`;
    add(`${i === 2 ? c("bold", label) : label}  ${bar}${share && cells + share.length < barWidth ? share : ""}`);
  });
  if (limitShown === null && r.stoppedBecause !== "limit found") {
    add();
    para(r.stoppedBecause === "time"
      ? `We stopped at ${about(r.testedUpTo)} tokens because this server is slow and the next step would take long. Use --full to keep going.`
      : `We stopped at ${about(r.testedUpTo)} tokens. ${r.setting && r.setting > r.testedUpTo ? `Use --max ${Math.ceil(r.setting * 1.13 / 1000) * 1000} to test the server's setting too.` : "Use --max to test bigger prompts."}`);
  } else if (r.reads.lessThan !== null && r.reads.size !== "named" && r.verdict !== "unclear") {
    add(`Measured: more than ${about(r.reads.atLeast)}, less than ${about(r.reads.lessThan)}.`);
  }
  if (!r.countsUsable) para("This server gives no usable token count, so the sizes are estimates. They can be off by half.");
  add();

  // What was left of the two prompts that did not fit.
  const strips = (["chat", "start"] as const).map((shape) => {
    const list = r.probes.filter((p) => p.shape === shape && ["cut", "refused", "stopped", "broke", "unclear"].includes(p.result));
    return list.find((p) => p.result === "cut") ?? list.at(-1);
  }).filter((p): p is Probe => p !== undefined);
  if (strips.length) {
    add(c("bold", "What arrived when we sent more"));
    for (const p of strips) {
      const failed = { refused: ["ERROR", "The server refused it."], stopped: ["EMPTY", "The answer came back empty."], broke: ["BROKE", "The connection broke."] }[p.result as "refused"];
      if (failed) {
        marked(p.shape === "chat" ? "A long chat" : "A long system prompt", failed[0]!, "bad", `${about(p.sent)} tokens sent. ${failed[1]}`);
        continue;
      }
      const w = Math.min(44, inner - 22);
      const s = strip(p, w, r.modelMisses);
      const bar = s.parts.map(([kind, size]) => (kind === "kept" ? FULL.repeat(size) : c("bad", LOST.repeat(size)))).join("");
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
  if (r.fixes.length) { para("Then run goldfish again."); add(); }

  para(`${r.cost.requests} requests, ${n(r.cost.promptTokens)} prompt tokens, ${duration(r.cost.seconds)}. No setting was changed.`);
  add();
  return out.join("\n");
}

/** Which part of a prompt survived, as pieces of a bar plus the same thing in words. */
export function strip(p: Probe, width: number, weak: boolean): { parts: ["kept" | "lost", number][]; words: string } {
  const sent = `${about(p.sent)} tokens sent`;
  if (p.result === "unclear") return { parts: [["lost", Math.round(width / 4)], ["kept", width - Math.round(width / 4)]], words: `${sent}. ${p.seen === "part-missing" ? "A part" : p.seen === "no-answer" ? "Nothing" : "The start"} ${p.seen === "no-answer" ? "came" : "did not come"} back, but the server ${p.counted === undefined ? "gives no usable token count" : `says it read ${about(p.counted)}`}.` };
  const read = p.counted !== undefined && p.counted < p.sent ? p.counted : undefined;
  const lost = Math.max(1, Math.min(width - 2, Math.round((read !== undefined ? 1 - read / p.sent : 0.25) * width)));
  const count = read !== undefined ? `${about(p.sent)} tokens sent, ${about(read)} read.` : `${sent}.`;
  if (p.seen === "cut-middle" || p.seen === "part-missing") {
    const a = Math.round((width - lost) / 2);
    return { parts: [["kept", a], ["lost", lost], ["kept", width - a - lost]], words: `${count} LOST: the middle.` };
  }
  if (p.seen === "cut-unknown" || p.seen === "no-room") return { parts: [["kept", width - lost], ["lost", lost]], words: `${count} LOST: a part, we cannot tell which one.` };
  if (p.shape === "start") return { parts: [["lost", lost], ["kept", width - lost]], words: `${count} LOST: the start of the instructions.` };
  if (p.codes.red) return { parts: [["kept", 1], ["lost", lost], ["kept", width - lost - 1]], words: `${count} LOST: the oldest messages. Kept: the system prompt.` };
  return { parts: [["lost", lost], ["kept", width - lost]], words: `${count} LOST: the oldest messages${weak ? "" : " and the system prompt"}.` };
}

const percent = (x: number) => (x < 0.001 ? "under 0.1%" : x < 0.1 ? `${(x * 100).toFixed(1)}%` : `${Math.round(x * 100)}%`);
export const duration = (s: number) => (s < 1 ? "under a second" : s < 90 ? `${Math.round(s)} seconds` : `${Math.round(s / 60)} minutes`);
