// precedent sync (A5, as GH-860's settled details change it): under a lock per profile, refresh the access token if it
// is about to expire, fetch every page of GET /api/cli/index, validate each one, build a new local copy and swap it in.
// The copy is deleted when Precedent refuses the credential or the workspace, and kept on every other failure. GH-912
// (S8.6): a copy that has bucket hashes asks POST /api/cli/index for only the rows that changed, applies them to a copy
// of index.db, checks the whole copy against the server's ETag and swaps it in; anything else downloads in full.
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { open, readFile, rename, rm as fsRm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  C13_NONE, C16, C17, C18, C18_NO_COPY, C18_WAIT, C18_WAIT_NO_COPY, C19, C20, C21, C22, C23_REFUSED, C27, C27_FTS5, C62, C64, C72, C72_AREAS, C72_FIRST,
  C72_ITEM, clean, joinWithAnd,
} from "./copy.mjs";
import { parseTokenAnswer, privateDir, readCredentials, sameOrigin, updateCredentials, type Credentials, type Profile } from "./credentials.mjs";
import { dateInWords } from "./dates.mjs";
import { request, type HttpAnswer } from "./http.mjs";
import {
  FormatError, INDEX_FORMAT, ValidationError, pagesEtag, validateCliDeltaPage, validateCliIndexPage, type CliDeltaPage, type CliIndexPage,
} from "./index-format.mjs";
import {
  CLI_INDEX_REPOSITORY_LIMIT, CREDENTIALS_WRITE_TRIES, FULL_SYNC_INTERVAL_MS, HTTP_TIMEOUT_MS, LOCK_POLL_MS, LOCK_WAIT_MS, REASON_MAX_CHARS, REFRESH_BEFORE_SYNC_MS,
  RENAME_RETRIES, RENAME_RETRY_MS, RETRY_AFTER_DEFAULT_S, SYNC_DEADLINE_MS,
  SYNC_COPY_MISSING_MIN_MS, SYNC_INTERVAL_MS, SYNC_LOCK_STALE_MS, SYNC_MAX_BACKOFF_MS, SYNC_MAX_PAGES, SYNC_PAGE_TIMEOUT_MS,
} from "./limits.mjs";
import {
  CopyError, DeltaMismatch, applyDelta, copyHashes, fts5Available, readCopySummary, refNo, removeTemporaryCopies, writeLocalCopy, type DeltaCounts,
} from "./local-copy.mjs";
import { acquireLock, lockHeld } from "./lock.mjs";
import { commandLog, errorCode } from "./log.mjs";
import { cacheDir, configDir, credentialsPath, deploymentHost, logPath, profileDir, syncLockPath, type Env } from "./paths.mjs";
import { resolveRepository } from "./repository.mjs";
import { knownRepositories } from "./session.mjs";
import type { LineKind } from "./style.mjs";
import type { Output } from "./terminal.mjs";

/** <profileDir>/state.json (A5.4 step 1). */
export type SyncState = { etag: string | null; lastSuccessAt: string | null; lastAttemptAt: string | null; failures: number; retryAfterAt: string | null };

export type SyncOutcome = "synced" | "unchanged" | "kept" | "deleted" | "busy";

/** What one profile's sync ended in. The caller writes the log line from it (settled detail 26). */
export type SyncResult = {
  exit: number;
  outcome: SyncOutcome;
  code?: string;
  /** Rows in `decisions`, on `synced` only. */
  items?: number;
  /** The new `lastSuccessAt`, on `synced` only. */
  syncedAt?: string;
  /** The profile was refused when the lock was held, so it was not synced (settled details 7 and 37). */
  skipped?: true;
  /** GH-912: on `synced` and `unchanged`, true for a changes-only sync or a POST's 304, false for a full download. */
  delta?: boolean;
  /** GH-912: on a delta's `synced` only, what changed (settled detail 15). */
  added?: number;
  updated?: number;
  removed?: number;
};

export type SyncOptions = {
  env: Env;
  stdout: Output;
  stderr: Output;
  cliVersion: string;
  /** --full: no POST and no If-None-Match, so every page is fetched again. */
  full?: boolean;
  /** This Node's `process.versions.unicode` unless given; tests pass another (GH-912 settled detail 42). */
  unicodeVersion?: string;
  now?: () => Date;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  /** Whether this Node's SQLite has FTS5; tests inject false. */
  fts5?: () => boolean | Promise<boolean>;
  /** Called once when a terminal sync starts waiting for another sync's lock (settled detail 13). */
  onLockWait?: () => void;
  /** The swap's rename, for the retry test. */
  rename?: typeof rename;
  /** The removal of a profile folder, for the tests of a delete that fails. */
  rm?: typeof fsRm;
  pageTimeoutMs?: number;
  /** How long a terminal sync waits for the sync lock; tests shorten it. */
  lockWaitMs?: number;
  /** How long each credentials write waits for the credentials lock; tests shorten it. */
  credentialsLockWaitMs?: number;
  /**
   * Sent as repositoryId parameters by syncProfile. The command works them out for each profile itself (GH-854 settled
   * details 7 and 30), so this is for callers of syncProfile.
   */
  repositoryIds?: string[];
  /** The working folder, for a terminal sync (GH-854 settled details 7 and 11). */
  cwd?: string;
};

const SILENT: Output = { write: () => true };

