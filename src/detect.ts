import type { Address } from "./address.ts";
import { info, request, text } from "./http.ts";
import type { ModelInfo, ServerInfo } from "./types.ts";

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** Is anything there, and does it want a key? */
export async function knock(at: Address, key?: string): Promise<{ up: boolean; why?: string; needsKey?: boolean }> {
  try {
    const raw = await request(`${at.api}/models`, { key, quietMs: 15_000 });
    await text(raw);
    return { up: true, needsKey: raw.status === 401 || raw.status === 403 };
  } catch (e) {
    return { up: false, why: (e as Error).message };
  }
}

export async function findServer(at: Address, key?: string): Promise<ServerInfo> {
  const [list, ollama, props, lm1, lm0, version] = await Promise.all([
    info(`${at.api}/models`, key),
    info(`${at.root}/api/version`, key),
    info(`${at.root}/props`, key),
    info(`${at.root}/api/v1/models`, key),
    info(`${at.root}/api/v0/models`, key),
    info(`${at.root}/version`, key),
  ]);
  const data: any[] = Array.isArray(list?.data) ? list.data : [];
  const notChat = new Set<string>();
  for (const m of [...(lm1?.models ?? []), ...(lm0?.data ?? [])]) if (/embedding/.test(m?.type ?? "")) notChat.add(m.key ?? m.id);
  const models = data.map((m) => String(m?.id ?? "")).filter((id) => id && !notChat.has(id) && !/embed/i.test(id));
  const base = { models, loaded: [] as string[] };

  if (typeof ollama?.version === "string") {
    const ps = await info(`${at.root}/api/ps`, key);
    return { ...base, kind: "ollama", label: `Ollama ${ollama.version}`, loaded: (ps?.models ?? []).map((m: any) => String(m?.name)) };
  }
  if (num(props?.default_generation_settings?.n_ctx) || data.some((m) => m?.owned_by === "llamacpp")) {
    return { ...base, kind: "llamacpp", label: "llama.cpp server" };
  }
  if (Array.isArray(lm1?.models) || (lm0?.data ?? []).some((m: any) => num(m?.max_context_length))) {
    const loaded = (lm0?.data ?? []).filter((m: any) => m?.state === "loaded").map((m: any) => String(m.id));
    return { ...base, kind: "lmstudio", label: "LM Studio", loaded };
  }
  if (data.some((m) => m?.owned_by === "vllm")) {
    return { ...base, kind: "vllm", label: typeof version?.version === "string" ? `vLLM ${version.version}` : "vLLM" };
  }
  return { ...base, kind: "unknown", label: "OpenAI-compatible server" };
}

/** Reads what the server says about one model. Never changes anything on the server. */
export async function lookUp(at: Address, server: ServerInfo, model: string, key?: string): Promise<ModelInfo> {
  if (server.kind === "ollama") {
    const [show, ps] = await Promise.all([
      info(`${at.root}/api/show`, key, { model }),
      info(`${at.root}/api/ps`, key),
    ]);
    const facts: Record<string, unknown> = show?.model_info ?? {};
    const claimKey = Object.keys(facts).find((k) => k.endsWith(".context_length"));
    const full = model.includes(":") ? model : `${model}:latest`;
    const running = (ps?.models ?? []).find((m: any) => m?.name === full || m?.model === full || m?.name === model);
    const pin = /^\s*num_ctx\s+(\d+)/m.exec(typeof show?.parameters === "string" ? show.parameters : "");
    return {
      claims: num(claimKey && facts[claimKey]),
      // /api/ps shows the size in use now. /api/show knows it only when somebody set it on purpose.
      setting: num(running?.context_length) ?? num(show?.serving_context_length),
      pinned: pin !== null,
      runsElsewhere: show?.remote_host || (/(-|:)cloud$/.test(model) ? "ollama.com" : undefined),
    };
  }
  if (server.kind === "lmstudio") {
    const [v1, v0] = await Promise.all([info(`${at.root}/api/v1/models`, key), info(`${at.root}/api/v0/models`, key)]);
    const a = (v1?.models ?? []).find((m: any) => m?.key === model || m?.loaded_instances?.some((i: any) => i?.id === model));
    const instance = a?.loaded_instances?.find((i: any) => i?.id === model) ?? a?.loaded_instances?.[0];
    const b = (v0?.data ?? []).find((m: any) => m?.id === model);
    return {
      claims: num(a?.max_context_length) ?? num(b?.max_context_length),
      setting: num(instance?.config?.context_length) ?? num(b?.loaded_context_length),
    };
  }
  const list = await info(`${at.api}/models`, key);
  const m = (Array.isArray(list?.data) ? list.data : []).find((x: any) => x?.id === model) ?? (list?.data?.length === 1 ? list.data[0] : undefined);
  if (server.kind === "llamacpp") {
    const props = await info(`${at.root}/props`, key);
    return {
      claims: num(m?.meta?.n_ctx_train),
      setting: num(props?.default_generation_settings?.n_ctx) ?? num(m?.meta?.n_ctx) ?? num(m?.context_length),
      slots: num(props?.total_slots),
    };
  }
  if (server.kind === "vllm") return { setting: num(m?.max_model_len) };
  return { claims: num(m?.context_length) ?? num(m?.context_window) ?? num(m?.max_context_length), setting: num(m?.max_model_len) };
}
