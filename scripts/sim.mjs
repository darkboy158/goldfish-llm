// Starts one simulated server, to look at goldfish without any model.
//   npm run sim -- ollama --port 11500 --ctx 4096
import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { options } from "./options.mjs";
await build({ ...options, entryPoints: ["test/sims/start.ts"], outfile: ".build/sim.mjs" });
await import(pathToFileURL(".build/sim.mjs").href);
