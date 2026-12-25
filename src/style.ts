export interface Look { color: 0 | 16 | 256; ascii: boolean; width: number }

/**
 * No text colour is readable (4.5:1) on every dark AND every light terminal. So text keeps the colour of
 * the terminal, and important words sit on a band that brings its own background: white on orange, green
 * or grey, 4.5:1 or better everywhere. The bare colours are only for bars, where 3:1 is enough.
 * Nothing depends on colour: every coloured mark also has its own shape or word.
 */
const TONES = {
  bold: { 256: "1", 16: "1" },
  bad: { 256: "38;5;130", 16: "31" },
  fine: { 256: "38;5;29", 16: "32" },
  badBand: { 256: "1;38;5;231;48;5;130", 16: "1;97;41" },
  fineBand: { 256: "1;38;5;231;48;5;29", 16: "30;42" },
  openBand: { 256: "1;38;5;231;48;5;243", 16: "7" },
} as const;
export type Tone = keyof typeof TONES;

export function chooseLook(o: { tty: boolean; depth: number; columns?: number; env: NodeJS.ProcessEnv; noColor?: boolean; ascii?: boolean; platform: string }): Look {
  const { env } = o;
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false";
  let color: Look["color"] = 0;
  if (!o.noColor && !env.NO_COLOR && env.TERM !== "dumb") {
    if (forced) color = env.FORCE_COLOR === "1" ? 16 : 256;
    else if (o.tty) color = o.depth >= 8 ? 256 : o.depth >= 4 ? 16 : 0;
  }
  const lang = env.LC_ALL || env.LC_CTYPE || env.LANG || "";
  const oldTerminal = env.TERM === "linux" || env.TERM === "dumb" || (o.platform !== "win32" && lang !== "" && !/utf-?8/i.test(lang));
  return { color, ascii: o.ascii ?? oldTerminal, width: Math.max(48, Math.min(o.columns ?? 80, 84)) };
}

export function paint(look: Look, tone: Tone, text: string): string {
  if (look.color === 0 || text === "") return text;
  return `\x1b[${TONES[tone][look.color]}m${text}\x1b[0m`;
}

export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

/** Text from a server must not be able to move the cursor or change the screen. */
export const safe = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
