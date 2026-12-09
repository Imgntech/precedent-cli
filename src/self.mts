// GH-1005 items 3 to 6: the CLI's own installed copy. `npx @imgntech/precedent-cli setup` copies the package it is
// running from into `<config>/cli/<version>/` and writes a launcher at `<config>/bin/precedent` (`precedent.cmd` on
// Windows), so a hook never runs `npx` and never touches the npm cache. `upgrade` replaces that copy from the
// registry, and `uninstall` removes it, the launcher, and the one PATH line this CLI added.
import { spawnSync } from "node:child_process";
import { chmod, cp, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { C81, C81_FILE, C82, C97, C98, C100, C101 } from "./copy.mjs";
import { CLI_DOWNLOAD_TIMEOUT_MS, VERSION_CHECK_INTERVAL_MS } from "./limits.mjs";
import { cacheDir, configDir, homeDir, SHIM_MARKER, type Env } from "./paths.mjs";
import { downloadTarball, latestPublished, registryOrigin } from "./registry.mjs";
import { colourOn, line } from "./style.mjs";
import { unpackTarball } from "./tar.mjs";
import type { Output } from "./terminal.mjs";
import { sha256, writeFileAtomic } from "./write-file.mjs";

export { SHIM_MARKER };

export const CLI_STATE_SCHEMA = "precedent-cli/1";

/** The one PATH line this CLI may have added, recorded exactly so `uninstall` removes only it. */
export type PathLine = { file: string; line: string };

export type CliState = {
  schema: typeof CLI_STATE_SCHEMA;
  version: string;
  dir: string;
  entry: string;
  shim: string;
  shimSha256: string;
  launcher: string;
  launcherSha256: string;
  path: PathLine | null;
};

export class SelfError extends Error {}

export const cliStatePath = (config: string): string => join(config, "cli.json");
/** The folder that holds every installed CLI copy; nothing outside it is ever removed (GH-1005 D2). */
export const cliRoot = (config: string): string => join(config, "cli");
export const cliDir = (config: string, version: string): string => join(cliRoot(config), version);
export const binDir = (config: string): string => join(config, "bin");
export const launcherName = (platform: NodeJS.Platform): string => (platform === "win32" ? "precedent.cmd" : "precedent");
export const launcherPath = (config: string, platform: NodeJS.Platform): string => join(binDir(config), launcherName(platform));
/** The installed CLI's own entry, beside the copy's package.json, so it reads the same version the package names. */
export const entryFor = (config: string, version: string): string => join(cliDir(config, version), "dist", "precedent.mjs");
/** GH-1005 D1: the stable shim the launcher runs and every hook names, whatever version is installed. */
export const shimPath = (config: string): string => join(binDir(config), "precedent.mjs");

/** The package root of the copy this process is running from (the folder that holds `dist`). */
export const runningPackageRoot = (): string => dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * The entry a command should name: the installed copy when `setup` wrote one, otherwise the CLI this process is
 * running from. So a hook written by a build or an npx cache still names the stable installed copy (GH-1005 item 3).
 */
export async function preferredEntry(env: Env, platform: NodeJS.Platform, running: string): Promise<string> {
  const state = await readCliState(configDir(env, platform));
  if (!state) return running;
  return (await stat(state.shim).then((s) => s.isFile(), () => false)) ? state.shim : running;
}

/**
 * GH-1005 D1: the shim's two lines. `node <shim>` imports the versioned entry, so a hook written once keeps working
 * after `upgrade` repoints the shim.
 */
export function shimBytes(entry: string): Buffer {
  return Buffer.from(`${SHIM_MARKER}\nawait import(${JSON.stringify(pathToFileURL(entry).href)});\n`, "utf8");
}

/** GH-1012 item 3: one POSIX shell word, single-quoted, with an embedded quote written as `'\''`. */
const shQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/** The launcher's bytes: a POSIX shell script, or a Windows batch file, that runs the shim under node. */
export function launcherBytes(o: { shim: string; nodePath: string; platform: NodeJS.Platform }): Buffer {
  if (o.platform === "win32") {
    // GH-1012 item 3: batch quoting cannot carry a quote or a percent sign, so a path holding one is refused and
    // named rather than written into a launcher that would run the wrong command.
    for (const path of [o.nodePath, o.shim]) {
      if (path.includes('"') || path.includes("%")) throw new SelfError(C101(path));
    }
    return Buffer.from(`@echo off\r\n"${o.nodePath}" --disable-warning=ExperimentalWarning "${o.shim}" %*\r\n`, "utf8");
  }
  // GH-1012 item 3: single quotes stop `$`, backticks and a space being read by the shell; `"$@"` stays double-quoted
  // so each argument is passed through unchanged.
  return Buffer.from(`#!/bin/sh\nexec ${shQuote(o.nodePath)} --disable-warning=ExperimentalWarning ${shQuote(o.shim)} "$@"\n`, "utf8");
}

/** The message for a refused write, as `installation.mts` writes it. */
const refusalText = (refusal: "symlink" | "directory" | "other" | "parent" | "changed", path: string): string =>
  refusal === "changed" ? C82(path) : refusal === "symlink" ? C81(path) : C81_FILE(path);

/**
 * Writes `path` only when its bytes differ, refusing a symlink or a file that is not Precedent's recorded copy.
 * GH-1005 D9: when there is no recorded hash and the existing file passes `adopt`, it is taken over instead of
 * refused, so a shim or launcher left behind by a lost `cli.json` is not stranded. Resolves true when it wrote.
 */
async function writeOwned(path: string, bytes: Buffer, recorded: string | null, adopt?: (existing: Buffer) => boolean): Promise<boolean> {
  const wanted = sha256(bytes);
  const info = await lstat(path).catch(() => null);
  let expected: string | null = null;
  if (info) {
    if (info.isSymbolicLink()) throw new SelfError(C81(path));
    if (!info.isFile()) throw new SelfError(C81_FILE(path));
    const existing = await readFile(path);
    const current = sha256(existing);
    if (current === wanted) return false;
    if (recorded === null || current !== recorded) {
      if (!adopt || !adopt(existing)) throw new SelfError(C82(path));
    }
    expected = current;
  } else {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  }
  const written = await writeFileAtomic(path, bytes, expected !== null ? { expectedHash: expected } : {});
  if (!written.ok) throw new SelfError(refusalText(written.refusal, path));
  return true;
}

/** GH-1005 D9: whether a file is the shim this CLI wrote, from its first line. */
export async function isShimFile(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) return false;
  return (await readFile(path, "utf8").catch(() => "")).split("\n")[0] === SHIM_MARKER;
}

