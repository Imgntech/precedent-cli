// precedent hooks on and hooks off (A11, as GH-855's settled details change it, and as GH-1049 follows setup's scope).
// Precedent's entries go in the file the installation record names for each assistant: the person's own Claude Code
// and Codex settings in user scope, or the repository's own `.claude/settings.local.json` or `.codex/hooks.json` in
// project scope. They are written straight away, without a question or a terminal, and are recognised by their command
// shape (A11.3), so that hooks off never removes another tool's hooks. A repository's other settings files are only
// read, to report an older reminder (A11.6), and never written.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ASSISTANTS, ASSISTANT_NAME, configFolder, foundAssistants, hookPluginPath, isAssistant, settingsPath, type Assistant, type Scope } from "./assistants.mjs";
import {
  C25_ON, C26, C36, C39, C40, C40_NONE, C62, C63D, C63E, C63F, C63I, C66, C80, C81, C81_FILE, C82, C108, C110,
  HOOK_STATUS_MESSAGE,
} from "./copy.mjs";
import { readInstallation, writeInstallation, type AssistantRecord, type Installation } from "./installation.mjs";
import { HOOK_TIMEOUT_S, GIT_CHECK_TIMEOUT_MS, PROJECT_SETTINGS_MAX_BYTES, SETTINGS_WRITE_TRIES, TEMP_NAME_TRIES } from "./limits.mjs";
import { commandLog, errorCode } from "./log.mjs";
import { cacheDir, configDir, homeDir, logPath, type Env } from "./paths.mjs";
import { hookPlugin, pluginKind, pluginPaths } from "./plugin.mjs";
import { findProjectFile, realPath } from "./repository.mjs";
import { shimPath } from "./self.mjs";
import { colourOn, line as styleLine, type LineKind } from "./style.mjs";
import { type Output } from "./terminal.mjs";
import { sha256, writeFileAtomic } from "./write-file.mjs";

// GH-1002: the assistant differences moved to `assistants.mts`; these four are re-exported so `setup.mts` and
// `status.mts` keep their imports. GH-1049: `settingsPath` moved there too, so `hookSettingsPath` can build on it.
export type { Assistant };
export { ASSISTANTS, ASSISTANT_NAME, configFolder, settingsPath };

const isDirectory = (path: string) => stat(path).then((s) => s.isDirectory(), () => false);

// ---- GH-1003: OpenCode's hook is a plugin file, not a settings file ------------------------------

/** The recorded OpenCode entry and the record it belongs to, or null when there is none. */
async function opencodeRecord(env: Env, platform: NodeJS.Platform): Promise<{ config: string; record: Installation; entry: AssistantRecord } | null> {
  const config = configDir(env, platform);
  const read = await readInstallation(config, env);
  if (read.state !== "ok") return null;
  const entry = read.record.assistants["opencode"];
  return entry ? { config, record: read.record, entry } : null;
}

/** The hook plugin's path: the recorded one, or the one derived from the entry's scope and root. */
const opencodeHookPath = (env: Env, entry: AssistantRecord): string =>
  entry.plugins?.hook?.path ?? hookPluginPath("opencode", env, entry.root ?? "", entry.scope);

type PluginFile = { state: "missing" } | { state: "current"; hash: string } | { state: "differs"; hash: string } | { state: "refused"; message: string };

/** The hook plugin on disk, checked for the marker before anything is read from it (GH-1003 settled 11 and 12). */
async function opencodeHookFile(path: string, bytes: Buffer): Promise<PluginFile> {
  const info = await lstat(path).catch(() => null);
  if (!info) return { state: "missing" };
  if (info.isSymbolicLink()) return { state: "refused", message: C81(path) };
  if (info.isDirectory() || !info.isFile()) return { state: "refused", message: C81_FILE(path) };
  const text = await readFile(path, "utf8");
  if (pluginKind(text) !== "hook") return { state: "refused", message: C80(path) };
  const hash = sha256(Buffer.from(text, "utf8"));
  return hash === sha256(bytes) ? { state: "current", hash } : { state: "differs", hash };
}

/** Writes the hook plugin over an existing file, refusing one whose bytes are not the record's (GH-1003 decision 9). */
async function writeOpencodeHook(path: string, bytes: Buffer, file: PluginFile, recordedHash: string | null): Promise<{ ok: true } | { ok: false; message: string }> {
  if (file.state === "refused") return { ok: false, message: file.message };
  if (recordedHash !== null && file.state === "differs" && file.hash !== recordedHash) return { ok: false, message: C82(path) };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const expected = file.state === "missing" ? undefined : file.hash;
  const written = await writeFileAtomic(path, bytes, expected !== undefined ? { expectedHash: expected } : {});
  if (!written.ok) return { ok: false, message: refusalText(written.refusal, path) };
  return { ok: true };
}

/** The message for a refused plugin write, one per kind, as `installation.mts` writes it. */
function refusalText(refusal: "symlink" | "directory" | "other" | "parent" | "changed", path: string): string {
  if (refusal === "changed") return C82(path);
  if (refusal === "symlink") return C81(path);
  return C81_FILE(path);
}

// ---- the entries (A11.2) -------------------------------------------------------------------------

type Moment = "session" | "prompt" | "file";
type EventEntry = { event: string; moment: Moment; matcher?: string };

/** Each assistant's events in the order they are written, and in which `status` lists them (settled detail 41). */
const EVENTS: Record<Assistant, EventEntry[]> = {
  "claude-code": [
    { event: "SessionStart", moment: "session" },
    { event: "UserPromptSubmit", moment: "prompt" },
    { event: "PreToolUse", moment: "file", matcher: "Read|Edit|Write" },
  ],
  // Settled detail 21: checked against codex-rs at rust-v0.165.0, which accepts every key and event written here.
  codex: [
    { event: "SessionStart", moment: "session" },
    { event: "UserPromptSubmit", moment: "prompt" },
    { event: "PreToolUse", moment: "file", matcher: "apply_patch" },
    { event: "PostCompact", moment: "session" },
  ],
  // GH-1003: OpenCode's hook is a plugin, not a JSON handler, so it has no events here; `hookStates` reports its own.
  opencode: [],
  // GH-1087: Antigravity uses top-level named hooks with flat SessionStart and PreInvocation handler arrays.
  antigravity: [
    { event: "SessionStart", moment: "session" },
    { event: "PreInvocation", moment: "prompt" },
  ],
};
const EVENT_ORDER = ["SessionStart", "UserPromptSubmit", "PreInvocation", "PreToolUse", "PostCompact"];

