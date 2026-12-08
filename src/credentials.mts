// credentials.json (A3.2): one profile per sign-in, written atomically under the credentials lock, refused when other
// users can read it, and never stored inside a git repository.
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CREDENTIALS_LOCK_POLL_MS, CREDENTIALS_LOCK_WAIT_MS, LOCK_STALE_MS } from "./limits.mjs";
import { acquireLock } from "./lock.mjs";
import { credentialsLockPath, credentialsPath } from "./paths.mjs";

export type Profile = {
  key: string;
  deployment: string;
  workspaceId: string;
  workspaceSlug: string;
  workspaceName: string;
  clientId: string;
  redirectUri: string;
  /** Both endpoints come from the metadata at sign-in, where they were checked to be on the deployment's origin. */
  tokenEndpoint: string;
  revocationEndpoint: string;
  accessToken: string;
  accessExpiresAt: string;
  refreshToken: string;
  scope: string;
  signedInAt: string;
  refusedAt: string | null;
};

export type Credentials = { format: 1; profiles: Profile[] };

/** The file exists but is not a credentials file this CLI can read. */
export class CredentialsError extends Error {}

export type CredentialsRead = { state: "missing" } | { state: "insecure" } | { state: "ok"; credentials: Credentials };

/**
 * A workspace id as the server's uuid check (Zod's) accepts it: version digit 1 to 8, variant 8, 9, a or b, or the nil or
 * max UUID. The one UUID check in the CLI, for the route's answer and for a stored profile.
 */
const UUID = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

export function isWorkspaceId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}
const STRING_FIELDS = ["key", "deployment", "workspaceId", "workspaceSlug", "workspaceName", "clientId", "redirectUri", "tokenEndpoint", "revocationEndpoint", "accessToken", "accessExpiresAt", "refreshToken", "scope", "signedInAt"] as const;

/** `<deployment origin>|<workspaceId lower-cased>`. */
export function profileKey(origin: string, workspaceId: string): string {
  return `${origin}|${workspaceId.toLowerCase()}`;
}

const isPosix = (platform: NodeJS.Platform) => platform !== "win32";

export async function readCredentials(config: string, platform: NodeJS.Platform = process.platform): Promise<CredentialsRead> {
  const file = credentialsPath(config);
  let mode: number;
  try {
    mode = (await stat(file)).mode;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    throw err;
  }
  if (isPosix(platform) && (mode & 0o077) !== 0) return { state: "insecure" };
  return { state: "ok", credentials: parseCredentials(await readFile(file, "utf8")) };
}

function parseCredentials(text: string): Credentials {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CredentialsError("credentials.json is not JSON");
  }
  const v = value as { format?: unknown; profiles?: unknown };
  if (!v || typeof v !== "object" || v.format !== 1 || !Array.isArray(v.profiles)) throw new CredentialsError("credentials.json has an unknown format");
  for (const p of v.profiles as Record<string, unknown>[]) {
    const ok = p && typeof p === "object"
      && STRING_FIELDS.every((f) => typeof p[f] === "string")
      && (p.refusedAt === null || typeof p.refusedAt === "string")
      && isWorkspaceId(p.workspaceId)
      && isOrigin(p.deployment as string)
      && p.key === profileKey(p.deployment as string, p.workspaceId as string);
    if (!ok) throw new CredentialsError("credentials.json has a profile this CLI cannot read");
  }
  return value as Credentials;
}

/** True when `value` is already an origin: a scheme, host and port with no path, as `new URL(x).origin` prints it. */
function isOrigin(value: string): boolean {
  return sameOrigin(value, value);
}

/** True when `url` parses and its origin is exactly `origin`. */
export function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Creates a folder if needed and sets it to 0700 on POSIX: the config folder, a profile folder or its host folder. */
export async function privateDir(dir: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (isPosix(platform)) await chmod(dir, 0o700);
}

/** Creates the config folder if needed and sets it to 0700 on POSIX, as every write into it does. */
export async function prepareConfigDir(config: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  await privateDir(config, platform);
}

export type TokenAnswer = { accessToken: string; refreshToken: string; expiresAt: string };

/**
 * The tokens of a token endpoint's 200 answer, for the code exchange and a refresh alike: both tokens non-empty strings
 * and a finite `expires_in` above 0. `answeredAt` is when the answer arrived. Null when any of that is missing.
 */
export function parseTokenAnswer(json: unknown, answeredAt: Date): TokenAnswer | null {
  const t = (json ?? {}) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
  const { access_token: a, refresh_token: r, expires_in: e } = t;
  if (typeof a !== "string" || !a || typeof r !== "string" || !r || typeof e !== "number" || !Number.isFinite(e) || e <= 0) return null;
  return { accessToken: a, refreshToken: r, expiresAt: new Date(answeredAt.getTime() + e * 1000).toISOString() };
}

/** Writes the whole file: a temporary file opened with `wx` and mode 0600, fsync, then rename. The caller holds the lock. */
export async function writeCredentials(config: string, credentials: Credentials, platform: NodeJS.Platform = process.platform): Promise<void> {
  await prepareConfigDir(config, platform);
  const file = credentialsPath(config);
  const tmp = `${file}.${process.pid}.tmp`;
  // Under the lock no live process can be writing this name; a leftover is from a crashed run that had this pid.
  await rm(tmp, { force: true });
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export type UpdateResult = "ok" | "insecure" | "busy";

/**
 * Reads the file fresh under the credentials lock, applies `change` and writes the result. A file other users can read
 * is left exactly as it is. Callers never make a network call inside `change` (settled detail 38).
 */
export async function updateCredentials(
  config: string,
  change: (current: Credentials) => Credentials | Promise<Credentials>,
  options: { platform?: NodeJS.Platform; waitMs?: number } = {},
): Promise<UpdateResult> {
  const platform = options.platform ?? process.platform;
  await prepareConfigDir(config, platform);
  const release = await acquireLock(credentialsLockPath(config), { pollMs: CREDENTIALS_LOCK_POLL_MS, waitMs: options.waitMs ?? CREDENTIALS_LOCK_WAIT_MS, staleMs: LOCK_STALE_MS });
  if (!release) return "busy";
  try {
    const read = await readCredentials(config, platform);
    if (read.state === "insecure") return "insecure";
    const current: Credentials = read.state === "ok" ? read.credentials : { format: 1, profiles: [] };
    await writeCredentials(config, await change(current), platform);
    return "ok";
  } finally {
    await release();
  }
}

/**
 * True when the config folder, or a folder above it, holds a `.git` entry. The walk starts at the real path of the
 * config folder (its nearest existing ancestor if it does not exist yet) and stops at the real path of the home folder
 * without looking in it, so a home folder kept in git does not count (settled details 7 and 34).
 */
export async function insideGitRepository(config: string, home: string): Promise<boolean> {
  let dir = resolve(config);
  for (;;) {
    try {
      dir = await realpath(dir);
      break;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  const stop = await realpath(home).catch(() => resolve(home));
  for (;;) {
    if (dir === stop) return false;
    if (await lstat(join(dir, ".git")).then(() => true, () => false)) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}
