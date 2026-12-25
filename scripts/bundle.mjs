// Writes dist/cli.js, which is committed. The script is not called "build", because npm would then install
// all development tools before every "npx github:..." run.
import { build } from "esbuild";
import { options } from "./options.mjs";
await build({ ...options, entryPoints: ["src/bin.ts"], outfile: "dist/cli.js" });