/** POSIX single quoting, as shellQuote in src/lib/agent-setup.ts: each `'` becomes `'\''`. */
const posixQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** A Windows absolute path (`C:\`, `C:/`, or UNC `\\server`). */
const WINDOWS_ABS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;
/** Characters refused in Windows `cmd /c` double-quoted Antigravity hook paths (shared by writer and recogniser). */
const WINDOWS_UNSAFE_PATH = /["&|<>()^%`;\r\n]/;
const isSafeWindowsPath = (p: string) => WINDOWS_ABS_PATH.test(p) && !WINDOWS_UNSAFE_PATH.test(p) && !p.endsWith("\\");
const WINDOWS_ANTIGRAVITY_CMD = /^"([^"]+)" --disable-warning=ExperimentalWarning "([^"]+)" hooks run (session|prompt) --assistant antigravity$/;

/** One handler of A11.2. Claude Code's runs `node` directly with `args`, no shell; Codex's and Antigravity's go through the shell. */
function handler(assistant: Assistant, moment: Moment, node: string, cli: string, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  if (assistant === "claude-code") {
    // Ruling 4: statusMessage is the last key (settled detail 20).
    return { type: "command", command: node, args: ["--disable-warning=ExperimentalWarning", cli, "hooks", "run", moment, "--assistant", "claude-code"], timeout: HOOK_TIMEOUT_S, statusMessage: HOOK_STATUS_MESSAGE };
  }
  if (assistant === "antigravity") {
    const rest = `hooks run ${moment} --assistant antigravity`;
    if (platform === "win32") {
      if (!isSafeWindowsPath(node) || !isSafeWindowsPath(cli)) {
        throw new Error("unsafe_windows_hook_path");
      }
      return { type: "command", command: `"${node}" --disable-warning=ExperimentalWarning "${cli}" ${rest}`, timeout: HOOK_TIMEOUT_S };
    }
    return {
      type: "command",
      command: `${posixQuote(node)} --disable-warning=ExperimentalWarning ${posixQuote(cli)} ${rest}`,
      timeout: HOOK_TIMEOUT_S,
    };
  }
  const rest = `hooks run ${moment} --assistant codex`;
  return {
    type: "command",
    command: `${posixQuote(node)} --disable-warning=ExperimentalWarning ${posixQuote(cli)} ${rest}`,
    commandWindows: `"${node}" --disable-warning=ExperimentalWarning "${cli}" ${rest}`,
    timeout: HOOK_TIMEOUT_S,
  };
}

type Json = Record<string, unknown>;
type Group = Json & { hooks: unknown[] };

const isPlainObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const lastSegment = (path: string) => path.split(/[\\/]/).pop() ?? "";
const MOMENTS: readonly Moment[] = ["session", "prompt", "file"];
/** A POSIX absolute path, or a Windows one (`C:\` or `C:/`, or `\\server`). */
const isAbsolutePath = (p: unknown): p is string => typeof p === "string" && (p.startsWith("/") || WINDOWS_ABS_PATH.test(p));

/**
 * Parses an Antigravity hook command into words: accepts either the exact Windows double-quoted shape `handler()`
 * writes (validating both paths with `isSafeWindowsPath`, so writer and recogniser cannot diverge) or POSIX `shellWords`
 * (POSIX absolute paths only, so Windows paths cannot bypass `isSafeWindowsPath`).
 */
function antigravityCommandWords(command: string): string[] | null {
  if (/[\r\n]/.test(command)) return null;
  const win = WINDOWS_ANTIGRAVITY_CMD.exec(command);
  if (win && (WINDOWS_ABS_PATH.test(win[1]) || WINDOWS_ABS_PATH.test(win[2]))) {
    const [, node, cli, moment] = win;
    if (!isSafeWindowsPath(node) || !isSafeWindowsPath(cli)) return null;
    return [node, "--disable-warning=ExperimentalWarning", cli, "hooks", "run", moment, "--assistant", "antigravity"];
  }
  const words = shellWords(command);
  if (!words || !words[0]?.startsWith("/") || !words[2]?.startsWith("/")) return null;
  return words;
}

/**
 * A11.3, as the round 2 ruling tightens it (the ticket's Security line): a handler is Precedent's only when its command
 * is exactly what `handler()` writes for this assistant and some moment, with the node path and the CLI path as the
 * only free values. Both must be absolute, and the CLI's basename must be exactly precedent.mjs. Claude Code: `command`
 * is the node path and `args` is the list `handler()` writes. Codex: `command`, read with shellWords (which refuses any
 * unquoted shell operator), is the words `handler()` writes; `commandWindows` plays no part. Other keys are not
 * compared here: upToDate does that (settled detail 17).
 */
export function isPrecedentHandler(assistant: Assistant, h: unknown): boolean {
  if (!isPlainObject(h)) return false;
  if (assistant === "antigravity") {
    if (h.type !== undefined && h.type !== "command") return false;
    const words = typeof h.command === "string" ? antigravityCommandWords(h.command) : null;
    if (!words) return false;
    const [node, , cli] = words;
    if (!isAbsolutePath(node) || !isAbsolutePath(cli) || lastSegment(cli) !== "precedent.mjs") return false;
    const allowed: readonly Moment[] = ["session", "prompt"];
    return allowed.some((m) => isDeepStrictEqual(words, [node, "--disable-warning=ExperimentalWarning", cli, "hooks", "run", m, "--assistant", "antigravity"]));
  }
  if (h.type !== "command") return false;
  let node: unknown;
  let cli: unknown;
  let actual: unknown;
  let wanted: (moment: Moment) => unknown;
  if (assistant === "codex") {
    const words = typeof h.command === "string" ? shellWords(h.command) : null;
    if (!words) return false;
    [node, , cli] = words;
    actual = words;
    wanted = (m) => shellWords(String(handler("codex", m, String(node), String(cli)).command));
  } else {
    if (!Array.isArray(h.args)) return false;
    node = h.command;
    cli = h.args[1];
    actual = h.args;
    wanted = (m) => handler("claude-code", m, String(node), String(cli)).args;
  }
  if (!isAbsolutePath(node) || !isAbsolutePath(cli) || lastSegment(cli) !== "precedent.mjs") return false;
  return MOMENTS.some((m) => isDeepStrictEqual(actual, wanted(m)));
}

/**
 * Settled details 18 and 41: a settings file is usable when it is a plain object matching its assistant's schema.
 * Antigravity uses top-level named hooks (`precedent: { SessionStart: [...], PreInvocation: [...] }`); Claude Code and
 * Codex wrap groups under `hooks`.
 */
function usableFor(assistant: Assistant, v: unknown): v is Json {
  if (!isPlainObject(v)) return false;
  if (assistant === "antigravity") {
    if (!Object.hasOwn(v, "precedent")) return true;
    if (!isPlainObject(v.precedent)) return false;
    return Object.values(v.precedent).every((list) => Array.isArray(list));
  }
  if (!Object.hasOwn(v, "hooks")) return true;
  if (!isPlainObject(v.hooks)) return false;
  return Object.values(v.hooks).every((groups) => Array.isArray(groups) && groups.every((g) => isPlainObject(g) && Array.isArray(g.hooks)));
}

const hooksOf = (v: Json) => (Object.hasOwn(v, "hooks") ? (v.hooks as Record<string, Group[]>) : {});
/** Builds objects with Object.fromEntries, so a key such as `__proto__` from the file stays an ordinary key. */
const replaceKey = (v: Json, key: string, value: unknown): Json => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === key ? value : x]));