/** GH-1005 D9: whether a file is the launcher this CLI wrote, from its naming the shim's absolute path. */
export async function isOurLauncher(path: string, shim: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) return false;
  return (await readFile(path, "utf8").catch(() => "")).includes(shim);
}

export async function readCliState(config: string): Promise<CliState | null> {
  const text = await readFile(cliStatePath(config), "utf8").catch(() => null);
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const state = value as Record<string, unknown>;
  if (state.schema !== CLI_STATE_SCHEMA) return null;
  if (typeof state.version !== "string" || typeof state.dir !== "string" || typeof state.entry !== "string") return null;
  if (typeof state.shim !== "string" || typeof state.shimSha256 !== "string") return null;
  if (typeof state.launcher !== "string" || typeof state.launcherSha256 !== "string") return null;
  const raw = state.path as Record<string, unknown> | null | undefined;
  const path: PathLine | null = raw && typeof raw.file === "string" && typeof raw.line === "string" ? { file: raw.file, line: raw.line } : null;
  return { schema: CLI_STATE_SCHEMA, version: state.version, dir: state.dir, entry: state.entry, shim: state.shim, shimSha256: state.shimSha256, launcher: state.launcher, launcherSha256: state.launcherSha256, path };
}

export async function writeCliState(config: string, state: CliState): Promise<void> {
  await mkdir(config, { recursive: true, mode: 0o700 });
  const bytes = Buffer.from(`${JSON.stringify(state, null, 2)}\n`, "utf8");
  const existing = await readFile(cliStatePath(config)).catch(() => null);
  if (existing?.equals(bytes)) return;
  const written = await writeFileAtomic(cliStatePath(config), bytes, existing ? { expectedHash: sha256(existing) } : {});
  if (!written.ok) throw new SelfError(refusalText(written.refusal, cliStatePath(config)));
}

