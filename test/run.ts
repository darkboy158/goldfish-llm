import { main, type Io } from "../src/cli.ts";
import type { Report } from "../src/types.ts";
import { startSim, type SimSpec } from "./sims/server.ts";

export interface Ran { code: number; out: string; err: string }

export async function run(args: string[], io: Partial<Io> = {}): Promise<Ran> {
  let out = "", err = "";
  const code = await main(args, {
    out: (s) => { out += s; }, err: (s) => { err += s; }, env: {}, platform: "linux",
    outTty: false, errTty: false, inTty: false, depth: 1, columns: 80, confirm: async () => false, ...io,
  });
  return { code, out, err };
}

/** Starts a simulated server, runs goldfish against it, returns the JSON report. */
export async function against(spec: SimSpec, args: string[] = [], io: Partial<Io> = {}): Promise<Report> {
  const sim = await startSim(spec);
  try {
    const r = await run([sim.url, "--model", spec.model ?? "sim-model", "--json", ...args], io);
    return JSON.parse(r.out) as Report;
  } finally {
    await sim.close();
  }
}

/** The same, but returns what a person would see. */
export async function shown(spec: SimSpec, args: string[] = [], io: Partial<Io> = {}): Promise<Ran> {
  const sim = await startSim(spec);
  try { return await run([sim.url, "--model", spec.model ?? "sim-model", ...args], io); } finally { await sim.close(); }
}