/**
 * Removes every Precedent handler (A11.4 step 2). Only a group or an event that this emptied is dropped, and the
 * `hooks` (or Antigravity `precedent`) key only when this emptied it (settled details 33 and 41). Untouched content keeps its key order.
 */
function withoutPrecedent(assistant: Assistant, v: Json): { value: Json; removed: number } {
  if (assistant === "antigravity") {
    const entry = Object.hasOwn(v, "precedent") && isPlainObject(v.precedent) ? v.precedent : null;
    if (!entry) return { value: v, removed: 0 };
    let removed = 0;
    const events: [string, unknown][] = [];
    for (const [event, list] of Object.entries(entry)) {
      if (!Array.isArray(list)) {
        events.push([event, list]);
        continue;
      }
      const kept = list.filter((h) => !isPrecedentHandler("antigravity", h));
      if (kept.length === list.length) {
        events.push([event, list]);
        continue;
      }
      removed += list.length - kept.length;
      if (kept.length > 0) events.push([event, kept]);
    }
    if (removed === 0) return { value: v, removed };
    if (events.length === 0) return { value: Object.fromEntries(Object.entries(v).filter(([k]) => k !== "precedent")), removed };
    return { value: replaceKey(v, "precedent", Object.fromEntries(events)), removed };
  }
  let removed = 0;
  const events: [string, Group[]][] = [];
  for (const [event, groups] of Object.entries(hooksOf(v))) {
    const kept: Group[] = [];
    let touched = false;
    for (const g of groups) {
      const handlers = g.hooks.filter((h) => !isPrecedentHandler(assistant, h));
      if (handlers.length === g.hooks.length) {
        kept.push(g);
        continue;
      }
      removed += g.hooks.length - handlers.length;
      touched = true;
      if (handlers.length > 0) kept.push(replaceKey(g, "hooks", handlers) as Group);
    }
    if (!(touched && kept.length === 0)) events.push([event, kept]);
  }
  if (removed === 0) return { value: v, removed };
  if (events.length === 0) return { value: Object.fromEntries(Object.entries(v).filter(([k]) => k !== "hooks")), removed };
  return { value: replaceKey(v, "hooks", Object.fromEntries(events)), removed };
}

/** A11.4 step 3: one group per event, appended to the event's list, or a new event at the end. */
function withPrecedent(assistant: Assistant, v: Json, node: string, cli: string, platform: NodeJS.Platform = process.platform): Json {
  if (assistant === "antigravity") {
    const existing = Object.hasOwn(v, "precedent") && isPlainObject(v.precedent) ? v.precedent : {};
    const events = Object.entries(existing).map(([k, x]): [string, unknown] => [k, x]);
    for (const { event, moment } of EVENTS.antigravity) {
      const entry = handler("antigravity", moment, node, cli, platform);
      const at = events.findIndex(([e]) => e === event);
      if (at >= 0 && Array.isArray(events[at][1])) events[at] = [event, [...(events[at][1] as unknown[]), entry]];
      else events.push([event, [entry]]);
    }
    const next = Object.fromEntries(events);
    return Object.hasOwn(v, "precedent") ? replaceKey(v, "precedent", next) : Object.fromEntries([...Object.entries(v), ["precedent", next]]);
  }
  const events = Object.entries(hooksOf(v));
  for (const { event, moment, matcher } of EVENTS[assistant]) {
    const group = { ...(matcher ? { matcher } : {}), hooks: [handler(assistant, moment, node, cli, platform)] };
    const at = events.findIndex(([e]) => e === event);
    if (at >= 0) events[at] = [event, [...events[at][1], group]];
    else events.push([event, [group]]);
  }
  const hooks = Object.fromEntries(events);
  return Object.hasOwn(v, "hooks") ? replaceKey(v, "hooks", hooks) : Object.fromEntries([...Object.entries(v), ["hooks", hooks]]);
}

type Found = { event: string; group: Group; handler: Json };

/**
 * Every Precedent handler in the file's well-formed groups. A malformed event or group is skipped, so `status` and
 * C-41 see the handlers of a file that writing refuses (round 1 ruling on settled detail 37).
 */
function precedentHandlers(assistant: Assistant, v: unknown): Found[] {
  const found: Found[] = [];
  if (assistant === "antigravity") {
    const entry = isPlainObject(v) && Object.hasOwn(v, "precedent") && isPlainObject(v.precedent) ? v.precedent : undefined;
    if (!entry) return found;
    for (const [event, list] of Object.entries(entry)) {
      if (!Array.isArray(list)) continue;
      for (const h of list) if (isPrecedentHandler("antigravity", h)) found.push({ event, group: { hooks: list }, handler: h as Json });
    }
    return found;
  }
  const hooks = isPlainObject(v) ? v.hooks : undefined;
  if (!isPlainObject(hooks)) return found;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      for (const h of group.hooks) if (isPrecedentHandler(assistant, h)) found.push({ event, group: group as Group, handler: h as Json });
    }
  }
  return found;
}