/**
 * Copies this process's `dist/` and `package.json` (GH-1005 D6) into `<config>/cli/<version>/` when the entry is not
 * already there, writes the stable shim (D1) and the launcher, and records both hashes. A second run of the same
 * version reuses the copy and rewrites nothing.
 */
export async function installSelf(o: { env: Env; platform: NodeJS.Platform; version: string; nodePath: string; state: CliState | null; from?: string }): Promise<{ state: CliState; changed: boolean }> {
  const config = configDir(o.env, o.platform);
  const dir = cliDir(config, o.version);
  const entry = entryFor(config, o.version);
  const from = o.from ?? runningPackageRoot();
  // GH-1012 finding 3: derive both owned paths and build the launcher before anything is written, so a Windows path
  // holding a quote or a percent sign (which `launcherBytes` refuses) leaves no copy, shim, launcher or cli.json.
  const shim = shimPath(config);
  const shimNow = shimBytes(entry);
  const launcher = launcherPath(config, o.platform);
  const launcherNow = launcherBytes({ shim, nodePath: o.nodePath, platform: o.platform });
  let changed = false;
  if (!(await stat(entry).then(() => true, () => false))) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await cp(join(from, "dist"), join(dir, "dist"), { recursive: true });
    await cp(join(from, "package.json"), join(dir, "package.json"));
    changed = true;
  }
  if (await writeOwned(shim, shimNow, o.state?.shim === shim ? o.state.shimSha256 : null, adoptShim)) changed = true;
  if (await writeOwned(launcher, launcherNow, o.state?.launcher === launcher ? o.state.launcherSha256 : null, (existing) => existing.toString("utf8").includes(shim))) changed = true;
  if (o.platform !== "win32") await chmod(launcher, 0o755).catch(() => undefined);
  const state: CliState = {
    schema: CLI_STATE_SCHEMA, version: o.version, dir, entry, shim, shimSha256: sha256(shimNow),
    launcher, launcherSha256: sha256(launcherNow), path: o.state?.path ?? null,
  };
  await writeCliState(config, state);
  return { state, changed };
}

/** Compares two plain `major.minor.patch` versions, so a release candidate is simply "not newer". */
export function isNewer(candidate: string, current: string): boolean {
  const parts = (value: string) => value.split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(candidate), parts(current)];
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export const versionCheckPath = (cache: string): string => join(cache, "version-check.json");
export type VersionCheckCache = { at: number; latest: string | null };

async function readVersionCheck(cache: string): Promise<VersionCheckCache | null> {
  const text = await readFile(versionCheckPath(cache), "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as { at?: unknown; latest?: unknown };
    if (typeof value.at !== "number") return null;
    return { at: value.at, latest: typeof value.latest === "string" ? value.latest : null };
  } catch {
    return null;
  }
}

/** The cached newer version, without any network call. `status` uses this, so it keeps making no request. */
export async function cachedUpdate(o: { env: Env; platform: NodeJS.Platform; cliVersion: string }): Promise<string | null> {
  const cached = await readVersionCheck(cacheDir(o.env, o.platform));
  return cached?.latest && isNewer(cached.latest, o.cliVersion) ? cached.latest : null;
}

/**
 * The once-a-day check `setup` and `upgrade` run: at most one registry request a day, never longer than the check
 * timeout, and never fatal. Returns the newer version's number when the CLI should say so.
 */
