import { isIP } from "node:net";

export interface Address {
  /** Server root, used for the servers' own information pages. */
  root: string;
  /** OpenAI-compatible base, ends in /v1. */
  api: string;
  host: string;
  /** This computer. */
  self: boolean;
  /** This computer or a private network. */
  near: boolean;
}

export class UserError extends Error {}

export function parseAddress(input: string): Address {
  let text = input.trim();
  if (/^\d{2,5}$/.test(text)) text = `localhost:${text}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new UserError(`"${input}" is not an address I can use. Example: http://localhost:11434`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UserError(`Only http and https addresses work, not "${url.protocol}//".`);
  }
  if (url.username || url.password) {
    throw new UserError("Do not put a password in the address. Use --key-env NAME for a key.");
  }
  const path = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/(chat\/completions|completions|models|responses)$/, "")
    .replace(/\/v1$/, "");
  // 0.0.0.0 is a listening address. People copy it from a server's log.
  const host = url.hostname === "0.0.0.0" ? "127.0.0.1" : url.hostname;
  const root = `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}${path}`;
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  const self = bare === "localhost" || bare.endsWith(".localhost") || bare === "::1" || /^127\./.test(bare);
  return { root, api: `${root}/v1`, host: bare, self, near: self || isPrivate(bare) };
}

function isPrivate(host: string): boolean {
  if (isIP(host) === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (isIP(host) === 6) return /^(f[cd]|fe[89ab])/.test(host);
  return !host.includes(".") || /\.(local|lan|home|internal|home\.arpa)$/.test(host);
}
