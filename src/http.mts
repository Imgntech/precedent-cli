// Network calls: fetch with a timeout, the CLI's User-Agent, and no redirects (settled detail 25), so a token is only
// ever sent to the address the CLI chose.
import { HTTP_TIMEOUT_MS, REVOKE_TIMEOUT_MS } from "./limits.mjs";

export function userAgent(cliVersion: string): string {
  return `precedent-cli/${cliVersion} (node ${process.versions.node}; ${process.platform})`;
}

/** `retryAfter` is the Retry-After response header as sent, or null. */
export type HttpAnswer = { status: number; json: unknown; retryAfter: string | null };

export type HttpRequest = {
  cliVersion: string;
  headers?: Record<string, string>;
  /** Sent as application/json. */
  json?: unknown;
  /** Sent as application/x-www-form-urlencoded. */
  form?: Record<string, string>;
  timeoutMs?: number;
  /** GH-990: cancels the request when the caller stops waiting. */
  signal?: AbortSignal;
  /** GH-990: injectable fetch for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  /** GH-1002: the body is read in chunks and the request is refused once it exceeds this many bytes. Existing callers pass nothing. */
  maxBytes?: number;
};

/**
 * The body read in chunks into a Buffer, so a body larger than `maxBytes` is refused before it is held in full. The
 * stream is cancelled when the cap is passed. `undefined` means no cap. This is the one capped reader: `readBody`
 * decodes its Buffer, and the registry reads its tarball through it too (GH-1005 D11).
 */
export async function readBodyBuffer(res: Response, maxBytes: number | undefined): Promise<Buffer> {
  if (!res.body) {
    const bytes = Buffer.from(await res.arrayBuffer());
    if (maxBytes !== undefined && bytes.length > maxBytes) throw new Error(`body over ${maxBytes} bytes`);
    return bytes;
  }
  // Read through the reader rather than `for await`, which the root tsconfig's DOM lib types do not carry.
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value as Uint8Array);
    size += buf.length;
    if (maxBytes !== undefined && size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`body over ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** The body as text, through the capped reader. */
async function readBody(res: Response, maxBytes: number | undefined): Promise<string> {
  return (await readBodyBuffer(res, maxBytes)).toString("utf8");
}

/** One request. Resolves with the status and the body parsed as JSON (undefined when it is not JSON); rejects on a network error or timeout. */
export async function request(url: string, r: HttpRequest): Promise<HttpAnswer> {
  const headers: Record<string, string> = { "User-Agent": userAgent(r.cliVersion), Accept: "application/json", ...r.headers };
  let body: string | undefined;
  if (r.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(r.json);
  } else if (r.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(r.form).toString();
  }
  const timeout = AbortSignal.timeout(r.timeoutMs ?? HTTP_TIMEOUT_MS);
  const res = await (r.fetch ?? fetch)(url, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body,
    redirect: "error",
    signal: r.signal ? AbortSignal.any([r.signal, timeout]) : timeout,
  });
  const text = await readBody(res, r.maxBytes);
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, retryAfter: res.headers.get("retry-after") };
}

/**
 * Revokes one token: a form POST of token and client_id (settled detail 3) with 5 s, never throwing. Resolves false when
 * the request failed, timed out or got an answer other than 2xx, so sign-out can say so (settled detail 42). An empty
 * token is nothing to revoke and resolves true.
 */
export async function revokeToken(endpoint: string, token: string, clientId: string, cliVersion: string): Promise<boolean> {
  if (!token) return true;
  try {
    const answer = await request(endpoint, { cliVersion, form: { token, client_id: clientId }, timeoutMs: REVOKE_TIMEOUT_MS });
    return answer.status >= 200 && answer.status < 300;
  } catch {
    // The token expires on its own, and the grant stays revocable under Settings, Assistants.
    return false;
  }
}