export async function refreshUpdateCheck(o: { env: Env; platform: NodeJS.Platform; cliVersion: string; now?: () => Date }): Promise<string | null> {
  const cache = cacheDir(o.env, o.platform);
  const now = (o.now ?? (() => new Date()))().getTime();
  const cached = await readVersionCheck(cache);
  if (cached && now - cached.at < VERSION_CHECK_INTERVAL_MS) return cached.latest && isNewer(cached.latest, o.cliVersion) ? cached.latest : null;
  const published = await latestPublished({ env: o.env, cliVersion: o.cliVersion });
  const latest = published?.version ?? null;
  await mkdir(cache, { recursive: true, mode: 0o700 }).catch(() => undefined);
  // GH-1012 item 4 and finding 1: the atomic writer every other file this CLI owns uses, with the existing bytes'
  // hash as `expectedHash` (as `writeCliState` does). The cache changes each run, so without the hash the writer would
  // refuse every write after the first and the cache (and `status`) would keep the first day's answer for ever. A
  // refused write (a symlinked cache path, or a race) is not fatal.
  const file = versionCheckPath(cache);
  const bytes = Buffer.from(`${JSON.stringify({ at: now, latest }, null, 2)}\n`, "utf8");
  const existing = await readFile(file).catch(() => null);
  await writeFileAtomic(file, bytes, existing ? { expectedHash: sha256(existing) } : {}).catch(() => undefined);
  return latest && isNewer(latest, o.cliVersion) ? latest : null;
}

export type CliUpgrade =
  | { ok: true; version: string; shim: string; changed: boolean }
  | { ok: false; kind: "unreadable"; reason: string }
  | { ok: false; kind: "failed"; message: string };

/** GH-1005 D9: an existing file is adopted as the shim when its first line is the marker. */
const adoptShim = (existing: Buffer): boolean => existing.toString("utf8").split("\n")[0] === SHIM_MARKER;

/**
 * GH-1005 D2: removes CLI copies directly under `<config>/cli/` other than the names in `keep`. Only a real directory
 * whose name is a version (D10) is removed; a symlink, a file or any other name is left and named on stderr with C-98.
 * With `removeRoot`, `<config>/cli/` goes too when it is left empty; a folder something was skipped in stays.
 */
export async function removeCliCopies(o: { config: string; keep: string[]; stderr?: Output; removeRoot?: boolean; env?: Env }): Promise<number> {
  const root = cliRoot(o.config);
  const names = await readdir(root).catch(() => null);
  if (names === null) return 0;
  const errOn = colourOn(o.stderr, o.env ?? {});
  let removed = 0;
  for (const name of names) {
    if (o.keep.includes(name)) continue;
    const path = join(root, name);
    const info = await lstat(path).catch(() => null);
    if (!info) continue;
    if (info.isSymbolicLink() || !info.isDirectory() || !VERSION_NAME.test(name)) {
      o.stderr?.write(`${line("progress", C98(path), errOn)}\n`);
      continue;
    }
    await rm(path, { recursive: true, force: true });
    removed += 1;
  }
  if (o.removeRoot) await rmdir(root).catch(() => undefined);
  return removed;
}

/** GH-1005 D10: the only kind of entry directly under `cli/` this CLI removes. */
const VERSION_NAME = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * `precedent upgrade --cli`: fetch the newest published version, unpack it beside the current copy, run the new
 * entry's `--version` before switching anything, then repoint the shim (D1) and, only when its bytes differ, the
 * launcher. Copies other than the new one and the previous one are removed (D2). Any failure removes the half-written
 * copy and leaves the previous shim, launcher and copy exactly as they were.
 */
