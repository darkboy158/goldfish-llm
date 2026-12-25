/** Prints goldfish's report for every kind of simulated server: npm run gallery */
import { shown } from "./run.ts";
import { rules, type SimSpec } from "./sims/server.ts";

const list: [string, SimSpec][] = [
  ["Ollama, 4k default", { face: "ollama", ctx: 4096, rule: rules.ollamaTemplate, claims: 262_144 }],
  ["Ollama vision model", { face: "ollama", ctx: 4096, rule: rules.ollamaNoShift, claims: 131_072, pinned: true }],
  ["Ollama, set to 64k", { face: "ollama", ctx: 65_536, rule: rules.ollamaTemplate, claims: 262_144 }],
  ["Ollama that hides the cut in its token count", { face: "ollama", ctx: 4096, rule: rules.ollamaTemplate, claims: 262_144, counting: "sent" }],
  ["LM Studio, truncate middle, broken tool calls", { face: "lmstudio", ctx: 4096, rule: rules.lmstudioMiddle, tools: "text" }],
  ["llama.cpp", { face: "llamacpp", ctx: 8192, rule: rules.llamacpp, slots: 4, tools: "talks" }],
  ["vLLM without a tool parser", { face: "vllm", ctx: 16_384, rule: rules.vllm, tools: "refuses" }],
  ["Weak model, healthy server", { face: "llamacpp", ctx: 65_536, rule: rules.llamacpp, persona: "short" }],
  ["Unknown server, no setting shown", { face: "plain", ctx: 6000, rule: rules.keepNewest }],
  ["Unknown server that stops", { face: "plain", ctx: 6000, rule: rules.stops }],
];
const only = process.argv[2];
for (const [name, spec] of list.filter(([n]) => !only || n.toLowerCase().includes(only.toLowerCase()))) {
  const color = process.stdout.isTTY || process.env.FORCE_COLOR ? { env: { FORCE_COLOR: "2" } } : {};
  const r = await shown(spec, [], { platform: process.platform, ...color });
  process.stdout.write(`\n======== ${name} (exit code ${r.code})\n${r.err}${r.out}`);
}
