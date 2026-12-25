/** Everything that touches the network is in this file. */

export interface Raw { status: number; type: string; location?: string; body: AsyncIterable<string> }

const MAX_BODY = 4_000_000;

export class Broke extends Error {}

/**
 * One request. Redirects are never followed, so nothing can leave for an address the user did not give.
 * `quietMs` is the longest silence we accept, not the total time: a slow server that still sends is fine.
 */
export async function request(
  url: string,
  opts: { body?: unknown; key?: string; quietMs: number },
): Promise<Raw & { cancel(): void }> {
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let quiet = false;
  const wake = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { quiet = true; ctl.abort(); }, opts.quietMs);
  };
  const explain = (e: unknown): Broke => {
    if (quiet) return new Broke(`no answer for ${Math.round(opts.quietMs / 1000)} seconds`);
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    return new Broke(cause?.code ?? cause?.message ?? (e as Error).message);
  };
  wake();
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "user-agent": "goldfish-llm",
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
        ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      redirect: "manual",
      signal: ctl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    throw explain(e);
  }
  async function* read(): AsyncGenerator<string> {
    const decoder = new TextDecoder();
    let size = 0;
    try {
      if (res.body) for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        wake();
        size += chunk.length;
        yield decoder.decode(chunk, { stream: true });
        if (size > MAX_BODY) { ctl.abort(); return; }
      }
    } catch (e) {
      throw explain(e);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    status: res.status,
    type: res.headers.get("content-type") ?? "",
    location: res.headers.get("location") ?? undefined,
    body: read(),
    cancel: () => { clearTimeout(timer); ctl.abort(); },
  };
}

export async function text(raw: Raw): Promise<string> {
  let all = "";
  for await (const part of raw.body) all += part;
  return all;
}

/** Reads one of the servers' information pages. Returns undefined when the page does not exist or is not JSON. */
export async function info(url: string, key?: string, body?: unknown): Promise<any> {
  try {
    const raw = await request(url, { key, body, quietMs: 5000 });
    const all = await text(raw);
    if (raw.status !== 200) return undefined;
    const data = JSON.parse(all);
    return data !== null && typeof data === "object" ? data : undefined;
  } catch {
    return undefined;
  }
}