/**
 * Settled details 17 and 41: up to date when each event has exactly one Precedent handler, equal key for key and value
 * for value to the one hooks on would write, in a group with A11.2's matcher (none where it gives none), and there is
 * no other Precedent handler anywhere. Formatting and where the groups sit do not matter.
 */
function upToDate(assistant: Assistant, v: Json, node: string, cli: string, platform: NodeJS.Platform = process.platform): boolean {
  const found = precedentHandlers(assistant, v);
  const wanted = EVENTS[assistant];
  if (found.length !== wanted.length) return false;
  return wanted.every(({ event, moment, matcher }) => {
    const here = found.filter((f) => f.event === event);
    if (here.length !== 1) return false;
    const { group, handler: h } = here[0];
    if (assistant === "antigravity") return isDeepStrictEqual(h, handler(assistant, moment, node, cli, platform));
    const matches = matcher === undefined ? !Object.hasOwn(group, "matcher") : group.matcher === matcher;
    return matches && isDeepStrictEqual(h, handler(assistant, moment, node, cli, platform));
  });
}

// ---- reading and writing the file ----------------------------------------------------------------

/** A usable settings file. `real` is the file a write goes to; `bytes` and `mode` are null when it does not exist yet. */
type Settings = { value: Json; real: string; bytes: Buffer | null; mode: number | null };

const exists = (path: string) => lstat(path).then(() => true, () => false);

/** The file's bytes now, or null when it is gone. */
async function currentBytes(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Reads a settings file through its links (settled detail 18). A missing file counts as `{}`. Null means unusable
 * (C-39): not JSON, the wrong shape, not a regular file, or a link to a file that does not exist (settled detail 33).
 */
async function readSettings(given: string, assistant: Assistant): Promise<Settings | null> {
  if (assistant === "antigravity") {
    const info = await lstat(given).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? null : Promise.reject(err)));
    if (!info) return { value: {}, real: resolve(given), bytes: null, mode: null };
    if (info.isSymbolicLink() || !info.isFile()) return null;
  }
  let real: string;
  try {
    real = await realpath(given);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    if (await exists(given)) return null;
    return { value: {}, real: resolve(given), bytes: null, mode: null };
  }
  const s = await stat(real);
  if (!s.isFile()) return null;
  const bytes = await readFile(real);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  return usableFor(assistant, value) ? { value, real, bytes, mode: s.mode & 0o777 } : null;
}

/**
 * Creates a file with `wx` and the given mode (set again after the umask), writes it and syncs it to disk. A file this
 * call created and could not finish is removed; a name that was already taken (EEXIST) is never touched.
 */
async function writeNew(path: string, data: string | Buffer, mode: number): Promise<void> {
  const handle = await open(path, "wx", mode);
  try {
    await handle.chmod(mode);
    await handle.writeFile(data);
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    throw err;
  }
  await handle.close();
}

