// Makes the pictures in the README from a real run: npm run picture
// Starts the simulated Ollama, runs the built command against it, and photographs the output with Chrome.
// Needs Chrome or Edge. CHROME=/path/to/chrome chooses another one.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PORT = "11434"; // the usual Ollama address, so stop a real Ollama first
const chrome = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium",
].find((p) => p && existsSync(p));
if (!chrome) { console.error("No Chrome found. Set CHROME to its path."); process.exit(1); }

const sim = spawn(process.execPath, ["scripts/sim.mjs", "ollama", "--port", PORT], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise((ok, no) => { sim.stdout.once("data", ok); sim.once("exit", () => no(new Error("The simulator did not start. Is the port in use?"))); });

const args = [`http://localhost:${PORT}`, "--model", "qwen3"];
const run = spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8", env: { ...process.env, FORCE_COLOR: "2", NO_COLOR: "" } });
sim.kill();
if (run.status !== 1) { console.error(`Unexpected exit code ${run.status}\n${run.stdout}${run.stderr}`); process.exit(1); }

const COLOR = { 130: "#af5f00", 29: "#00875f", 243: "#767676", 231: "#ffffff" }; // the terminal's own values for these numbers
// Terminals draw block characters themselves, edge to edge. A browser takes them from the font and leaves
// gaps, so here they become plain cells too: full, half, and the light dotted shade.
const cells = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/█+/g, (m) => `<i class="full">${" ".repeat(m.length)}</i>`)
  .replace(/░+/g, (m) => `<i class="shade">${" ".repeat(m.length)}</i>`)
  .replace(/▌/g, `<i class="half"> </i>`);
function toHtml(ansi) {
  let css = "";
  return ansi.split(/(\x1b\[[\d;]*m)/).map((part) => {
    const code = /^\x1b\[([\d;]*)m$/.exec(part)?.[1];
    if (code === undefined) return css ? `<span style="${css}">${cells(part)}</span>` : cells(part);
    css = code === "0" ? "" : [
      /^1(;|$)/.test(code) ? "font-weight:700" : "",
      code.replace(/.*38;5;(\d+).*/, (_, n) => `color:${COLOR[n]}`).replace(/^[\d;]+$/, ""),
      /48;5;(\d+)/.test(code) ? `background:${COLOR[/48;5;(\d+)/.exec(code)[1]]}` : "",
    ].filter(Boolean).join(";");
    return "";
  }).join("");
}

const text = run.stdout.replace(/\n+$/, "");
const LINE = 21, PAD = 26;
const lines = text.split("\n").length + 1;
const width = 84 * 9 + PAD * 2, height = lines * LINE + PAD * 2 - 6;
mkdirSync(".tmp", { recursive: true });
mkdirSync("docs", { recursive: true });
for (const [name, back, front] of [["dark", "#0c0c0c", "#d8d8d8"], ["light", "#ffffff", "#1c1c1c"]]) {
  writeFileSync(`.tmp/${name}.html`, `<!doctype html><meta charset="utf-8"><style>
    html,body{margin:0;background:${back};color:${front};overflow:hidden}
    pre{margin:0;padding:${PAD - 4}px ${PAD - 8}px;font:15px/${LINE}px "Cascadia Mono",Consolas,Menlo,"DejaVu Sans Mono",monospace;font-variant-ligatures:none;letter-spacing:calc(9px - 1ch)}
    span,i{display:inline-block;height:${LINE}px;font-style:normal;vertical-align:top}
    .full{background:linear-gradient(currentColor,currentColor) 0 2px/100% ${LINE - 4}px no-repeat}
    .half{background:linear-gradient(currentColor,currentColor) 0 2px/50% ${LINE - 4}px no-repeat}
    .shade{background:conic-gradient(currentColor 25%,transparent 0) 0 0/3px 3px;height:${LINE - 4}px;margin-top:2px}
  </style><pre>  <b>goldfish-llm ${args.join(" ")}</b>\n${toHtml(text)}</pre>`);
  const out = resolve(`docs/output-${name}.png`);
  const shot = spawnSync(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--hide-scrollbars", "--disable-lcd-text", "--force-device-scale-factor=2",
    `--user-data-dir=${resolve(".tmp/chrome")}`, `--window-size=${width},${height}`, `--screenshot=${out}`, pathToFileURL(resolve(`.tmp/${name}.html`)).href,
  ], { encoding: "utf8", timeout: 60_000 });
  if (!existsSync(out)) { console.error(shot.stderr); process.exit(1); }
  console.log(`docs/output-${name}.png  ${width}x${height}`);
}