export async function upgradeCli(o: { env: Env; platform: NodeJS.Platform; cliVersion: string; nodePath: string; stderr?: Output }): Promise<CliUpgrade> {
  const config = configDir(o.env, o.platform);
  const state = await readCliState(config);
  let published;
  try {
    published = await latestPublished({ env: o.env, cliVersion: o.cliVersion, timeoutMs: CLI_DOWNLOAD_TIMEOUT_MS });
  } catch {
    published = null;
  }
  if (!published) return { ok: false, kind: "unreadable", reason: "the registry could not be read" };
  const current = state?.version ?? o.cliVersion;
  if (!isNewer(published.version, current)) {
    if (state) return { ok: true, version: state.version, shim: state.shim, changed: false };
    const installed = await installSelf({ env: o.env, platform: o.platform, version: o.cliVersion, nodePath: o.nodePath, state: null });
    return { ok: true, version: installed.state.version, shim: installed.state.shim, changed: installed.changed };
  }

  const version = published.version;
  const dir = cliDir(config, version);
  const staging = `${dir}.${process.pid}.staging`;
  try {
    const bytes = await downloadTarball({ url: published.tarball, registry: registryOrigin(o.env), integrity: published.integrity, cliVersion: o.cliVersion });
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await unpackTarball(bytes, staging);
    const staged = join(staging, "dist", "precedent.mjs");
    const answer = spawnSync(process.execPath, [staged, "--version"], { encoding: "utf8", timeout: 10_000, env: { ...o.env, PRECEDENT_CONFIG_DIR: config } as unknown as NodeJS.ProcessEnv });
    const reported = (answer.stdout ?? "").trim();
    if (answer.status !== 0 || reported !== version) throw new SelfError(`the new copy reported ${reported || "nothing"}`);

    // GH-1012 finding 3: build the launcher before anything is renamed into place. `launcherBytes` refuses a Windows
    // path holding a quote or a percent sign, and that refusal must leave the previous shim, launcher, copy and
    // cli.json exactly as they were, as this function promises.
    const entry = entryFor(config, version);
    const shim = shimPath(config);
    const shimNow = shimBytes(entry);
    const launcher = launcherPath(config, o.platform);
    const launcherNow = launcherBytes({ shim, nodePath: o.nodePath, platform: o.platform });

    await rm(dir, { recursive: true, force: true });
    await rename(staging, dir);

    // D1: the shim moves to the new copy first, so a hook written once keeps working across the version change.
    await writeOwned(shim, shimNow, state?.shim === shim ? state.shimSha256 : null, adoptShim);
    await writeOwned(launcher, launcherNow, state?.launcher === launcher ? state.launcherSha256 : null, (existing) => existing.toString("utf8").includes(shim));
    if (o.platform !== "win32") await chmod(launcher, 0o755).catch(() => undefined);
    const next: CliState = {
      schema: CLI_STATE_SCHEMA, version, dir, entry, shim, shimSha256: sha256(shimNow),
      launcher, launcherSha256: sha256(launcherNow), path: state?.path ?? null,
    };
    await writeCliState(config, next);
    // D2: the new copy and the one that was current before this upgrade stay; anything else goes.
    await removeCliCopies({ config, keep: [version, ...(state ? [state.version] : [])], stderr: o.stderr, env: o.env });
    return { ok: true, version, shim, changed: true };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, kind: "failed", message: C97(error instanceof Error ? error.message : String(error)) };
  }
}

/** The shell profile this CLI would add its PATH line to, or null on Windows (there is none to edit). */
export function shellProfilePath(env: Env, platform: NodeJS.Platform): string | null {
  if (platform === "win32") return null;
  if (env.PRECEDENT_SHELL_PROFILE) return env.PRECEDENT_SHELL_PROFILE;
  const shell = env.SHELL ?? "";
  if (shell.includes("zsh")) return join(homeDir(env), ".zshrc");
  if (shell.includes("bash")) return join(homeDir(env), ".bashrc");
  return join(homeDir(env), ".profile");
}

export const pathLineFor = (config: string): string => `export PATH="${binDir(config)}:$PATH"`;

/** The profile's bytes and mode, or null when it is absent. A symlink or a non-file is refused (GH-1005 security 13). */
async function profileInfo(file: string): Promise<{ bytes: Buffer; mode: number } | null> {
  const info = await lstat(file).catch(() => null);
  if (!info) return null;
  if (info.isSymbolicLink()) throw new SelfError(C81(file));
  if (!info.isFile()) throw new SelfError(C81_FILE(file));
  return { bytes: await readFile(file), mode: info.mode & 0o777 };
}