/** A new, complete file at `<prefix>.<pid>.<8 hex>.tmp`; a random name that is taken is replaced by another. */
async function writeTemporary(prefix: string, data: string | Buffer, mode: number): Promise<string> {
  for (let tries = 1; ; tries += 1) {
    const tmp = `${prefix}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeNew(tmp, data, mode);
      return tmp;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || tries >= TEMP_NAME_TRIES) throw err;
    }
  }
}

/**
 * Settled details 19 and 41: `<file>.precedent.bak`, only when there is none yet. It is written complete and synced
 * under a temporary name, then linked into place, which fails with EEXIST when a backup (or a link) is already there:
 * that one is left alone. So a write that fails or is killed partway never leaves a short backup (round 1 finding 1).
 */
async function writeBackup(given: string, s: Settings): Promise<void> {
  if (s.bytes === null || s.mode === null) return;
  const backup = `${given}.precedent.bak`;
  const tmp = await writeTemporary(backup, s.bytes, s.mode);
  try {
    await link(tmp, backup);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    await rm(tmp, { force: true });
  }
}

type Commit = "written" | "nothing" | "unusable" | "changed";
type CommitOptions = { backup: boolean; beforeRename?: (attempt: number) => void | Promise<void> };

/**
 * Writes `change(value)` over the file (settled details 18 and 33): backup first, then a temporary file and a rename.
 * Just before the rename the file is read again; if another program changed it, the step starts again from the new
 * contents, at most SETTINGS_WRITE_TRIES times in all. `change` returns null when there is nothing to change.
 */
async function commit(given: string, assistant: Assistant, first: Settings, change: (v: Json) => Json | null, o: CommitOptions): Promise<Commit> {
  let current: Settings | null = first;
  for (let attempt = 1; attempt <= SETTINGS_WRITE_TRIES; attempt += 1) {
    if (attempt > 1) current = await readSettings(given, assistant);
    if (!current) return "unusable";
    const next = change(current.value);
    if (next === null) return "nothing";
    if (o.backup) await writeBackup(given, current);
    // Settled details 16 and 33: a missing config folder is created only now, after the yes.
    if (current.bytes === null) await mkdir(dirname(current.real), { recursive: true, mode: 0o700 });
    const tmp = await writeTemporary(`${current.real}.precedent`, `${JSON.stringify(next, null, 2)}\n`, current.mode ?? 0o600);
    try {
      await o.beforeRename?.(attempt);
      const now = await currentBytes(current.real);
      const same = now === null || current.bytes === null ? now === current.bytes : now.equals(current.bytes);
      if (!same) {
        await rm(tmp, { force: true });
        continue;
      }
      await rename(tmp, current.real);
      return "written";
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }
  return "changed";
}

// ---- older reminders (A11.6) ---------------------------------------------------------------------

/**
 * Settled detail 25: the folder holding .precedent.json when A7.1 finds one, valid or not; otherwise the nearest folder
 * at or above `cwd` holding `.git`; otherwise none.
 */
export async function repositoryRoot(cwd: string): Promise<string | null> {
  const found = await findProjectFile(cwd);
  if (found.kind !== "none") return found.root;
  for (let dir = await realPath(cwd); ; dir = dirname(dir)) {
    if (await exists(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

export type Reminder = { file: string; tool: string };
const REMINDER_TOOLS = ["get_agent_context", "get_project_brief"];

/** The reminder tools a settings file names in its `mcp_tool` handlers, in the order they first appear. */
function reminderTools(v: unknown): string[] {
  const tools: string[] = [];
  const hooks = isPlainObject(v) ? v.hooks : undefined;
  if (!isPlainObject(hooks)) return tools;
  for (const groups of Object.values(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!isPlainObject(g) || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (isPlainObject(h) && h.type === "mcp_tool" && typeof h.tool === "string" && REMINDER_TOOLS.includes(h.tool) && !tools.includes(h.tool)) tools.push(h.tool);
      }
    }
  }
  return tools;
}

/** A file's parsed contents, or null when it is not a regular file, is over `maxBytes`, or cannot be parsed. */
async function parseFile(path: string, maxBytes: number): Promise<unknown> {
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size > maxBytes) return null;
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Settled details 25 and 41: the repository root's three files, the two user files, and `~/.claude/settings.json`
 * (where the older installer always wrote), each looked at once. A file that cannot be parsed is skipped. Nothing is
 * ever written to them.
 */
export async function olderReminders(env: Env, cwd: string): Promise<Reminder[]> {
  const root = await repositoryRoot(cwd);
  const project = root ? [join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json"), join(root, ".codex", "hooks.json")] : [];
  const user = [settingsPath("claude-code", env), settingsPath("codex", env), join(homeDir(env), ".claude", "settings.json")];
  const seen = new Set<string>();
  const found: Reminder[] = [];
  for (const [file, maxBytes] of [...project.map((f) => [f, PROJECT_SETTINGS_MAX_BYTES] as const), ...user.map((f) => [f, Infinity] as const)]) {
    const key = await realpath(file).catch(() => resolve(file));
    if (seen.has(key)) continue;
    seen.add(key);
    for (const tool of reminderTools(await parseFile(file, maxBytes))) found.push({ file, tool });
  }
  return found;
}

/** Each file that holds an older reminder, once, in the order found. */
export const reminderFiles = (reminders: Reminder[]) => [...new Set(reminders.map((r) => r.file))];

// ---- status (A12.2) ------------------------------------------------------------------------------

export type HookState = {
  assistant: Assistant;
  file: string;
  on: boolean;
  events: string[];
  nodePathExists: boolean | null;
  cliPathExists: boolean | null;
  /**
   * GH-1108: whether the file's handlers are exactly what `hooks on` writes for the expected Node and CLI paths;
   * null when the hooks are off, or when the caller gave no expected paths to compare with.
   */
  current: boolean | null;
  /** Whether the assistant's config folder exists: `status` prints a C-25 line only then (settled detail 24). */
  folderExists: boolean;
};

/** Characters that make a shell do more than run one command with its words, when they are not quoted. */
const SHELL_OPERATORS = ";&|#<>()$`\n";

/**
 * The words of a POSIX shell command, undoing single quotes, double quotes and backslashes. Null when the quoting is
 * unbalanced, or when the command holds an unquoted shell operator (SHELL_OPERATORS), or `$` or a backtick inside
 * double quotes, so that it could run anything besides those words (round 2 ruling).
 */
export function shellWords(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      word += command.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j += 1) {
        if (command[j] === "\\" && j + 1 < command.length && '"\\$`'.includes(command[j + 1])) j += 1;
        else if (command[j] === "$" || command[j] === "`") return null;
        word += command[j];
      }
      if (j >= command.length) return null;
      inWord = true;
      i = j;
    } else if (SHELL_OPERATORS.includes(c)) {
      return null;
    } else if (c === "\\") {
      if (i + 1 >= command.length || command[i + 1] === "\n") return null;
      word += command[i + 1];
      inWord = true;
      i += 1;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** The node and CLI paths a Precedent handler names: Claude Code's `command` and `args`, Codex's quoted `command`. */
function handlerPaths(assistant: Assistant, h: Json): { node: string | null; cli: string | null } {
  const words = assistant === "claude-code"
    ? [h.command, ...(Array.isArray(h.args) ? h.args : [])]
    : assistant === "antigravity"
      ? (antigravityCommandWords(String(h.command)) ?? [])
      : (shellWords(String(h.command)) ?? []);
  const node = typeof words[0] === "string" && words[0] ? words[0] : null;
  const cli = words.slice(1).find((w): w is string => typeof w === "string" && lastSegment(w) === "precedent.mjs") ?? null;
  return { node, cli };
}

const pathExists = (path: string | null) => (path ? stat(path).then(() => true, () => false) : Promise.resolve(false));

/**
 * Settled details 23, 37 and 41: both assistants, Claude Code then Codex, and (GH-1003) OpenCode. `on` when the file
 * holds at least one Precedent handler; `events` in A11.2's order; a path field is false when any handler's path is
 * gone, and null when hooks are off. A file that cannot be read or parsed is off; a malformed group in one that parses
 * is skipped. For OpenCode `file` is the hook plugin, `events` is its one moment, and the paths come from the file's
 * own constants (settled 7). `record` is the installation record, which tells OpenCode where its plugin is.
 * GH-1108: `expected` gives the Node and CLI paths `hooks on` would write, so `current` says whether the file is what
 * this CLI would write; without it, `current` is null and nothing is compared.
 */
export async function hookStates(env: Env, record?: Installation | null, expected?: { nodePath: string; cliPath: string; platform?: NodeJS.Platform }): Promise<HookState[]> {
  const platform = expected?.platform ?? process.platform;
  return Promise.all(ASSISTANTS.map(async (assistant): Promise<HookState> => {
    if (assistant === "opencode") {
      const entry = record?.assistants["opencode"];
      const file = entry ? opencodeHookPath(env, entry) : hookPluginPath("opencode", env, "", "user");
      const folderExists = await isDirectory(configFolder(assistant, env));
      const off: HookState = { assistant, file, on: false, events: [], nodePathExists: null, cliPathExists: null, current: null, folderExists };
      const text = await readFile(file, "utf8").catch(() => null);
      if (text === null || pluginKind(text) !== "hook") return off;
      const paths = pluginPaths(text);
      const current = expected ? text === hookPlugin({ nodePath: expected.nodePath, cliPath: expected.cliPath }) : null;
      return { ...off, on: true, events: ["UserPromptSubmit"], nodePathExists: paths ? await pathExists(paths.node) : null, cliPathExists: paths ? await pathExists(paths.cli) : null, current };
    }
    // GH-1049: a recorded assistant keeps its hooks in the file the record names, which is the project file for a
    // project install; without a record, or an entry for this assistant, the user settings file is used as before.
    const file = record?.assistants[assistant]?.hooks.file ?? settingsPath(assistant, env);
    const folderExists = await isDirectory(configFolder(assistant, env));
    const off: HookState = { assistant, file, on: false, events: [], nodePathExists: null, cliPathExists: null, current: null, folderExists };
    // Any file that parses: the handlers of its well-formed groups count, even when writing would refuse the file.
    // parseFile checks for a regular file first, so a FIFO or a folder at the path never blocks status.
    const value = await parseFile(file, Infinity);
    const found = precedentHandlers(assistant, value);
    if (found.length === 0) return off;
    const events = [...new Set(found.map((f) => f.event))];
    events.sort((a, b) => rank(a) - rank(b));
    const paths = found.map((f) => handlerPaths(assistant, f.handler));
    const nodes = await Promise.all(paths.map((p) => pathExists(p.node)));
    const clis = await Promise.all(paths.map((p) => pathExists(p.cli)));
    const current = expected ? upToDate(assistant, value as Json, expected.nodePath, expected.cliPath, platform) : null;
    return { ...off, on: true, events, nodePathExists: nodes.every(Boolean), cliPathExists: clis.every(Boolean), current };
  }));
}

/** A11.2's events first, in order, then any other event a Precedent handler sits under. */
const rank = (event: string) => (EVENT_ORDER.includes(event) ? EVENT_ORDER.indexOf(event) : EVENT_ORDER.length);

// ---- the commands --------------------------------------------------------------------------------

export type HooksOnOptions = {
  env: Env;
  /** GH-1107: hooks on asks nothing, so this is never read; callers keep passing it. */
  stdin: NodeJS.ReadableStream;
  stdout: Output;
  stderr: Output;
  /** The working folder, for the repository's older reminders. */
  cwd: string;
  cliVersion: string;
  /** The real paths of the running precedent.mjs and of node (settled detail 29). Nothing on the command line sets them. */
  cliPath: string;
  nodePath: string;
  /** --assistant, as typed. */
  assistant?: string;
  /**
   * GH-1002: the settings file to write, when it is not the one the environment names. `setup` and `upgrade` pass a
   * recorded path here. GH-1049: defaults to the file the installation record names, or `settingsPath(assistant, env)`
   * when there is no record.
   */
  file?: string;
  now?: () => Date;
  platform?: NodeJS.Platform;
  /** Called just before each rename, for the test of the re-read (settled detail 41). */
  beforeRename?: (attempt: number) => void | Promise<void>;
};

export type HooksOffOptions = Omit<HooksOnOptions, "stdin" | "cliPath" | "nodePath" | "cwd">;

/** What `setup` needs from its hooks step: the exit code, and whether a settings file could not be used or written (settled detail 12). */
export type HooksOnResult = { exit: number; fileFailed: boolean };

type Line = (outcome: string, code?: string) => Promise<void>;
type Report = { out: (text: string) => void; err: (text: string) => void; line: Line; logFile: string };

/**
 * What one assistant's write ends in, the same for hooks on and off: the lines printed and logged. `done` is printed
 * when the file was written (`written`) or needed no change (`nothing`; null prints nothing, for a step whose own line
 * already showed). Resolves true when the step failed (exit 1).
 */
async function reportWrite(result: Commit | Error, given: string, done: { written: string[]; nothing: string | null }, r: Report): Promise<boolean> {
  if (result instanceof Error) {
    r.err(C62(r.logFile));
    await r.line("error", errorCode(result));
    return true;
  }
  if (result === "unusable") {
    r.err(C39(given));
    await r.line("invalid_file");
    return true;
  }
  if (result === "changed") {
    // Settled details 18 and 33: another program kept changing the file; it is left as that program wrote it.
    r.err(C62(r.logFile));
    await r.line("error", "changed");
    return true;
  }
  if (result === "nothing") {
    if (done.nothing !== null) r.out(done.nothing);
    await r.line("unchanged");
    return false;
  }
  for (const text of done.written) r.out(text);
  await r.line("written");
  return false;
}

/** The step's result, or the error it threw, so reportWrite handles both. */
const attempt = (step: () => Promise<Commit>): Promise<Commit | Error> => step().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));

