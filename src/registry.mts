// GH-1005 items 4 and 5: the npm registry the CLI reads. One request fetches the packument (the latest version and
// the tarball URL with its integrity), a second downloads the tarball, and the bytes are checked against the
// registry's own integrity before anything is unpacked. Nothing here ever publishes; the CLI only reads.
import { createHash } from "node:crypto";
import { readBodyBuffer, request, userAgent } from "./http.mjs";
import { CLI_CHECK_TIMEOUT_MS, CLI_DOWNLOAD_TIMEOUT_MS, CLI_TARBALL_MAX_BYTES, PACKUMENT_MAX_BYTES } from "./limits.mjs";
import type { Env } from "./paths.mjs";

export const PACKAGE_NAME = "@imgntech/precedent-cli";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

/** The registry this run uses, without a trailing slash. `PRECEDENT_NPM_REGISTRY` points tests at a local stub. */
export function registryOrigin(env: Env): string {
  return (env.PRECEDENT_NPM_REGISTRY || DEFAULT_REGISTRY).replace(/\/+$/, "");
}

export type Published = { version: string; tarball: string; integrity: string | null };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The version `dist-tags.latest` names and its tarball, or null when the packument names none. */
export function readPackument(value: unknown): Published | null {
  if (!isObject(value)) return null;
  const latest = isObject(value["dist-tags"]) ? value["dist-tags"].latest : undefined;
  if (typeof latest !== "string" || !latest) return null;
  const versions = isObject(value.versions) ? value.versions : null;
  const entry = versions && isObject(versions[latest]) ? versions[latest] : null;
  const dist = entry && isObject(entry.dist) ? entry.dist : null;
  const tarball = dist && typeof dist.tarball === "string" ? dist.tarball : null;
  if (!tarball) return null;
  const integrity = dist && typeof dist.integrity === "string" ? dist.integrity : null;
  return { version: latest, tarball, integrity };
}

/** The latest published version and its tarball, or null when the registry cannot be read. */
export async function latestPublished(o: { env: Env; cliVersion: string; timeoutMs?: number }): Promise<Published | null> {
  try {
    const answer = await request(`${registryOrigin(o.env)}/${encodeURIComponent(PACKAGE_NAME)}`, {
      cliVersion: o.cliVersion,
      timeoutMs: o.timeoutMs ?? CLI_CHECK_TIMEOUT_MS,
      maxBytes: PACKUMENT_MAX_BYTES,
    });
    if (answer.status !== 200) return null;
    return readPackument(answer.json);
  } catch {
    return null;
  }
}

/** The sha512 an npm `integrity` string names, checked against `bytes`. */
export function checkIntegrity(bytes: Buffer, integrity: string): void {
  const [algorithm, expected] = integrity.split("-", 2);
  if (algorithm !== "sha512" || !expected) throw new Error(`unsupported integrity: ${integrity}`);
  const actual = createHash("sha512").update(bytes).digest("base64");
  if (actual !== expected) throw new Error("the download did not match the registry's integrity");
}

/**
 * Downloads a tarball and returns it only when the registry's own sha512 `integrity` matches (GH-1005 security 8), the
 * tarball is served by the registry in use (SF2), a body is present (SF1), and the body stays under the cap while it
 * streams (security 9). Redirects are refused, like every other request this CLI makes (security 14).
 */
export async function downloadTarball(o: { url: string; registry: string; integrity: string | null; cliVersion: string; timeoutMs?: number; maxBytes?: number }): Promise<Buffer> {
  if (!o.integrity || !o.integrity.startsWith("sha512-")) throw new Error("the registry did not report a sha512 integrity for the CLI");
  // GH-1012 item 1: compare origins, not strings, so a registry under a path prefix (`https://host/npm`) still accepts
  // its own tarballs. A tarball on any other origin is refused before it is fetched (SF2).
  if (new URL(o.url).origin !== new URL(o.registry).origin) throw new Error("the tarball is not on the registry's own address");
  const res = await fetch(o.url, {
    headers: { "User-Agent": userAgent(o.cliVersion) },
    redirect: "error",
    signal: AbortSignal.timeout(o.timeoutMs ?? CLI_DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`the registry answered ${res.status}`);
  if (!res.body) throw new Error("the registry sent no tarball");
  const bytes = await readBodyBuffer(res, o.maxBytes ?? CLI_TARBALL_MAX_BYTES);
  checkIntegrity(bytes, o.integrity);
  return bytes;
}
