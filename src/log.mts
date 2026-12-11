// The local log (A10.8): one JSON line per command run, appended to <cache>/log.jsonl. It never carries tokens, prompts,
// paths, refs, titles or names; `profile` is a short hash of the profile key.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { C62 } from "./copy.mjs";
import { CredentialsError } from "./credentials.mjs";
import { LOG_MAX_BYTES } from "./limits.mjs";
import { logPath, type Env } from "./paths.mjs";
import type { Output } from "./terminal.mjs";

/** GH-990 / GH-991: the server search outcome logged on every prompt hook run that got past the profile check. */
export type PromptServer = "ok" | "late" | "failed" | "refused" | "rate_limited" | "unavailable" | "skipped_late" | "skipped_token" | "skipped_none" | "skipped_off";

export type LogLine = {
  t: string;
  cmd: string;
  ms: number;
  outcome: string;
  cliVersion: string;
  profile?: string;
  /** A short machine word, for `failed` and `error`, and `revoke_failed` on `signed_out` (settled detail 42). Never an error message. */
  code?: string;
  /**
   * The number of rows in the local copy's `decisions` table on `synced` lines (GH-860 settled detail 27), and the
   * number of decision lines a hook printed on `hooks run` lines (GH-854 settled detail 37).
   */
  items?: number;
  /**
   * `hooks run`: the moment, the assistant (`unknown` for any other value) and the length of the text printed.
   * `hooks on` and `hooks off` carry `assistant` too (GH-855 settled detail 22).
   */
  moment?: string;
  assistant?: string;
  chars?: number;
  /** `hooks run` at the prompt moment: how many words the prompt's search corrected, 0 when none or no search ran (GH-911). */
  corrected?: number;
  /**
   * `hooks run` at the prompt moment: how many of the matches it kept for printing were found only through search
   * hints, 0 when none or no search ran (GH-916 settled detail 12). A count only: never a hint, word or ref.
   */
  hintOnly?: number;
  /**
   * `hooks run` on a session or prompt line that wrote a usage line (GH-1071): the Rules for every file this run
   * printed, and how many of them the session still waits for. Counts only: never a Rule's ref, title or text.
   */
  rules?: number;
  rulesWaiting?: number;
  /** GH-990: server search outcome and counts on a prompt hook run. Counts and scores only: never prompt text or refs. */
  server?: PromptServer;
  serverMs?: number;
  serverRows?: number;
  semanticShown?: number;
  semanticMissing?: number;
  topSimilarity?: number;
  serverUnavailable?: string;
  /**
   * `sync`, on `synced` and `unchanged` lines (GH-912 settled details 16, 27 and 34): true when the copy was synced by
   * changes or a POST answered 304, false for every full download. The three counts are on a delta's `synced` line only.
   */
  delta?: boolean;
  added?: number;
  updated?: number;
  removed?: number;
};

/** The fields a `sync` line adds after `items` (GH-912). */
export type SyncFields = Pick<LogLine, "delta" | "added" | "updated" | "removed">;

/** A10.8's `profile`: the first 12 hex characters of the SHA-256 of the profile key. */
export function profileTag(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

/** Appends one line, rotating the file to log.1.jsonl past LOG_MAX_BYTES. Failures are ignored: the log never stops a command. */
export async function appendLog(cache: string, line: LogLine): Promise<void> {
  try {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const file = logPath(cache);
    const size = await stat(file).then((s) => s.size, () => 0);
    if (size > LOG_MAX_BYTES) await rename(file, join(cache, "log.1.jsonl"));
    await appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // Ignored, as A10.8 says.
  }
}

/**
 * appendLog with synchronous calls, for the line a hook's timer writes just before process.exit (GH-854 settled
 * details 24 and 38), which an asynchronous append would lose.
 */
export function appendLogSync(cache: string, line: LogLine): void {
  try {
    mkdirSync(cache, { recursive: true, mode: 0o700 });
    const file = logPath(cache);
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      size = 0;
    }
    if (size > LOG_MAX_BYTES) renameSync(file, join(cache, "log.1.jsonl"));
    appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    // Ignored, as A10.8 says.
  }
}

/** The parsed lines of log.jsonl, skipping any that are not JSON objects. */
export async function readLog(cache: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(logPath(cache), "utf8").catch(() => "");
  return text.split("\n").flatMap((raw) => {
    if (!raw.trim()) return [];
    try {
      const value = JSON.parse(raw);
      return value && typeof value === "object" && !Array.isArray(value) ? [value] : [];
    } catch {
      return [];
    }
  });
}

/**
 * The log of one command run: every line carries the command, the time since the run started and the CLI version, and,
 * once the profile key is known, its tag (settled detail 18).
 */
export function commandLog(cache: string, cmd: string, cliVersion: string, now: () => Date, env: Env = {}) {
  const started = performance.now();
  let profile: string | undefined;
  const line = (outcome: string, code?: string, items?: number, extra: Pick<LogLine, "assistant"> & SyncFields = {}) =>
    appendLog(cache, { t: now().toISOString(), cmd, ms: Math.round(performance.now() - started), outcome, cliVersion, ...(profile ? { profile } : {}), ...(code ? { code } : {}), ...(items === undefined ? {} : { items }), ...extra });
  return {
    /** Every later line carries this profile's tag. */
    profile(key: string) {
      profile = profileTag(key);
    },
    line,
    /** An unexpected failure: C-62 to stderr, red on a terminal, and an `error` line with a short code. */
    async error(stderr: Output, code: string) {
      // Loaded only when a failure prints, so `hooks run`'s import graph never reaches style.mts.
      const style = await import("./style.mjs");
      stderr.write(`${style.line("error", C62(logPath(cache)), style.colourOn(stderr, env))}\n`);
      await line("error", code);
    },
  };
}

export type CommandLog = ReturnType<typeof commandLog>;

/**
 * The `code` of an `error` line: a short machine word, never a message (A10.8). A file system or network error gives
 * its errno code, such as ENOSPC or EACCES, so the log tells a full disk from a permission problem.
 */
export function errorCode(error: unknown): string {
  if (error instanceof CredentialsError) return "credentials";
  const errno = (error as { code?: unknown } | null)?.code;
  return typeof errno === "string" && /^E[A-Z0-9]{1,15}$/.test(errno) ? errno : "unexpected";
}
