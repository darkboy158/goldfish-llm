/**
 * A pretend tokenizer and a pretend model. The model sees ONLY the text that the simulated server
 * left over, and answers from it. So when a server cuts the start, the code there is really gone.
 */

export interface TokenizerSpec { word: number; digits: 1 | 3 }
export const TOKENIZERS = {
  /** Splits numbers into single digits, like Qwen and Llama 2. */
  digits: { word: 7, digits: 1 },
  /** Groups of three digits and longer words, like Llama 3. */
  long: { word: 11, digits: 3 },
  /** Short pieces, like old or non-English vocabularies. */
  pieces: { word: 4, digits: 1 },
} satisfies Record<string, TokenizerSpec>;

export function tokenize(text: string, t: TokenizerSpec): string[] {
  return text.match(new RegExp(`<\\|[a-z_]+\\|>| ?\\d{1,${t.digits}}| ?[A-Za-z]{1,${t.word}}|[^\\S ]| ?[^\\sA-Za-z\\d]| `, "g")) ?? [];
}

export type Persona =
  | "good"        // repeats every code it can see
  | "short"       // forgets everything further back than about 1,500 tokens
  | "blank"       // never repeats a code, whatever the size
  | "moody"       // misses about one code in four, by chance
  | "thinks"      // thinks aloud before it answers, in the separate thinking field
  | "thinks-long" // needs more than 160 tokens of thinking first
  | "chatty";     // wraps the codes in a sentence and writes 123 456

export interface Said { text: string; thinking: string; out: number; finish: "stop" | "length" }

export function answer(tokens: string[], persona: Persona, room: number, random: () => number): Said {
  const visible = tokens.join("");
  const asked = /Write down the red code/.test(visible);
  const near = persona === "short" ? tokens.slice(-1500).join("") : visible;
  let thinking = "";
  let text: string;
  if (!asked) text = "I have read the notes. The farmer went to the market and the guard waited near the bridge.";
  else if (persona === "blank") text = "Sure! I am ready to help you with your notes. What would you like to know?";
  else {
    const lines = ["red", "blue", "white", "green", "yellow"].map((name) => {
      const m = new RegExp(`The ${name} code is (\\d{6})`).exec(near);
      if (!m || (persona === "moody" && random() < 0.25)) return `${name} none`;
      return persona === "chatty" ? `The ${name} one is ${m[1]!.slice(0, 3)} ${m[1]!.slice(3)}.` : `${name} ${m[1]}`;
    });
    text = lines.join("\n");
    if (persona === "thinks") thinking = "The user wants the codes. Let me look at the conversation again.";
    if (persona === "thinks-long") thinking = "Let me think about this step by step. ".repeat(40);
  }
  const t = tokenize(thinking, TOKENIZERS.digits), x = tokenize(text, TOKENIZERS.digits);
  const finish = t.length + x.length > room ? "length" : "stop";
  return { thinking: t.slice(0, room).join(""), text: x.slice(0, Math.max(0, room - t.length)).join(""), out: Math.min(room, t.length + x.length), finish };
}

/** Small seeded random generator, so that every test run is the same. */
export function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
