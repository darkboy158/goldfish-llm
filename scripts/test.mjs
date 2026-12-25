// Bundles the tests and runs them with Node's own test runner.
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { build } from "esbuild";
import { options } from "./options.mjs";
const holdout = process.argv[2] === "holdout";
const files = readdirSync("test").filter((f) => (holdout ? f === "holdout.ts" : f.endsWith(".test.ts")));
rmSync(".build", { recursive: true, force: true });
await build({ ...options, entryPoints: files.map((f) => `test/${f}`), outdir: ".build", outExtension: { ".js": ".mjs" } });
const built = files.map((f) => `.build/${f.replace(/\.ts$/, ".mjs")}`);
const run = spawnSync(process.execPath, holdout ? [...built, ...process.argv.slice(3)] : ["--test", "--test-force-exit", "--test-timeout=60000", ...built], { stdio: "inherit" });
process.exit(run.status ?? 1);