/** GH-1049: what removing Precedent's handlers from one settings file ends in, as `commit` and `readSettings` report it. */
export type HooksRemoval = "written" | "nothing" | "unusable" | "changed" | Error;

/**
 * GH-1049: removes only Precedent's handlers from one settings file, the routine `hooks off` runs for a single file.
 * It prints nothing: `hooks off` reports the result itself, and setup's scope move reports through its own plan. The
 * result is what the caller maps to the same messages, so a scope move fails exactly as `hooks off` fails.
 */
export async function removePrecedentHooks(assistant: Assistant, given: string, beforeRename?: HooksOnOptions["beforeRename"]): Promise<HooksRemoval> {
  const change = (v: Json) => {
    const r = withoutPrecedent(assistant, v);
    return r.removed > 0 ? r.value : null;
  };
  return attempt(async () => {
    const read = await readSettings(given, assistant);
    if (!read) return "unusable";
    return change(read.value) === null ? "nothing" : commit(given, assistant, read, change, { backup: false, beforeRename });
  });
}

/**
 * GH-1049: whether a project hook file is not covered by `.gitignore`, so the hint to keep it out of commits is
 * printed. True when `git check-ignore` exits 1 (not ignored), or git cannot be started; false when it exits 0
 * (already ignored) or 128 (not a repository), or the call times out. `execFile` with fixed arguments and no shell,
 * and the file after `--`, so a path can never become an option.
 */
function notIgnored(root: string, file: string): Promise<boolean> {
  return new Promise((resolveNotIgnored) => {
    const done = (error: (Error & { code?: unknown; killed?: boolean }) | null) => {
      if (!error || error.killed) return resolveNotIgnored(false);
      if (error.code === 1 || typeof error.code === "string") return resolveNotIgnored(true);
      resolveNotIgnored(false);
    };
    execFile("git", ["-C", root, "check-ignore", "-q", "--", file], { timeout: GIT_CHECK_TIMEOUT_MS, windowsHide: true }, done);
  });
}