/** Writes the profile atomically with the existing writer, refusing a symlink, and keeps the file's own mode. */
async function writeProfile(file: string, text: string, existing: { bytes: Buffer; mode: number } | null): Promise<void> {
  const bytes = Buffer.from(text, "utf8");
  const written = await writeFileAtomic(file, bytes, existing ? { expectedHash: sha256(existing.bytes) } : {});
  if (!written.ok) throw new SelfError(refusalText(written.refusal, file));
  if (existing) await chmod(file, existing.mode).catch(() => undefined);
}

/** Appends the one line, once, with the profile's own line ending. */
export async function addPathLine(file: string, line: string): Promise<void> {
  const existing = await profileInfo(file);
  const text = existing ? existing.bytes.toString("utf8") : "";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  if (text.split(/\r?\n/).includes(line)) return;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeProfile(file, `${text}${text && !text.endsWith("\n") ? eol : ""}${line}${eol}`, existing);
}

/** Removes exactly the recorded line, leaving every other line and the line endings alone. */
export async function removePathLine(file: string, line: string): Promise<boolean> {
  const existing = await profileInfo(file);
  if (!existing) return false;
  const text = existing.bytes.toString("utf8");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  if (!lines.includes(line)) return false;
  lines.splice(lines.indexOf(line), 1);
  await writeProfile(file, lines.join(eol), existing);
  return true;
}

/** Removes a file only when it is still the plain file whose bytes hash to `recorded`. */
async function removeOwnedFile(path: string, recorded: string): Promise<void> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) return;
  if (sha256(await readFile(path)) === recorded) await rm(path, { force: true });
}

/**
 * `uninstall`: removes the shim and the launcher when they still hold the recorded bytes, every CLI copy directly
 * under `<config>/cli/`, the one PATH line this CLI added, and the record. A `cli.json` whose `dir` is not directly
 * under `<config>/cli/` is refused and named, never removed (GH-1005 D2, security 12).
 */
export async function removeSelf(o: { env: Env; platform: NodeJS.Platform; stderr?: Output }): Promise<boolean> {
  const config = configDir(o.env, o.platform);
  const state = await readCliState(config);
  const shim = shimPath(config);
  const launcher = launcherPath(config, o.platform);
  const errOn = colourOn(o.stderr, o.env);
  if (state && dirname(state.dir) !== cliRoot(config)) o.stderr?.write(`${line("progress", C98(state.dir), errOn)}\n`);
  const copies = await removeCliCopies({ config, keep: [], stderr: o.stderr, removeRoot: true, env: o.env });
  // GH-1012 item 2: only the two paths this CLI derives are ever removed. The record's own paths are trusted only when
  // they are exactly those; any other path is refused and named, so a tampered `cli.json` can never aim the deletion at
  // a file of its choosing. When the record names another path, our own shim and launcher are still recognised by their
  // content (GH-1005 D9).
  const recordedShim = state && state.shim === shim ? state.shimSha256 : null;
  const recordedLauncher = state && state.launcher === launcher ? state.launcherSha256 : null;
  if (state && state.shim !== shim) o.stderr?.write(`${line("progress", C100(state.shim), errOn)}\n`);
  if (state && state.launcher !== launcher) o.stderr?.write(`${line("progress", C100(state.launcher), errOn)}\n`);
  let owned = false;
  if (recordedShim !== null) {
    await removeOwnedFile(shim, recordedShim);
    owned = true;
  } else if (await isShimFile(shim)) {
    await rm(shim, { force: true });
    owned = true;
  }
  if (recordedLauncher !== null) {
    await removeOwnedFile(launcher, recordedLauncher);
    owned = true;
  } else if (await isOurLauncher(launcher, shim)) {
    await rm(launcher, { force: true });
    owned = true;
  }
  if (state?.path) await removePathLine(state.path.file, state.path.line).catch(() => undefined);
  await rm(cliStatePath(config), { force: true });
  return state !== null || owned || copies > 0;
}
