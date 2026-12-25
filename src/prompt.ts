import { randomInt } from "node:crypto";
import type { Message } from "./chat.ts";
import type { CodeName, Codes, Shape } from "./types.ts";

/**
 * The long prompt and its five codes.
 *
 * Where a code sits decides what the test can prove. Ollama, for example, drops the OLDEST chat
 * messages first but always keeps system messages and the last message. A code in the system
 * message would survive that, and the test would wrongly say "nothing lost". So:
 *
 *   red     start of the system message
 *   blue    start of the first user message (chat) / one quarter into the system message (start)
 *   white   start of the second user message       / half way into the system message
 *   green   middle of the history                  / three quarters into the system message
 *   yellow  last message, right before the question. If this one is missing, the model did not answer
 *           properly, and the other four prove nothing.
 *
 * White is there because of LM Studio: its "truncate middle" keeps the first user message and starts to
 * cut right behind it. A code in the exact middle survives when only a little is cut.
 */

const TURNS = 8;
/** Smallest number of filler lines that still fills every turn. */
export const FEWEST_LINES = TURNS * 2;

const who = ["The farmer", "The teacher", "A driver", "The baker", "Her brother", "The nurse", "A painter", "The guard"];
const did = ["walked to", "looked at", "talked about", "went past", "thought about", "asked about", "came back to", "waited near"];
const what = ["the old bridge", "the green house", "the small garden", "the long road", "the quiet river", "the open market", "the stone wall", "the blue door"];
const when = ["in the morning", "after lunch", "before the rain", "late at night", "on the first day", "during the winter", "at the same time", "without a word"];

/**
 * Plain English with short, common words. Every block of eight lines uses each phrase exactly once, in a
 * new order. So each block costs the same number of tokens in any tokenizer, and the size of a long prompt
 * can be worked out from two short ones.
 */
function filler(lines: number, seed: number): string[] {
  let s = seed >>> 0;
  const shuffled = (list: string[]) => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      const j = (s >>> 16) % (i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  const all: string[] = [];
  while (all.length < lines) {
    const [a, b, c, d] = [who, did, what, when].map(shuffled) as [string[], string[], string[], string[]];
    for (let i = 0; i < a.length; i++) all.push(`${a[i]} ${b[i]} ${c[i]} ${d[i]}.`);
  }
  return all.slice(0, lines);
}

function newCodes(): Codes {
  const used = new Set<string>();
  while (used.size < 5) used.add(String(randomInt(100_000, 1_000_000)));
  const [red, blue, white, green, yellow] = [...used] as [string, string, string, string, string];
  return { red, blue, white, green, yellow };
}

const say = (name: CodeName, codes: Codes) => `The ${name} code is ${codes[name]}. Remember it.`;

const QUESTION = "Now answer from this conversation only. Write down the red code, the blue code, the white code, the green code and the yellow code, "
  + "one per line, like this: red 000000. If you cannot see a code, write: none.";

export interface Prompt { messages: Message[]; codes: Codes; chars: number }

export function buildPrompt(shape: Shape, lines: number, seed = randomInt(2 ** 31)): Prompt {
  const codes = newCodes();
  const all = filler(Math.max(lines, FEWEST_LINES), seed);
  const messages: Message[] = [];
  if (shape === "chat") {
    messages.push({ role: "system", content: `You are a careful assistant. ${say("red", codes)}` });
    for (let t = 0; t < TURNS; t++) {
      const part = all.slice(Math.floor((t * all.length) / TURNS), Math.floor(((t + 1) * all.length) / TURNS)).join("\n");
      const code = t === 0 ? `${say("blue", codes)}\n` : t === 1 ? `${say("white", codes)}\n` : t === TURNS / 2 ? `${say("green", codes)}\n` : "";
      messages.push({ role: "user", content: `${code}Notes, part ${t + 1}:\n${part}` });
      messages.push({ role: "assistant", content: "I have read this part." });
    }
  } else {
    const q = Math.floor(all.length / 4);
    messages.push({
      role: "system",
      content: [
        `You are a careful assistant. ${say("red", codes)}`, "Background notes:",
        ...all.slice(0, q), say("blue", codes),
        ...all.slice(q, q * 2), say("white", codes),
        ...all.slice(q * 2, q * 3), say("green", codes),
        ...all.slice(q * 3),
      ].join("\n"),
    });
  }
  messages.push({ role: "user", content: `${say("yellow", codes)}\n${QUESTION}` });
  return { messages, codes, chars: messages.reduce((n, m) => n + m.content.length, 0) };
}

/** A code counts as found when its digits appear anywhere in the answer or the thinking. */
export function findCodes(codes: Codes, answer: string): Record<CodeName, boolean> {
  const flat = answer.replace(/(\d)[ ,._-](?=\d)/g, "$1");
  const has = (n: CodeName) => answer.includes(codes[n]) || flat.includes(codes[n]);
  return { red: has("red"), blue: has("blue"), white: has("white"), green: has("green"), yellow: has("yellow") };
}
