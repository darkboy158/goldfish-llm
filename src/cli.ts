import { parseArgs } from "node:util";
import { parseAddress, UserError, type Address } from "./address.ts";
import { Chat } from "./chat.ts";
import { findServer, knock, lookUp } from "./detect.ts";
import { contextFix, toolFix } from "./fixes.ts";
import { CannotTest, measure, MOST_IN_TOTAL, OVER, type Measured } from "./measure.ts";
import { readsAll } from "./judge.ts";
import { duration, render } from "./report.ts";
import { chooseLook, safe, type Look } from "./style.ts";
import { checkTools } from "./tools.ts";
import type { Report, ToolResult, Verdict } from "./types.ts";

/** Filled in from package.json by the build. */
declare const __VERSION__: string;
const version = __VERSION__;

const HELP = `
  goldfish-llm ${version}
  How much of your prompt does your model server really read?

  goldfish-llm <address> --model <name>

  Examples
    goldfish-llm http://localhost:11434 --model qwen3      Ollama
    goldfish-llm http://localhost:1234                     LM Studio, lists the models
    goldfish-llm http://localhost:8080 --json              llama.cpp, for scripts

  Options
    -m, --model <name>    Model to test. Not needed when the server has only one.
        --max <tokens>    Largest prompt to send. Normal: 36,700, enough to test a
                          32k setting. For an address on the internet: 16,000.
        --full            Test up to the server's own setting, with no time limit.
                          A slow computer may need many minutes.
        --no-tools        Skip the tool call test.
        --key-env <NAME>  Name of the environment variable that holds the API key.
                          Without it, GOLDFISH_API_KEY is used if it is set.
        --yes             Do not ask before testing an address on the internet.
        --wait <seconds>  Longest silence to accept from the server. Normal: 300.
        --json            Print the result as JSON.
        --ascii           Plain characters only.
        --no-color        No colours. NO_COLOR works too.
    -h, --help            This text.
        --version         Version number.

  Exit codes
    0  nothing wrong found        2  unclear
    1  a problem was found        3  the test could not run

  goldfish sends requests only to the address you give. It changes no settings.
`;

export interface Io {
  out(s: string): void;
  err(s: string): void;
  env: NodeJS.ProcessEnv;
  platform: string;
  outTty: boolean;
  errTty: boolean;
  inTty: boolean;
  depth: number;
  columns?: number;
  confirm(question: string): Promise<boolean>;
}

