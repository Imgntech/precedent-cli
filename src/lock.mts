// A lock folder (A5.2): `mkdir` succeeds for one process only, and `owner` records who holds it, so a lock left behind by
// a process that crashed or hung can be broken. Used for the credentials lock and the sync lock.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type LockOptions = {
  pollMs: number;
  waitMs: number;
  staleMs: number;
  /** Called once, just before the first sleep of a call that did not get the lock at once (GH-860 settled detail 13). */
  onWait?: () => void;
};
export type Release = () => Promise<void>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Takes the lock, waiting up to `waitMs`. Returns the release function, or null when another holder kept it. */
export async function acquireLock(dir: string, options: LockOptions): Promise<Release | null> {
  const deadline = Date.now() + options.waitMs;
  let waited = false;
  for (;;) {
    let owner = await tryTake(dir);
    if (!owner) {
      const seen = await readOwner(dir);
      if (await isStale(dir, seen, options.staleMs)) {
        await breakStale(dir, seen, options.staleMs);
        owner = await tryTake(dir);
      }
    }
    if (owner) return releaser(dir, owner);
    const left = deadline - Date.now();
    if (left <= 0) return null;
    if (!waited) {
      waited = true;
      options.onWait?.();
    }
    await sleep(Math.min(options.pollMs, left));
  }
}

async function tryTake(dir: string): Promise<string | null> {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw err;
  }
  const owner = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  try {
    await writeFile(join(dir, "owner"), owner, { mode: 0o600, flag: "wx" });
  } catch (err) {
    // The folder went, or gained an owner, before ours was written: not taken. Keep polling, and leave it alone.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EEXIST") return null;
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  return owner;
}

async function readOwner(dir: string): Promise<string | null> {
  return readFile(join(dir, "owner"), "utf8").catch(() => null);
}

/**
 * Removes a lock judged stale with `rm -r` (A5.2). Breaking is serialised by a second folder, `<lock>.break`, taken
 * with `mkdir`: the breaker reads the lock again and removes it only if it is still the same stale lock. Without this,
 * a process that judged the old lock stale could remove the new lock another process had just taken.
 */
export async function breakStale(dir: string, seen: string | null, staleMs: number): Promise<void> {
  const breaker = `${dir}.break`;
  try {
    await mkdir(breaker, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    // Another process is breaking it now. A breaker left by a process that crashed mid-break is cleared once it is old.
    await clearOldBreaker(breaker, staleMs);
    return;
  }
  try {
    const current = await readOwner(dir);
    if (current === seen && (await isStale(dir, current, staleMs))) await rm(dir, { recursive: true, force: true });
  } finally {
    await rm(breaker, { recursive: true, force: true });
  }
}

/**
 * Clears a breaker older than `staleMs` without the gap between a `stat` and an `rm`, in which another process could
 * replace the old breaker with its own (GH-860 settled detail 13): the breaker is renamed aside first, checked again
 * there, and put back if it turns out to be a new one.
 */
async function clearOldBreaker(breaker: string, staleMs: number): Promise<void> {
  const old = (info: { mtimeMs: number } | null) => info !== null && Date.now() - info.mtimeMs > staleMs;
  if (!old(await stat(breaker).catch(() => null))) return;
  const aside = `${breaker}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    await rename(breaker, aside);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (old(await stat(aside).catch(() => null))) {
    await rm(aside, { recursive: true, force: true });
    return;
  }
  await rename(aside, breaker).catch(() => rm(aside, { recursive: true, force: true }));
}

/** True when the lock folder exists and is not stale by the rule `acquireLock` breaks it by (GH-860 settled detail 13). */
export async function lockHeld(dir: string, staleMs: number): Promise<boolean> {
  if (!(await stat(dir).then(() => true, () => false))) return false;
  return !(await isStale(dir, await readOwner(dir), staleMs));
}

/** Stale when its owner started more than `staleMs` ago or its process is gone. With no readable owner, the folder's age decides. */
async function isStale(dir: string, seen: string | null, staleMs: number): Promise<boolean> {
  let owner: { pid?: unknown; startedAt?: unknown } | null = null;
  try {
    owner = seen === null ? null : JSON.parse(seen);
  } catch {
    owner = null;
  }
  if (owner && Number.isInteger(owner.pid) && typeof owner.startedAt === "string") {
    const started = Date.parse(owner.startedAt);
    if (!Number.isFinite(started) || Date.now() - started > staleMs) return true;
    try {
      process.kill(owner.pid as number, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  // The holder may be between its mkdir and writing owner.
  const info = await stat(dir).catch(() => null);
  return info !== null && Date.now() - info.mtimeMs > staleMs;
}

function releaser(dir: string, owner: string): Release {
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    // Remove only our own lock: if it was broken as stale and taken by another process, leave theirs.
    if ((await readOwner(dir)) === owner) await rm(dir, { recursive: true, force: true });
  };
}
