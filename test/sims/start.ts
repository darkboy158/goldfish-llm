import { parseArgs } from "node:util";
import { rules, startSim, type SimSpec } from "./server.ts";

const READY: Record<string, SimSpec> = {
  ollama: { face: "ollama", ctx: 4096, rule: rules.ollamaTemplate, claims: 262_144, model: "qwen3" },
  "ollama-vision": { face: "ollama", ctx: 4096, rule: rules.ollamaNoShift, claims: 131_072, model: "gemma" },
  "ollama-good": { face: "ollama", ctx: 65_536, rule: rules.ollamaTemplate, claims: 262_144, model: "qwen3-64k" },
  lmstudio: { face: "lmstudio", ctx: 4096, rule: rules.lmstudioMiddle, claims: 131_072, model: "qwen3-8b" },
  llamacpp: { face: "llamacpp", ctx: 8192, rule: rules.llamacpp, claims: 131_072, model: "qwen3.gguf" },
  vllm: { face: "vllm", ctx: 16_384, rule: rules.vllm, model: "Qwen/Qwen3-8B" },
  weak: { face: "llamacpp", ctx: 16_384, rule: rules.llamacpp, claims: 16_384, model: "tiny.gguf", persona: "short" },
  liar: { face: "plain", ctx: 4096, rule: rules.keepNewest, says: null, model: "mystery", counting: "sent" },
};
const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: "string" }, ctx: { type: "string" }, tools: { type: "string" } } });
const name = positionals[0] ?? "ollama";
const spec = READY[name];
if (!spec) { console.error(`Choose one of: ${Object.keys(READY).join(", ")}`); process.exit(1); }
const sim = await startSim({ ...spec, ...(values.ctx ? { ctx: Number(values.ctx) } : {}), ...(values.tools ? { tools: values.tools as SimSpec["tools"] } : {}) }, Number(values.port ?? 11_500));
console.log(`Simulated ${name} at ${sim.url}  (Ctrl+C stops it)`);