export async function main(argv: string[], io: Io): Promise<number> {
  let json = argv.includes("--json");
  let look: Look = { color: 0, ascii: true, width: 80 };
  const status = new Status(io, json);
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv, allowPositionals: true,
        options: {
          model: { type: "string", short: "m" }, max: { type: "string" }, wait: { type: "string" }, "key-env": { type: "string" },
          full: { type: "boolean" }, "no-tools": { type: "boolean" }, yes: { type: "boolean", short: "y" }, json: { type: "boolean" },
          ascii: { type: "boolean" }, "no-color": { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" },
        },
      });
    } catch (e) {
      throw new UserError(`${(e as Error).message.split(". ")[0]}. See goldfish-llm --help`);
    }
    const o = parsed.values;
    json = o.json ?? false;
    look = chooseLook({ tty: io.outTty, depth: io.depth, columns: io.columns, env: io.env, noColor: o["no-color"], ascii: o.ascii, platform: io.platform });
    if (o.version) { io.out(`${version}\n`); return 0; }
    if (o.help || parsed.positionals.length === 0) { io.out(HELP); return o.help ? 0 : 3; }
    if (parsed.positionals.length > 1) throw new UserError(`One address at a time, please. I got ${parsed.positionals.length}.`);

    const at = parseAddress(parsed.positionals[0]!);
    const key = readKey(o["key-env"], io.env);
    const wait = whole(o.wait, "--wait", 1, 86_400) ?? 300;
    const maxGiven = whole(o.max, "--max", 2000, 10_000_000);

    status.show("Looking for the server");
    const door = await knock(at, key);
    if (!door.up) throw new UserError(cannotReach(at, door.why));
    const server = await findServer(at, key);
    if (door.needsKey) throw new UserError(needKey(key !== undefined));
    const model = chooseModel(o.model, server.models, server.loaded, at);
    const before = await lookUp(at, server, model, key);

    const away = !at.near || before.runsElsewhere !== undefined;
    let max = maxGiven ?? (away ? 16_000 : 36_700);
    // With --full the server's own setting decides how far we go.
    if (o.full && !maxGiven && before.setting) max = Math.max(max, Math.ceil(before.setting * OVER));
    if (away && !o.yes) {
      status.clear();
      const where = before.runsElsewhere ? `This model does not run on your server. It runs at ${safe(String(before.runsElsewhere))}.` : `${at.host} is not on your own network.`;
      io.err(`\n  ${where}\n  The test sends up to about ${(max * MOST_IN_TOTAL).toLocaleString("en-US")} tokens. If you pay per token, this costs money.\n`);
      if (!io.inTty) { io.err("  Nothing was sent to the model. Add --yes to run the test, or --max to make it smaller.\n\n"); return 3; }
      if (!(await io.confirm("  Run the test? [y/N] "))) { io.err("  Stopped. Nothing was sent to the model.\n\n"); return 3; }
    }

    const started = performance.now();
    const chat = new Chat(at.api, model, server.kind, wait * 1000, key);
    let toolCall: ToolResult | null = null;
    let m: Measured;
    try {
      m = await measure(chat, before, { max, full: o.full ?? false, patience: 45 }, {
        lookUp: () => lookUp(at, server, model, key),
        onStep: (s) => status.show(s),
        beforeBig: async () => {
          // Do this first: a server that dies on a long prompt could not answer it later.
          if (!o["no-tools"]) { status.show("Trying a tool call"); toolCall = await checkTools(chat); }
        },
        onSpeed: (speed, planned) => {
          const seconds = planned / speed;
          if (seconds > 60 && !json) { status.clear(); io.err(`\n  This server reads about ${Math.round(speed)} tokens a second. The test can take ${duration(seconds)}. Ctrl+C stops it.\n`); }
        },
      });
    } catch (e) {
      if (e instanceof CannotTest) throw new UserError(explainFailure(e, model, server.models, key !== undefined));
      throw e;
    }

    const report = finish(m, { at, server, model, toolCall, platform: io.platform, chat, seconds: (performance.now() - started) / 1000 });
    status.clear();
    io.out(json ? `${JSON.stringify(report, null, 2)}\n` : render(report, look));
    return report.exitCode;
  } catch (e) {
    status.clear();
    if (!(e instanceof UserError)) throw e;
    if (json) io.out(`${JSON.stringify({ tool: "goldfish-llm", version, error: e.message, exitCode: 3 }, null, 2)}\n`);
    else io.err(`\n${e.message.split("\n").map((l) => `  ${l}`).join("\n")}\n\n`);
    return 3;
  }
}

function finish(m: Measured, x: { at: Address; server: Report["server"]; model: string; toolCall: ToolResult | null; platform: string; chat: Chat; seconds: number }): Report {
  const limit = m.reads.tokens;
  const limited = limit !== null && !readsAll(m.claims, m.reads);
  let verdict: Verdict = m.modelMisses ? "forgets" : "ok";
  if (m.overflow === "unclear") verdict = "unclear";
  else if (limited) verdict = ({ "cuts-silently": "cuts", "returns-error": "refuses", stops: "stops", crashes: "crashes" } as const)[m.overflow as "cuts-silently"] ?? "ok";
  else if (m.overflow === "crashes") verdict = "crashes";
  const t = x.toolCall?.state;
  const toolBad = t !== undefined && t !== "works" && t !== "not-called";
  const fixes = [
    limited && limit !== null && verdict !== "unclear" || m.leans === "server-cut" ? contextFix(x.server.kind, x.model, m.model, limit ?? 0, x.at, x.platform) : undefined,
    x.toolCall ? toolFix(x.server.kind, x.model, x.toolCall) : undefined,
  ].filter((f) => f !== undefined);
  const exitCode = !["ok", "unclear"].includes(verdict) || toolBad ? 1 : verdict === "unclear" || t === "not-called" ? 2 : 0;
  return {
    tool: "goldfish-llm", version, address: x.at.root, server: { kind: x.server.kind, label: x.server.label }, model: x.model,
    verdict, ...(m.leans ? { leans: m.leans } : {}), claims: m.claims, setting: m.setting, reads: m.reads, overflow: m.overflow,
    testedUpTo: m.testedUpTo, stoppedBecause: m.stoppedBecause, modelMisses: m.modelMisses, modelCanRepeat: m.modelCanRepeat, countsUsable: m.countsUsable,
    probes: m.probes, toolCall: x.toolCall, fixes,
    cost: { requests: x.chat.requests, promptTokens: x.chat.promptTokens, seconds: Math.round(x.seconds * 10) / 10 }, exitCode,
  };
}