/** Background means PRECEDENT_BACKGROUND is exactly 1 (settled detail 9). */
export function isBackground(env: Env): boolean {
  return env.PRECEDENT_BACKGROUND === "1";
}

// ---- state.json ----------------------------------------------------------------------------------

const STATE_FILE = "state.json";
const iso = (v: unknown): string | null => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? v : null);

/** The sync state, or the defaults when state.json is missing or unreadable. */
export async function readState(dir: string): Promise<SyncState> {
  try {
    const s = JSON.parse(await readFile(join(dir, STATE_FILE), "utf8")) as Record<string, unknown>;
    return {
      etag: typeof s.etag === "string" ? s.etag : null,
      lastSuccessAt: iso(s.lastSuccessAt),
      lastAttemptAt: iso(s.lastAttemptAt),
      failures: Number.isInteger(s.failures) && (s.failures as number) > 0 ? (s.failures as number) : 0,
      retryAfterAt: iso(s.retryAfterAt),
    };
  } catch {
    return { etag: null, lastSuccessAt: null, lastAttemptAt: null, failures: 0, retryAfterAt: null };
  }
}

/** Writes state.json through a 0600 temporary file with a random suffix and a rename, creating the 0700 profile folder. */
export async function saveState(dir: string, state: SyncState, platform: NodeJS.Platform = process.platform): Promise<void> {
  await privateDir(dir, platform);
  const tmp = join(dir, `${STATE_FILE}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(state)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    await rename(tmp, join(dir, STATE_FILE));
  } catch (err) {
    await fsRm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Deletes a profile folder, retrying up to RENAME_RETRIES times while another process (a hook reading index.db on
 * Windows) holds a file in it. fs.rm waits longer before each retry (RENAME_RETRY_MS, then twice that, and so on, about
 * 750 ms in all), unlike the swap's fixed 50 ms. No error when the folder is already gone.
 */
export function removeProfileDir(dir: string, rm: typeof fsRm = fsRm): Promise<void> {
  return rm(dir, { recursive: true, force: true, maxRetries: RENAME_RETRIES, retryDelay: RENAME_RETRY_MS });
}

/** `removeProfileDir` that never fails: for a refusal, whose news is the refusal and not the delete. */
const deleteQuietly = (dir: string, rm?: typeof fsRm) => removeProfileDir(dir, rm).then(() => true, () => false);

type RepeatDelete = { config: string; cache: string; platform: NodeJS.Platform; rm?: typeof fsRm; lockIsHeld?: boolean };

/**
 * Deletes a refused profile's folder again, in case an earlier refusal could not (round 1 and 2 rulings). It takes the
 * profile's sync lock without waiting, unless the caller holds it: a busy lock means another run owns the folder, and
 * nothing is deleted. Under the lock it reads credentials.json again and deletes only when the profile is still there
 * and refused, and no profile that is not refused uses the same folder (an http and an https address for one host and
 * workspace do). Never fails.
 */
async function removeRefusedCopy(profile: Profile, o: RepeatDelete): Promise<void> {
  const dir = profileDir(o.cache, profile.deployment, profile.workspaceId);
  try {
    const release = o.lockIsHeld ? null : await acquireLock(syncLockPath(o.cache, profile.deployment, profile.workspaceId), { pollMs: LOCK_POLL_MS, waitMs: 0, staleMs: SYNC_LOCK_STALE_MS });
    if (!o.lockIsHeld && !release) return;
    try {
      const read = await readCredentials(o.config, o.platform);
      if (read.state !== "ok") return;
      const { profiles } = read.credentials;
      const still = profiles.find((p) => p.key === profile.key);
      if (!still || still.refusedAt === null) return;
      if (profiles.some((p) => p.refusedAt === null && profileDir(o.cache, p.deployment, p.workspaceId) === dir)) return;
      await deleteQuietly(dir, o.rm);
    } finally {
      await release?.();
    }
  } catch {
    // No host folder yet (so no copy), or the lock or the file could not be read: nothing to delete this time.
  }
}

// ---- the background start (A5.7) ------------------------------------------------------------------

/**
 * A5.7's conditions, with the lock test of settled detail 14. A null time counts as long ago. With `copyMissing` (no
 * copy this CLI reads, for example after a COPY_VERSION raise) a recent success does not count, and the back-off applies
 * only to an attempt made after the last success, so the first prompt after a raise starts a sync; no sync starts within
 * SYNC_COPY_MISSING_MIN_MS of the last attempt, so a copy that reads as missing after every sync is not synced on every
 * prompt (GH-911 settled details 9 and 17).
 */
export function syncDue(state: SyncState, refused: boolean, lockIsHeld: boolean, now: Date, copyMissing = false): boolean {
  if (refused || lockIsHeld) return false;
  const t = now.getTime();
  const since = (at: string | null) => (at === null ? Infinity : t - Date.parse(at));
  const backoff = Math.min(SYNC_INTERVAL_MS * 2 ** state.failures, SYNC_MAX_BACKOFF_MS);
  if (copyMissing) {
    if (since(state.lastAttemptAt) < SYNC_COPY_MISSING_MIN_MS) return false;
    const failedSince = state.lastAttemptAt !== null && (state.lastSuccessAt === null || Date.parse(state.lastSuccessAt) < Date.parse(state.lastAttemptAt));
    if (failedSince && since(state.lastAttemptAt) < backoff) return false;
  } else {
    if (since(state.lastSuccessAt) < SYNC_INTERVAL_MS) return false;
    if (since(state.lastAttemptAt) < backoff) return false;
  }
  return state.retryAfterAt === null || Date.parse(state.retryAfterAt) <= t;
}

export type BackgroundOptions = {
  env: Env;
  now?: () => Date;
  spawn?: typeof nodeSpawn;
  /** The CLI to run; process.argv[1] by default. */
  cliPath?: string;
  platform?: NodeJS.Platform;
  /** The profile has no copy this CLI reads (syncDue's `copyMissing`). */
  copyMissing?: boolean;
};

/**
 * Starts `precedent sync` for one profile as a detached process, when a sync is due (settled detail 29). It records
 * the attempt in state.json first, so the next hook does not start another. Resolves true when it spawned, false when
 * no sync was due, the attempt could not be recorded, or the spawn failed.
 */
export async function startBackgroundSync(profile: Profile, o: BackgroundOptions): Promise<boolean> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const cache = cacheDir(o.env, platform);
  const dir = profileDir(cache, profile.deployment, profile.workspaceId);
  const state = await readState(dir);
  if (profile.refusedAt !== null) {
    // A refused profile is never synced, but a copy an earlier refusal could not delete is deleted now (round 2).
    await removeRefusedCopy(profile, { config: configDir(o.env, platform), cache, platform });
    return false;
  }
  const held = await lockHeld(syncLockPath(cache, profile.deployment, profile.workspaceId), SYNC_LOCK_STALE_MS);
  if (!syncDue(state, false, held, now(), o.copyMissing ?? false)) return false;
  try {
    await saveState(dir, { ...state, lastAttemptAt: now().toISOString() }, platform);
  } catch {
    return false;
  }
  const spawn = o.spawn ?? nodeSpawn;
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", o.cliPath ?? process.argv[1], "sync"], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        // Next's global types, which the root tsc loads, make ProcessEnv require NODE_ENV; the CLI build has no such field.
        env: { ...o.env, PRECEDENT_SYNC_PROFILE: profile.key, PRECEDENT_BACKGROUND: "1" } as unknown as NodeJS.ProcessEnv,
      });
      // Kept for the child's life, so a failed spawn can never crash the hook that started it.
      child.on("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

// ---- one profile ----------------------------------------------------------------------------------

/** One line to print when the lock is released, with the kind its own writer chose: red only for a refused or failed line. */
type Line = [Output, string, LineKind];
type Ending = { result: SyncResult; lines: Line[] };

/** Thrown out of an updateCredentials change so that nothing is written (settled details 15 and 37). */
class NotWritten extends Error {
  constructor(readonly reason: "gone" | "replaced") {
    super(reason);
  }
}

/**
 * Syncs one profile and prints its own lines, but writes no log line: the caller does, from the result (settled
 * detail 26). An unexpected error is thrown, for the caller to report.
 */
export async function syncProfile(profile: Profile, o: SyncOptions): Promise<SyncResult> {
  const platform = o.platform ?? process.platform;
  // GH-1014: styling is loaded only when a human line is written, so `hooks run`'s import graph never reaches style.mts.
  const { colourOn, line } = await import("./style.mjs");
  const errOn = colourOn(o.stderr, o.env);
  const outOn = colourOn(o.stdout, o.env);
  // Settled detail 37: credentials (read by the caller), then FTS5, then the lock.
  if (!(await (o.fts5 ?? fts5Available)())) {
    o.stderr.write(`${line("error", C27_FTS5(o.nodeVersion ?? process.versions.node), errOn)}\n`);
    return { exit: 3, outcome: "kept", code: "no_fts5" };
  }
  const cache = cacheDir(o.env, platform);
  const config = configDir(o.env, platform);
  const dir = profileDir(cache, profile.deployment, profile.workspaceId);
  const lockDir = syncLockPath(cache, profile.deployment, profile.workspaceId);
  await privateDir(dirname(lockDir), platform);
  const background = isBackground(o.env);
  const release = await acquireLock(lockDir, {
    pollMs: LOCK_POLL_MS,
    waitMs: background ? 0 : o.lockWaitMs ?? LOCK_WAIT_MS,
    staleMs: SYNC_LOCK_STALE_MS,
    onWait: o.onLockWait,
  });
  if (!release) {
    o.stderr.write(`${line("progress", C22, errOn)}\n`);
    return { exit: 6, outcome: "busy" };
  }
  let ending: Ending;
  let signedOut = false;
  try {
    ending = await underLock(profile, o, dir, config, cache, platform);
  } finally {
    // The last step before the lock is released, on every path: a profile signed out meanwhile leaves no folder. The
    // lock is released even when that delete fails.
    try {
      signedOut = await isSignedOut(config, profile.key, platform);
      if (signedOut) await removeProfileDir(dir, o.rm);
    } finally {
      await release();
    }
  }
  if (signedOut && ending.result.exit === 0) return { exit: 0, outcome: "deleted", code: "signed_out" };
  for (const [stream, text, kind] of ending.lines) {
    // The colour still comes from the stream this line is written to; the kind comes from its own writer.
    stream.write(`${line(kind, text, stream === o.stderr ? errOn : outOn)}\n`);
  }
  return ending.result;
}

/** True when credentials.json can be read and no longer holds the profile. */
async function isSignedOut(config: string, key: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const read = await readCredentials(config, platform);
    if (read.state === "insecure") return false;
    return read.state === "missing" || !read.credentials.profiles.some((p) => p.key === key);
  } catch {
    return false;
  }
}

/** A 429 or 503's Retry-After in whole seconds, or the default, capped at the longest back-off (settled detail 17). */
function retryAfterMs(header: string | null): number {
  const seconds = header !== null && /^[0-9]+$/.test(header.trim()) ? Number(header.trim()) : RETRY_AFTER_DEFAULT_S;
  return Math.min(seconds * 1000, SYNC_MAX_BACKOFF_MS);
}

type Attempt = { kind: "pages"; pages: CliIndexPage[] } | { kind: "unchanged" } | { kind: "changed" } | { kind: "end"; ending: Ending };

/**
 * GH-912 settled details 10 and 25: whether a delta may be applied to a copy whose `meta.head` is `storedHead`. A
 * workspace whose name, slug or ref prefix changed is downloaded in full and prints C-16, whatever else changed.
 */
export function deltaRoute(storedHead: string, delta: CliDeltaPage): "apply" | "workspace_changed" {
  try {
    const head = JSON.parse(storedHead) as unknown;
    return Array.isArray(head) && JSON.stringify(head[0]) === JSON.stringify(delta.workspace) ? "apply" : "workspace_changed";
  } catch {
    return "workspace_changed";
  }
}

/**
 * GH-912 settled details 15 and 25: the line a changes-only sync prints. C-72 names the non-zero counts in the order
 * added, updated, removed; C-72_AREAS when only Areas or repositories changed; C-17, with the copy's last sync date, when
 * nothing counted changed. C-72 and C-72_AREAS take this sync's date.
 */
export function changesLine(workspaceName: string, syncDate: string, copyDate: string, counts: Pick<DeltaCounts, "added" | "updated" | "removed" | "areasChanged">, total: number): string {
  const parts = ([["added", counts.added], ["updated", counts.updated], ["removed", counts.removed]] as const).filter(([, n]) => n > 0);
  if (parts.length > 0) return C72(workspaceName, syncDate, joinWithAnd(parts.map(([kind, n], i) => (i === 0 ? C72_FIRST(n, kind) : C72_ITEM(n, kind)))), total);
  if (counts.areasChanged) return C72_AREAS(workspaceName, syncDate, total);
  return C17(workspaceName, copyDate);
}

async function underLock(profile: Profile, o: SyncOptions, dir: string, config: string, cache: string, platform: NodeJS.Platform): Promise<Ending> {
  const now = o.now ?? (() => new Date());
  const lockedAt = now().getTime();
  const unicodeVersion = o.unicodeVersion ?? process.versions.unicode ?? "";
  const end = (result: SyncResult, ...lines: Line[]): Ending => ({ result, lines });
  // Each line carries its kind, not the stream's colour: a refused or failed line is red, a transient one is plain.
  const out = (text: string): Line => [o.stdout, text, "outcome"];
  const err = (text: string): Line => [o.stderr, text, "error"];
  const note = (text: string): Line => [o.stderr, text, "progress"];

  await removeTemporaryCopies(dir);
  // Read fresh under the lock: another sync, a sign-in or a sign-out may have changed the profile while this one waited.
  const fresh = await readCredentials(config, platform);
  if (fresh.state === "insecure") return end({ exit: 3, outcome: "kept", code: "insecure" }, note(C27(credentialsPath(config))));
  const current = fresh.state === "ok" ? fresh.credentials.profiles.find((p) => p.key === profile.key) : undefined;
  if (!current) return end({ exit: 0, outcome: "deleted", code: "signed_out" });
  const host = deploymentHost(current.deployment);
  if (current.refusedAt !== null) {
    // Refused since the caller read it (settled detail 37): skipped, and its folder deleted again in case an earlier
    // refusal could not delete it.
    await removeRefusedCopy(current, { config, cache, platform, rm: o.rm, lockIsHeld: true });
    return end({ exit: 7, outcome: "kept", code: "refused", skipped: true }, err(C23_REFUSED(current.workspaceName, host)));
  }

  const state = await readState(dir);
  const copy = await readCopySummary(dir);
  const copyDate = dateInWords(state.lastSuccessAt ?? copy?.syncedAt ?? now());
  const save = (s: Partial<SyncState>) => saveState(dir, { ...state, ...s }, platform);

  /** Detail 17's failures: the old copy and the credentials are kept, and the state records the attempt. */
  const failure = async (kind: "unreachable" | "rate_limited" | "invalid" | "changed" | "copy_failed", detail?: string): Promise<Ending> => {
    const at = now();
    if (kind === "rate_limited") {
      await save({ lastAttemptAt: at.toISOString(), retryAfterAt: new Date(at.getTime() + retryAfterMs(detail ?? null)).toISOString() });
      return end({ exit: 6, outcome: "kept", code: "rate_limited" }, note(copy ? C18_WAIT(copyDate) : C18_WAIT_NO_COPY));
    }
    await save({ failures: state.failures + 1, lastAttemptAt: at.toISOString() });
    // A sync that kept changing is transient and plain; an unreachable deployment, an unreadable answer and a copy
    // failure are failures, and red.
    if (kind === "changed") return end({ exit: 6, outcome: "kept", code: "changed" }, note(C64));
    const text = kind === "unreachable" ? (copy ? C18(host, copyDate) : C18_NO_COPY(host)) : kind === "invalid" ? C21(host) : C62(logPath(cache));
    return end({ exit: 6, outcome: "kept", code: kind === "copy_failed" ? detail ?? "copy_failed" : kind }, err(text));
  };

  // The refresh token this run holds: the one read above, then the one it stored after a refresh.
  let heldRefreshToken = current.refreshToken;
  let access = current.accessToken;
  let refreshed = false;

  /** Changes this profile in credentials.json only if it is still there with the refresh token this run holds. */
  const changeProfile = (change: (p: Profile) => Profile) => updateCredentials(config, (c: Credentials) => {
    const at = c.profiles.findIndex((p) => p.key === current.key);
    if (at < 0) throw new NotWritten("gone");
    if (c.profiles[at].refreshToken !== heldRefreshToken) throw new NotWritten("replaced");
    const profiles = [...c.profiles];
    profiles[at] = change(profiles[at]);
    return { ...c, profiles };
  }, { platform, waitMs: o.credentialsLockWaitMs });
  const notWritten = (e: unknown): Ending => {
    if (!(e instanceof NotWritten)) throw e;
    // Signed out meanwhile: the folder is deleted before the lock is released. Signed in again: leave it all to that.
    return e.reason === "gone" ? end({ exit: 0, outcome: "deleted", code: "signed_out" }) : end({ exit: 6, outcome: "busy" }, note(C22));
  };

  /** A definite refusal (settled detail 25): record it, delete the folder, exit 7. */
  const refusal = async (): Promise<Ending> => {
    try {
      await changeProfile((p) => ({ ...p, refusedAt: now().toISOString(), accessToken: "", refreshToken: "" }));
    } catch (e) {
      return notWritten(e);
    }
    // Busy or insecure still deletes: the next sync is refused again and records it then. A delete that fails is
    // not the person's news: the refusal is, and every later run that skips this profile deletes the folder again.
    await deleteQuietly(dir, o.rm);
    return end({ exit: 7, outcome: "deleted", code: "refused" }, err(C19(current.workspaceName)));
  };

  /** A 403, or the 404 of an archived bound Area (settled detail 24): delete the copy, keep the tokens, back off. */
  const forbidden = async (answer: HttpAnswer, code: "forbidden" | "not_found"): Promise<Ending> => {
    const body = (answer.json ?? {}) as { message?: unknown; error?: unknown };
    const reason = typeof body.message === "string" ? body.message : typeof body.error === "string" ? body.error : String(answer.status);
    // A delete that fails still reports the refusal (round 2). The back-off is written only over a deleted folder, so
    // a copy that stayed keeps its state, and the next due sync gets this answer again and retries the delete.
    const at = now();
    if (await deleteQuietly(dir, o.rm)) await saveState(dir, { etag: null, lastSuccessAt: null, lastAttemptAt: at.toISOString(), failures: state.failures + 1, retryAfterAt: new Date(at.getTime() + SYNC_MAX_BACKOFF_MS).toISOString() }, platform);
    return end({ exit: 7, outcome: "deleted", code }, err(C20(current.workspaceName, clean(reason).slice(0, REASON_MAX_CHARS))));
  };

  /** Settled detail 15. Resolves null when new tokens are stored and in use, otherwise the ending. */
  const refresh = async (): Promise<Ending | null> => {
    refreshed = true;
    if (!sameOrigin(current.tokenEndpoint, current.deployment)) return failure("invalid");
    let answer: HttpAnswer;
    try {
      answer = await request(current.tokenEndpoint, { cliVersion: o.cliVersion, form: { grant_type: "refresh_token", refresh_token: heldRefreshToken, client_id: current.clientId }, timeoutMs: HTTP_TIMEOUT_MS });
    } catch {
      return failure("unreachable");
    }
    const error = (answer.json as { error?: unknown } | undefined)?.error;
    if (answer.status === 200) {
      const tokens = parseTokenAnswer(answer.json, now());
      if (!tokens) return failure("invalid");
      for (let tries = 1; ; tries += 1) {
        let written: Awaited<ReturnType<typeof changeProfile>>;
        try {
          written = await changeProfile((p) => ({ ...p, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, accessExpiresAt: tokens.expiresAt }));
        } catch (e2) {
          return notWritten(e2);
        }
        if (written === "ok") break;
        if (written === "insecure") return end({ exit: 3, outcome: "kept", code: "insecure" }, note(C27(credentialsPath(config))));
        if (tries === CREDENTIALS_WRITE_TRIES) return end({ exit: 6, outcome: "kept", code: "credentials_busy" }, err(C62(logPath(cache))));
      }
      heldRefreshToken = tokens.refreshToken;
      access = tokens.accessToken;
      return null;
    }
    if ((answer.status === 400 || answer.status === 401) && (error === "invalid_grant" || error === "invalid_client")) return refusal();
    if (answer.status === 429 || (answer.status >= 500 && answer.status < 600)) return failure("unreachable");
    return failure("invalid");
  };

  if (!(Date.parse(current.accessExpiresAt) - now().getTime() >= REFRESH_BEFORE_SYNC_MS)) {
    const stop = await refresh();
    if (stop) return stop;
  }

  const route = (cursor: string | null) => {
    const url = new URL("/api/cli/index", current.deployment);
    for (const id of o.repositoryIds ?? []) url.searchParams.append("repositoryId", id);
    if (cursor !== null) url.searchParams.set("cursor", cursor);
    return url.toString();
  };
  const get = (url: string, ifNoneMatch: string | null) =>
    request(url, { cliVersion: o.cliVersion, headers: { Authorization: `Bearer ${access}`, ...(ifNoneMatch ? { "If-None-Match": `"${ifNoneMatch}"` } : {}) }, timeoutMs: o.pageTimeoutMs ?? SYNC_PAGE_TIMEOUT_MS });

  /** One pass over the pages. `sendEtag` sends state.etag on the first page (settled detail 20). */
  const attempt = async (sendEtag: boolean): Promise<Attempt> => {
    const pages: CliIndexPage[] = [];
    let received = 0;
    let cursor: string | null = null;
    const stop = async (ending: Ending | Promise<Ending>): Promise<Attempt> => ({ kind: "end", ending: await ending });
    for (;;) {
      if (now().getTime() - lockedAt > SYNC_DEADLINE_MS) return stop(failure("unreachable"));
      const ifNoneMatch = cursor === null && sendEtag ? state.etag : null;
      const url = route(cursor);
      // Only the request itself is a network failure; an error in what follows is unexpected and is thrown.
      const send = () => get(url, ifNoneMatch).catch(() => null);
      let answer = await send();
      if (answer?.status === 401) {
        // Settled detail 19: refresh once and send the same request again; a 401 after a refresh is a refusal.
        if (refreshed) return stop(refusal());
        const ended = await refresh();
        if (ended) return stop(ended);
        answer = await send();
        if (answer?.status === 401) return stop(refusal());
      }
      if (answer === null) return stop(failure("unreachable"));
      const { status } = answer;
      if (status === 304) return cursor === null && ifNoneMatch !== null ? { kind: "unchanged" } : stop(failure("invalid"));
      if (status === 403) return stop(forbidden(answer, "forbidden"));
      if (status === 404) return (answer.json as { error?: unknown } | undefined)?.error === "not_found" ? stop(forbidden(answer, "not_found")) : stop(failure("invalid"));
      if (status === 409) return cursor === null ? stop(failure("invalid")) : { kind: "changed" };
      if (status === 429 || status === 503) return stop(failure("rate_limited", answer.retryAfter ?? undefined));
      if (status >= 500 && status < 600) return stop(failure("unreachable"));
      if (status !== 200) return stop(failure("invalid"));
      let page: CliIndexPage;
      try {
        page = validateCliIndexPage(answer.json);
      } catch (e) {
        if (e instanceof ValidationError || e instanceof FormatError) return stop(failure("invalid"));
        throw e;
      }
      // Settled detail 18: the pages must belong together and to this profile.
      const fits = page.workspace.id.toLowerCase() === current.workspaceId.toLowerCase()
        && (pages.length === 0 || (page.etag === pages[0].etag && page.bucketCount === pages[0].bucketCount))
        && page.page.offset === received
        && page.decisions.every((d) => refNo(d.ref) !== null);
      if (!fits) return stop(failure("invalid"));
      pages.push(page);
      received += page.decisions.length;
      if (page.page.next === null) return received === page.page.total ? { kind: "pages", pages } : stop(failure("invalid"));
      if (pages.length >= SYNC_MAX_PAGES) return stop(failure("invalid"));
      cursor = page.page.next;
    }
  };

  const unchanged = async (result: Partial<SyncResult>): Promise<Ending> => {
    const at = now().toISOString();
    await save({ lastSuccessAt: at, lastAttemptAt: at, failures: 0, retryAfterAt: null });
    return end({ exit: 0, outcome: "unchanged", ...result }, out(C17(current.workspaceName, copyDate)));
  };

  /**
   * A full download (A5.4). A conditional one sends state.etag on its first page; an unconditional one sends none
   * (GH-912 settled detail 11). `code` names why a changes-only sync fell back to it, for the log line of its success; a
   * failure logs its own code.
   */
  const download = async (conditional: boolean, code?: string): Promise<Ending> => {
    const tag = { delta: false, ...(code ? { code } : {}) };
    let pass = await attempt(conditional && state.etag !== null && copy !== null);
    // A5.4: a 409 on a later page starts again once, without If-None-Match.
    if (pass.kind === "changed") pass = await attempt(false);
    if (pass.kind === "changed") return failure("changed");
    if (pass.kind === "end") return pass.ending;
    if (pass.kind === "unchanged") return unchanged(tag);
    // Settled detail 26: the pages' own ETag, recomputed from their rows, must be the one they carry.
    const recomputed = pagesEtag(pass.pages);
    if (recomputed !== null && recomputed !== pass.pages[0].etag) return failure("invalid");
    const syncedAt = now().toISOString();
    let items: number;
    try {
      items = await writeLocalCopy(dir, pass.pages, { deployment: current.deployment, cliVersion: o.cliVersion, syncedAt, fullSyncedAt: syncedAt, unicodeVersion }, { rename: o.rename, platform });
    } catch (e) {
      if (e instanceof CopyError) return failure("copy_failed", e.code);
      throw e;
    }
    await saveState(dir, { etag: pass.pages[0].etag, lastSuccessAt: syncedAt, lastAttemptAt: syncedAt, failures: 0, retryAfterAt: null }, platform);
    return end({ exit: 0, outcome: "synced", items, syncedAt, ...tag }, out(C16(items, current.workspaceName, dateInWords(syncedAt))));
  };

  /** One POST with the copy's ETag and bucket hashes, and every answer of settled detail 10. */
  const changes = async (etag: string, bucketCount: number, storedHead: string, buckets: string): Promise<Ending> => {
    if (now().getTime() - lockedAt > SYNC_DEADLINE_MS) return failure("unreachable");
    const body = { format: INDEX_FORMAT, repositoryIds: o.repositoryIds ?? [], bucketCount, buckets };
    const send = () => request(new URL("/api/cli/index", current.deployment).toString(), {
      cliVersion: o.cliVersion, headers: { Authorization: `Bearer ${access}`, "If-None-Match": `"${etag}"` }, json: body, timeoutMs: o.pageTimeoutMs ?? SYNC_PAGE_TIMEOUT_MS,
    }).catch(() => null);
    let answer = await send();
    if (answer?.status === 401) {
      // As GET's settled detail 19: refresh once and send the same request again; a 401 after a refresh is a refusal.
      if (refreshed) return refusal();
      const ended = await refresh();
      if (ended) return ended;
      answer = await send();
      if (answer?.status === 401) return refusal();
    }
    if (answer === null) return failure("unreachable");
    const { status } = answer;
    if (status === 304) return unchanged({ delta: true });
    if (status === 400) return download(false, "delta_invalid");
    if (status === 403) return forbidden(answer, "forbidden");
    if (status === 404 && (answer.json as { error?: unknown } | undefined)?.error === "not_found") return forbidden(answer, "not_found");
    // A deployment from before GH-912, or one rolled back: a conditional download keeps its 304s.
    if (status === 404 || status === 405) return download(true, "delta_unsupported");
    if (status === 429 || status === 503) return failure("rate_limited", answer.retryAfter ?? undefined);
    if (status >= 500 && status < 600) return failure("unreachable");
    if (status !== 200) return failure("invalid");
    let delta: CliDeltaPage;
    try {
      const page = validateCliDeltaPage(answer.json);
      if (page.kind === "full") return download(false);
      delta = page;
    } catch (e) {
      if (e instanceof ValidationError || e instanceof FormatError) return download(false, "delta_invalid");
      throw e;
    }
    // Settled details 18 and 26: for this profile, as `fits` checks a page, and for the copy's bucket count.
    const fits = delta.workspace.id.toLowerCase() === current.workspaceId.toLowerCase()
      && delta.bucketCount === bucketCount
      && delta.decisions.every((d) => refNo(d.ref) !== null);
    if (!fits) return download(false, "delta_invalid");
    if (deltaRoute(storedHead, delta) === "workspace_changed") return download(false, "workspace_changed");
    const syncedAt = now().toISOString();
    let counts: DeltaCounts;
    try {
      counts = await applyDelta(dir, delta, { cliVersion: o.cliVersion, syncedAt }, { rename: o.rename, platform });
    } catch (e) {
      if (e instanceof DeltaMismatch) return download(false, "delta_mismatch");
      if (e instanceof CopyError) return failure("copy_failed", e.code);
      throw e;
    }
    await saveState(dir, { etag: delta.etag, lastSuccessAt: syncedAt, lastAttemptAt: syncedAt, failures: 0, retryAfterAt: null }, platform);
    const { added, updated, removed, total } = counts;
    return end(
      { exit: 0, outcome: "synced", items: total, syncedAt, delta: true, added, updated, removed },
      out(changesLine(current.workspaceName, dateInWords(syncedAt), copyDate, counts, total)),
    );
  };

  // GH-912 S8.6 and settled details 11, 12, 26, 34 and 40 to 42: which download this sync makes, in this order. A
  // full_synced_at in the future counts as due, so a wrong clock cannot turn the weekly download off. A copy another
  // CLI version, or a Node with other Unicode tables, wrote is downloaded in full, because applyDelta counts words out
  // with this tokeniser.
  const fullAge = copy?.fullSyncedAt ? now().getTime() - Date.parse(copy.fullSyncedAt) : NaN;
  const otherTokeniser = copy !== null && (copy.cliVersion !== o.cliVersion || copy.unicodeVersion !== unicodeVersion);
  if (copy === null || o.full || !(fullAge >= 0 && fullAge <= FULL_SYNC_INTERVAL_MS) || otherTokeniser) return download(false);
  if (copy.bucketCount === null) return download(true);
  if (state.etag === null || copy.etag === null || copy.head === null) return download(false);
  const own = await copyHashes(dir);
  if (own === null || own.etag !== copy.etag) return download(false, "delta_mismatch");
  return changes(copy.etag, copy.bucketCount, copy.head, own.buckets);
}

/**
 * The repository ids one sync of `profile` sends (GH-854 settled details 30 and 38): at most CLI_INDEX_REPOSITORY_LIMIT,
 * lower-cased and without duplicates, the working folder's own version 3 id first, then the newest the profile's
 * hooks recorded. `setup` sends the same (GH-855 settled detail 11).
 */
export async function syncRepositoryIds(cache: string, profile: Profile, own: string | null): Promise<string[]> {
  const known = await knownRepositories(profileDir(cache, profile.deployment, profile.workspaceId), CLI_INDEX_REPOSITORY_LIMIT);
  return [...new Set([...(own ? [own] : []), ...known].map((id) => id.toLowerCase()))].slice(0, CLI_INDEX_REPOSITORY_LIMIT);
}

/**
 * syncProfile with its `sync` log line, as `precedent sync` writes it for each profile; `setup` calls it too (GH-855
 * settled detail 31). `repositoryIds`, when given, is read inside the same error handling. A profile skipped because it was refused writes no line. An unexpected error prints C-62, writes
 * an `error` line for this profile, and ends in exit 1 (GH-860 settled detail 37), so the caller can go on.
 */
export async function syncAndLog(profile: Profile, o: SyncOptions, repositoryIds?: () => Promise<string[]>): Promise<SyncResult> {
  const platform = o.platform ?? process.platform;
  const log = commandLog(cacheDir(o.env, platform), "sync", o.cliVersion, o.now ?? (() => new Date()), o.env);
  log.profile(profile.key);
  try {
    const r = await syncProfile(profile, repositoryIds ? { ...o, repositoryIds: await repositoryIds() } : o);
    if (!r.skipped) {
      const fields = { ...(r.delta === undefined ? {} : { delta: r.delta }), ...(r.added === undefined ? {} : { added: r.added, updated: r.updated, removed: r.removed }) };
      await log.line(r.outcome, r.code, r.items, fields);
    }
    return r;
  } catch (e) {
    await log.error(o.stderr, errorCode(e));
    return { exit: 1, outcome: "kept", code: errorCode(e) };
  }
}

// ---- the command ----------------------------------------------------------------------------------

/**
 * `precedent sync [--full]`. In a terminal it syncs the profile the working folder's repository resolves to, or else
 * every profile that is not refused, in file order (GH-860 settled detail 5, GH-854 settled detail 7); in the background (PRECEDENT_BACKGROUND=1) only PRECEDENT_SYNC_PROFILE's, printing nothing and exiting 0.
 */
export async function sync(o: SyncOptions): Promise<number> {
  if (!isBackground(o.env)) return run(o, false);
  await run({ ...o, stdout: SILENT, stderr: SILENT }, true);
  return 0;
}

async function run(o: SyncOptions, background: boolean): Promise<number> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const cache = cacheDir(o.env, platform);
  const config = configDir(o.env, platform);
  const newLog = () => commandLog(cache, "sync", o.cliVersion, now, o.env);
  const { colourOn, line } = await import("./style.mjs");
  // Each line keeps its own kind: a refusal (C-13 none, C-23 refused) is red, the C-27 notice is plain.
  const errOn = colourOn(o.stderr, o.env);
  const err = (text: string) => o.stderr.write(`${line("error", text, errOn)}\n`);
  const note = (text: string) => o.stderr.write(`${line("progress", text, errOn)}\n`);

  let profiles: Profile[];
  // GH-854 settled detail 7: the profile and version 3 repository id of the working folder, for a terminal sync.
  let here: { key: string; repositoryId: string | null } | null = null;
  try {
    const read = await readCredentials(config, platform);
    if (read.state === "insecure") {
      note(C27(credentialsPath(config)));
      await newLog().line("kept", "insecure");
      return 3;
    }
    profiles = read.state === "ok" ? read.credentials.profiles : [];
    if (!background && profiles.length > 0) {
      const repo = await resolveRepository(o.cwd ?? process.cwd(), profiles, cache);
      repo.copy?.close();
      if (repo.profile) {
        // A5.1: inside a repository that resolves to a profile, only that profile.
        here = { key: repo.profile.key, repositoryId: repo.repositoryId };
        profiles = [repo.profile];
      }
    }
  } catch (e) {
    await newLog().error(o.stderr, errorCode(e));
    return 1;
  }

  /**
   * Settled details 30 and 38: at most CLI_INDEX_REPOSITORY_LIMIT ids, lower-cased and without duplicates: the working
   * folder's own id first, and only for the profile it resolves to, then the newest the profile's hooks recorded.
   */
  const repositoryIds = (p: Profile) => syncRepositoryIds(cache, p, here?.key === p.key ? here.repositoryId : null);

  if (background) {
    const key = o.env.PRECEDENT_SYNC_PROFILE;
    const named = profiles.filter((p) => p.key === key);
    for (const p of named) if (p.refusedAt !== null) await removeRefusedCopy(p, { config, cache, platform, rm: o.rm });
    profiles = named.filter((p) => p.refusedAt === null);
    if (profiles.length === 0) {
      await newLog().line("kept", "no_profile");
      return 0;
    }
  } else if (profiles.length === 0) {
    err(C13_NONE);
    await newLog().line("kept", "no_profile");
    return 3;
  }

  let exit: number | null = null;
  let synced = 0;
  for (const p of profiles) {
    if (p.refusedAt !== null) {
      // Settled details 7 and 37: not synced, no log line of its own. Its folder is deleted again (round 1 ruling).
      err(C23_REFUSED(p.workspaceName, deploymentHost(p.deployment)));
      await removeRefusedCopy(p, { config, cache, platform, rm: o.rm });
      continue;
    }
    const r = await syncAndLog(p, o, () => repositoryIds(p));
    if (r.skipped) continue;
    synced += 1;
    if (exit === null && r.exit !== 0) exit = r.exit;
  }
  if (synced === 0) {
    // Settled detail 7: a background run whose profile turned out refused logs no_profile, as one refused at the start.
    await newLog().line("kept", background ? "no_profile" : "refused");
    return 7;
  }
  return exit ?? 0;
}
