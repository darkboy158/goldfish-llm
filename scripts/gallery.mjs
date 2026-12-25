import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { options } from "./options.mjs";
await build({ ...options, entryPoints: ["test/gallery.ts"], outfile: ".build/gallery.mjs" });
await import(pathToFileURL(".build/gallery.mjs").href);