/** `precedent hooks on [--assistant <name>]`. */
export async function hooksOn(o: HooksOnOptions): Promise<number> {
  return (await runHooksOn(o)).exit;
}

/**
 * `hooks on`, in settled detail 15's order: an unknown --assistant, a CLI that is not built, no assistant found; then
 * C-26 for each older reminder; then each assistant in turn. The exit code is the first that is not 0.
 */
export async function runHooksOn(o: HooksOnOptions): Promise<HooksOnResult> {
  const platform = o.platform ?? process.platform;
  const cache = cacheDir(o.env, platform);
  const log = commandLog(cache, "hooks on", o.cliVersion, o.now ?? (() => new Date()), o.env);
  const outOn = colourOn(o.stdout, o.env);
  const errOn = colourOn(o.stderr, o.env);
  const out = (text: string, kind: LineKind = "progress") => o.stdout.write(`${styleLine(kind, text, outOn)}\n`);
  const err = (text: string) => o.stderr.write(`${styleLine("error", text, errOn)}\n`);

  if (o.assistant !== undefined && !isAssistant(o.assistant)) {
    err(C63E(o.assistant));
    return { exit: 2, fileFailed: false };
  }
  // Settled detail 29: "under a dist folder" means the file's own folder is named dist. GH-1005 D1: the stable shim
  // this environment records, `<config>/bin/precedent.mjs`, is a built CLI too.
  const pathApi = platform === "win32" ? win32 : { basename, dirname };
  if (pathApi.basename(pathApi.dirname(o.cliPath)) !== "dist" && o.cliPath !== shimPath(configDir(o.env, platform))) {
    err(C63F);
    await log.line("refused", "not_built");
    return { exit: 2, fileFailed: false };
  }
  const chosen = o.assistant !== undefined ? [o.assistant as Assistant] : await foundAssistants(o.env, platform);
  if (chosen.length === 0) {
    err(C63D);
    await log.line("refused", "no_assistant");
    return { exit: 2, fileFailed: false };
  }
  // GH-1049: the record names the file each recorded assistant's hooks go in, which is the project file for a
  // project install. With no record, or no entry for an assistant, the user settings file is used as before.
  const recordState = await readInstallation(configDir(o.env, platform), o.env);
  const record = recordState.state === "ok" ? recordState.record : null;
  for (const file of reminderFiles(await olderReminders(o.env, o.cwd))) out(C26(file));

  let exit = 0;
  let fileFailed = false;
  const fail = (code: number, file = false) => {
    if (exit === 0) exit = code;
    if (file) fileFailed = true;
  };
  for (const assistant of chosen) {
    const name = ASSISTANT_NAME[assistant];
    const line: Line = (outcome, code) => log.line(outcome, code, undefined, { assistant });
    const report: Report = { out: (text) => out(text, "outcome"), err, line, logFile: logPath(cache) };
    /**
     * GH-1107: the record says this assistant's hooks are on once its file was written or was already current. The
     * record is the file runHooksOn read, so a record write failure is reported as OpenCode's is.
     */
    const saveHooksOn = async (): Promise<boolean> => {
      const entry = record?.assistants[assistant];
      if (!record || !entry || entry.hooks.installed) return true;
      entry.hooks.installed = true;
      try {
        await writeInstallation(configDir(o.env, platform), record);
        return true;
      } catch {
        err(C62(logPath(cache)));
        await line("error", "record");
        return false;
      }
    };
    if (assistant === "opencode") {
      // GH-1003 settled 5: without a record there is nowhere to place the hook. An explicit --assistant refuses;
      // a bare run reports it and goes on with the other assistants.
      const found = await opencodeRecord(o.env, platform);
      if (!found) {
        if (o.assistant !== undefined) { err(C63I); await line("refused", "no_record"); fail(1); }
        else { out(C63I); await line("skipped", "no_record"); }
        continue;
      }
      const path = opencodeHookPath(o.env, found.entry);
      const bytes = Buffer.from(hookPlugin({ nodePath: o.nodePath, cliPath: o.cliPath }), "utf8");
      const recordedHash = found.entry.plugins?.hook?.sha256 ?? null;
      const hookFile = await opencodeHookFile(path, bytes);
      // File first, then the record; a record write failure removes the file it just wrote (settled 6).
      const save = async (hash: string): Promise<boolean> => {
        found.entry.hooks.installed = true;
        found.entry.plugins = { ...found.entry.plugins!, hook: { path, sha256: hash } };
        try {
          await writeInstallation(found.config, found.record);
          return true;
        } catch {
          err(C62(logPath(cache)));
          await line("error", "record");
          return false;
        }
      };
      if (hookFile.state === "current") {
        const already = found.entry.hooks.installed && found.entry.plugins?.hook?.path === path && found.entry.plugins.hook.sha256 === hookFile.hash;
        if (!already && !(await save(hookFile.hash))) { fail(1, true); continue; }
        out(C25_ON(name, path), "outcome");
        await line("unchanged");
        continue;
      }
      if (hookFile.state === "refused") { err(hookFile.message); await line("invalid_file"); fail(1, true); continue; }
      const written = await writeOpencodeHook(path, bytes, hookFile, recordedHash);
      if (!written.ok) { err(written.message); await line("invalid_file"); fail(1, true); continue; }
      if (!(await save(sha256(bytes)))) { await rm(path, { force: true }).catch(() => undefined); fail(1, true); continue; }
      out(C66(name, path), "outcome");
      await line("written");
      // GH-1049: a project plugin holds this computer's paths, so setup's hint to keep it out of commits is printed.
      if (found.entry.scope === "project" && found.entry.root && await notIgnored(found.entry.root, path)) out(C110(path));
      continue;
    }
    const userFile = settingsPath(assistant, o.env);
    const entry = record?.assistants[assistant];
    // GH-1049: an explicit `file` (upgrade) wins; then the recorded file; then the user settings file.
    const given = o.file ?? entry?.hooks.file ?? userFile;
    const scope: Scope = entry?.scope ?? "user";
    const projectRoot = scope === "project" ? entry?.root ?? "" : "";
    const written = { written: assistant === "codex" ? [C66(name, given), C36] : [C66(name, given)], nothing: C25_ON(name, given) };
    try {
      const read = await readSettings(given, assistant);
      if (!read || upToDate(assistant, read.value, o.nodePath, o.cliPath, platform)) {
        if (await reportWrite(read ? "nothing" : "unusable", given, written, report)) { fail(1, true); continue; }
        if (!(await saveHooksOn())) { fail(1, true); continue; }
        continue;
      }
      // GH-1049: when this writes a project file and the user file also holds Precedent's handlers, C-108 warns before
      // the write, and the handlers are removed from the user file after it, so they do not run twice.
      const alsoUser = given !== userFile && precedentHandlers(assistant, await parseFile(userFile, Infinity)).length > 0;
      if (alsoUser) out(C108(name, userFile));
      const change = (v: Json) => (upToDate(assistant, v, o.nodePath, o.cliPath, platform) ? null : withPrecedent(assistant, withoutPrecedent(assistant, v).value, o.nodePath, o.cliPath, platform));
      const result = await attempt(() => commit(given, assistant, read, change, { backup: true, beforeRename: o.beforeRename }));
      if (await reportWrite(result, given, written, report)) { fail(1, true); continue; }
      if (!(await saveHooksOn())) { fail(1, true); continue; }
      // GH-1049: a project hook file holds this computer's paths, so setup's hint to keep it out of commits is printed.
      if (projectRoot && await notIgnored(projectRoot, given)) out(C110(given));
      // GH-1049: the handlers are removed from the user file after the project file is written, so they do not
      // run twice. It reports through the same routine hooks off uses; its own line (C-66 above) already showed.
      if (alsoUser) {
        const removal = await removePrecedentHooks(assistant, userFile, o.beforeRename);
        if (await reportWrite(removal, userFile, { written: [], nothing: null }, report)) fail(1, true);
      }
    } catch (e) {
      await reportWrite(e instanceof Error ? e : new Error(String(e)), given, written, report);
      fail(1, true);
    }
  }
  return { exit, fileFailed };
}

