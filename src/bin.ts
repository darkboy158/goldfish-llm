#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { main, type Io } from "./cli.ts";

const io: Io = {
  out: (s) => void process.stdout.write(s), err: (s) => void process.stderr.write(s),
  env: process.env, platform: process.platform,
  outTty: process.stdout.isTTY ?? false, errTty: process.stderr.isTTY ?? false, inTty: process.stdin.isTTY ?? false,
  depth: process.stdout.isTTY ? process.stdout.getColorDepth() : 1, columns: process.stdout.columns,
  async confirm(q) {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const a = await rl.question(q);
    rl.close();
    return /^y(es)?$/i.test(a.trim());
  },
};

// "goldfish ... | head" closes the pipe early. That is not a failure.
process.stdout.on("error", (e: NodeJS.ErrnoException) => { if (e.code === "EPIPE") process.exit(); throw e; });

main(process.argv.slice(2), io).then(
  (code) => { process.exitCode = code; },
  (e) => { process.stderr.write(`\n  goldfish itself failed. Please report this: ${(e as Error).stack}\n`); process.exitCode = 3; },
);