function readKey(name: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (name === undefined) return env.GOLDFISH_API_KEY || undefined;
  if (!env[name]) throw new UserError(/^[A-Z_][A-Z0-9_]*$/i.test(name) ? `The environment variable ${name} is empty.` : "--key-env wants the NAME of an environment variable, not the key itself.");
  return env[name];
}

function whole(v: string | undefined, name: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined;
  const k = /^([\d.,_]+)\s*k$/i.exec(v);
  const value = k ? Number(k[1]!.replace(/[,_]/g, "")) * 1000 : Number(v.replace(/[,_]/g, ""));
  if (!Number.isInteger(value) || value < min || value > max) throw new UserError(`${name} needs a whole number from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}.`);
  return value;
}

function chooseModel(asked: string | undefined, models: string[], loaded: string[], at: Address): string {
  if (asked) return asked;
  if (models.length === 1) return models[0]!;
  if (models.length === 0) throw new UserError("The server lists no chat models. Load one first, or name it with --model.");
  const list = models.slice(0, 20).map((m) => `    ${safe(m)}${loaded.includes(m) ? "   (loaded)" : ""}`);
  if (models.length > 20) list.push(`    and ${models.length - 20} more`);
  const pick = loaded.find((m) => models.includes(m)) ?? models[0]!;
  throw new UserError(`Which model? This server has ${models.length}:\n\n${list.join("\n")}\n\nFor example: goldfish-llm ${at.root} --model ${safe(pick)}`);
}

const cannotReach = (at: Address, why?: string) => `Nothing answers at ${at.root} (${safe(why ?? "no answer")}).\nIs the server running? Usual addresses: Ollama http://localhost:11434, LM Studio http://localhost:1234,\nllama.cpp http://localhost:8080, vLLM http://localhost:8000.`;
const needKey = (had: boolean) => (had ? "The server did not accept this API key." : "This server wants an API key.\nPut it in the environment variable GOLDFISH_API_KEY, or name your own variable with --key-env NAME.");

function explainFailure(e: CannotTest, model: string, models: string[], hadKey: boolean): string {
  const kind = e.reply.error?.kind;
  const said = safe(e.message);
  if (kind === "auth") return needKey(hadKey);
  if (kind === "money") return `The server refused for a reason that is not about size: ${said}`;
  if (kind === "model") return `The server does not know the model "${safe(model)}".${models.length ? `\nIt has: ${models.slice(0, 12).map(safe).join(", ")}` : ""}\nIt said: ${said}`;
  if (kind === "redirect") return said;
  return `The test could not run. The server said: ${said}`;
}

/** One line on stderr that says what is happening. Only for people, never for pipes. */
class Status {
  private timer?: NodeJS.Timeout;
  private since = 0;
  constructor(private io: Io, private json: boolean) {}
  show(textNow: string) {
    if (!this.io.errTty || this.json) return;
    this.clear();
    this.since = Date.now();
    const draw = () => {
      const s = Math.round((Date.now() - this.since) / 1000);
      this.io.err(`\r\x1b[2K  ${textNow} ...${s > 1 ? ` ${s}s` : ""}`);
    };
    draw();
    this.timer = setInterval(draw, 1000);
    this.timer.unref();
  }
  clear() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.io.err("\r\x1b[2K");
  }
}