/** `precedent hooks off [--assistant <name>]`: asks nothing, needs no terminal, writes no backup and creates nothing (settled detail 34). */
export async function hooksOff(o: HooksOffOptions): Promise<number> {
  const platform = o.platform ?? process.platform;
  const cache = cacheDir(o.env, platform);
  const log = commandLog(cache, "hooks off", o.cliVersion, o.now ?? (() => new Date()), o.env);
  const outOn = colourOn(o.stdout, o.env);
  const errOn = colourOn(o.stderr, o.env);
  const out = (text: string, kind: LineKind = "progress") => o.stdout.write(`${styleLine(kind, text, outOn)}\n`);
  const err = (text: string) => o.stderr.write(`${styleLine("error", text, errOn)}\n`);

  if (o.assistant !== undefined && !isAssistant(o.assistant)) {
    err(C63E(o.assistant));
    return 2;
  }
  const chosen = o.assistant !== undefined ? [o.assistant as Assistant] : await foundAssistants(o.env, platform);
  if (chosen.length === 0) {
    err(C63D);
    await log.line("refused", "no_assistant");
    return 2;
  }
  // GH-1049: the record names the file each recorded assistant's hooks are in, which is the project file for a
  // project install. With no record, or no entry for an assistant, the user settings file is used as before.
  const recordState = await readInstallation(configDir(o.env, platform), o.env);
  const record = recordState.state === "ok" ? recordState.record : null;
  let exit = 0;
  for (const assistant of chosen) {
    const line: Line = (outcome, code) => log.line(outcome, code, undefined, { assistant });
    if (assistant === "opencode") {
      // GH-1003 decision 9 and settled 5: the hook plugin is removed under its marker and, when the record names one,
      // its hash. Without a record, an explicit --assistant refuses and a bare run reports and goes on.
      const found = await opencodeRecord(o.env, platform);
      if (!found) {
        if (o.assistant !== undefined) { err(C63I); await line("refused", "no_record"); exit ||= 1; }
        else { out(C63I); await line("skipped", "no_record"); }
        continue;
      }
      const path = opencodeHookPath(o.env, found.entry);
      const info = await lstat(path).catch(() => null);
      if (!info) { out(C40_NONE(path), "outcome"); await line("unchanged"); continue; }
      if (info.isSymbolicLink()) { err(C81(path)); await line("invalid_file"); exit ||= 1; continue; }
      if (info.isDirectory() || !info.isFile()) { err(C81_FILE(path)); await line("invalid_file"); exit ||= 1; continue; }
      const text = await readFile(path, "utf8");
      if (pluginKind(text) !== "hook") { err(C80(path)); await line("invalid_file"); exit ||= 1; continue; }
      const recorded = found.entry.plugins?.hook;
      if (recorded && sha256(Buffer.from(text, "utf8")) !== recorded.sha256) { err(C82(path)); await line("invalid_file"); exit ||= 1; continue; }
      try {
        await rm(path, { force: true });
        if (found.entry.plugins) delete found.entry.plugins.hook;
        found.entry.hooks.installed = false;
        await writeInstallation(found.config, found.record);
      } catch (e) {
        await reportWrite(e instanceof Error ? e : new Error(String(e)), path, { written: [], nothing: "" }, { out: (text) => out(text, "outcome"), err, line, logFile: logPath(cache) });
        exit ||= 1;
        continue;
      }
      out(C40(path), "outcome");
      await line("written");
      continue;
    }
    const report: Report = { out: (text) => out(text, "outcome"), err, line, logFile: logPath(cache) };
    const entry = record?.assistants[assistant];
    const given = o.file ?? entry?.hooks.file ?? settingsPath(assistant, o.env);
    const result = await removePrecedentHooks(assistant, given, o.beforeRename);
    if (await reportWrite(result, given, { written: [C40(given)], nothing: C40_NONE(given) }, report)) { exit ||= 1; continue; }
    // GH-1107: the record says this assistant's hooks are off once its file was written or was already clear, so a
    // later upgrade leaves them off.
    if (entry?.hooks.installed) {
      entry.hooks.installed = false;
      try {
        await writeInstallation(configDir(o.env, platform), record!);
      } catch {
        err(C62(logPath(cache)));
        await line("error", "record");
        exit ||= 1;
      }
    }
  }
  return exit;
}
