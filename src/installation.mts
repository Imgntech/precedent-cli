// GH-1002: the installer for the decision-librarian skill and the MCP connection, and the ownership record that
// `setup`, `upgrade` and `uninstall` work from. The record is one file per machine, at `<configDir>/installation.json`,
// keyed by skills path and by assistant id so a shared skill is stored once.
//
// The skill comes from the deployment's own bundle, fetched over the redirect-refusing request and checked against the
// record before anything is written, so it always matches the server that will read it. Every path this CLI writes or
// deletes is the one it derives from an assistant id, not one the record names, and every client command runs as an
// argv array under a timeout.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  ASSISTANT_NAME, BINARY, binaryOnPath, clientArgv, configFolder, hookSettingsPath, isAssistant, isScope, mcpAdd, mcpConfigPath, mcpGet, mcpRemove, mcpUrl, needsBinary, opencodeSkillPaths,
  SERVER_NAME, hookPluginPath, serverPluginPath, skillPath, settingsPath, type Assistant, type Scope,
} from "./assistants.mjs";
import {
  C39, C62, C63C, C74, C74_CURRENT, C75, C75_SILENT, C75_TIMEOUT, C75_UNSAFE, C76, C78, C79, C80, C81, C81_FILE, C81_PARENT, C82, C83,
  C85, C86, C89, C91, C92, C97, C99, C123, C124, C125,
} from "./copy.mjs";
import { hooksOff, removePrecedentHooks, runHooksOn } from "./hooks-install.mjs";
import { request } from "./http.mjs";
import { BUNDLE_MAX_BYTES, BUNDLE_TIMEOUT_MS, CLIENT_TIMEOUT_MS, TEMP_NAME_TRIES } from "./limits.mjs";
import { commandLog } from "./log.mjs";
import { cacheDir, configDir, logPath, type Env } from "./paths.mjs";
import { hookPlugin, pluginKind, serverPlugin, type PluginKind } from "./plugin.mjs";
import { parseDeployment } from "./sign-in.mjs";
import { type Output } from "./terminal.mjs";
import { colourOn, line } from "./style.mjs";
import { sha256, writeFileAtomic, type WriteRefusal } from "./write-file.mjs";

// ---- the record ----------------------------------------------------------------------------------

export const INSTALLATION_SCHEMA = "precedent-installation/1";

export type McpRecord = { serverName: string; endpoint: string; scope: Scope; owned: boolean };
export type PluginRecord = { path: string; sha256: string };
/** `root` is present only for project scope: the absolute, normalised repository root the skill was written under. */
export type AssistantRecord = {
  scope: Scope;
  root?: string;
  skill: string;
  mcp: McpRecord;
  /** `file` is the settings file for Claude Code and Codex; OpenCode's hook is a plugin, so it carries none (settled 1). */
  hooks: { installed: boolean; file?: string };
  /** GH-1003: OpenCode's two generated plugin files. Present for an OpenCode entry only. */
  plugins?: { server: PluginRecord; hook?: PluginRecord };
};
export type SkillRecord = { sha256: string; users: string[] };
export type Installation = {
  schema: typeof INSTALLATION_SCHEMA;
  cliVersion: string;
  bundleVersion: string;
  deployment: string;
  skills: Record<string, SkillRecord>;
  assistants: Record<string, AssistantRecord>;
};

export const installationPath = (config: string): string => join(config, "installation.json");

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const unique = <T,>(items: T[]): T[] => [...new Set(items)];

/** Whether a path has a `.` or `..` segment, on either separator. */
const hasDotSegment = (path: string): boolean => path.split(/[\\/]/).some((segment) => segment === "." || segment === "..");

/** GH-1003: an OpenCode record's plugin paths, derived from the scope and root and compared exactly (settled 3). */
function parsePlugins(plugins: unknown, env: Env, root: string, scope: Scope, installed: boolean): boolean {
  if (!isPlainObject(plugins)) return false;
  const server = plugins.server;
  if (!isPlainObject(server) || typeof server.path !== "string" || typeof server.sha256 !== "string") return false;
  if (server.path !== serverPluginPath("opencode", env, root, scope)) return false;
  const hook = plugins.hook;
  if (hook === undefined) return installed === false;
  if (!isPlainObject(hook) || typeof hook.path !== "string" || typeof hook.sha256 !== "string") return false;
  if (hook.path !== hookPluginPath("opencode", env, root, scope)) return false;
  return installed === true;
}

/**
 * A record this CLI can work from. The skill paths it names are not trusted: for a known assistant the only legal path
 * is the one this environment derives from the assistant id, its scope and, for project scope, the recorded root, so a
 * record can never point the CLI at a file outside a skill path (settled ruling 1). OpenCode may also name the derived
 * path of Claude Code (only when `$CLAUDE_CONFIG_DIR` is unset, settled 13) or Codex, the skill it may adopt; its
 * plugin paths are derived and checked the same way. An unknown assistant id is tolerated, needs no derived path, and
 * is never deleted; a known assistant's hooks file must be the one this environment derives from `hookSettingsPath`
 * (or, for a project entry CLI 0.2.0 wrote, the user path `settingsPath` names), not for OpenCode, whose hook is a
 * plugin, and the deployment must be a real deployment origin.
 */
export function parseInstallation(value: unknown, env: Env): Installation | null {
  if (!isPlainObject(value) || value.schema !== INSTALLATION_SCHEMA) return null;
  if (typeof value.cliVersion !== "string" || typeof value.bundleVersion !== "string" || typeof value.deployment !== "string") return null;
  const deployment = parseDeployment(value.deployment);
  if (deployment === null) return null;
  if (!isPlainObject(value.skills) || !isPlainObject(value.assistants)) return null;
  const skills = value.skills;
  for (const [path, entry] of Object.entries(skills)) {
    if (!path) return null;
    if (!isPlainObject(entry) || typeof entry.sha256 !== "string") return null;
    if (!Array.isArray(entry.users) || !entry.users.every((u) => typeof u === "string")) return null;
  }
  const derived = new Set<string>();
  for (const [id, entry] of Object.entries(value.assistants)) {
    if (!isPlainObject(entry) || typeof entry.scope !== "string" || !isScope(entry.scope)) return null;
    if (typeof entry.skill !== "string") return null;
    const mcp = entry.mcp;
    if (!isPlainObject(mcp) || typeof mcp.serverName !== "string" || typeof mcp.endpoint !== "string" || typeof mcp.scope !== "string" || !isScope(mcp.scope) || typeof mcp.owned !== "boolean") return null;
    const hooks = entry.hooks;
    if (!isPlainObject(hooks) || typeof hooks.installed !== "boolean") return null;
    // OpenCode's hook is a plugin, not a settings file, so its record carries no `hooks.file` (settled 1).
    if (id !== "opencode" && typeof hooks.file !== "string") return null;
    if (!isAssistant(id)) continue;
    // The one legal root for this entry's scope, when it is a project scope.
    let root = "";
    if (entry.scope === "project") {
      const recorded = entry.root;
      if (typeof recorded !== "string" || !isAbsolute(recorded) || hasDotSegment(recorded) || join(recorded) !== recorded) return null;
      root = recorded;
    }
    let path: string;
    if (id === "opencode") {
      const allowed = opencodeSkillPaths(env, root, entry.scope).map((candidate) => candidate.path);
      if (!allowed.includes(entry.skill)) return null;
      if (!parsePlugins(entry.plugins, env, root, entry.scope, hooks.installed)) return null;
      path = entry.skill;
    } else {
      path = skillPath(id, env, root, entry.scope);
      if (entry.skill !== path) return null;
      // GH-1049: a project entry's hooks file is the repository file this environment derives; a record written by
      // CLI 0.2.0 for a project entry holds the user path instead, which is accepted so it still loads.
      if (hooks.file !== hookSettingsPath(id, env, root, entry.scope) && hooks.file !== settingsPath(id, env)) return null;
    }
    if (!isPlainObject(skills[path])) return null;
    derived.add(path);
  }
  // Every skills key must be a derived skill path, except one another CLI's assistant owns: that is tolerated, but
  // only when every user is an unknown id and there is at least one, so an empty user list can never name a file to
  // delete. This CLI writes and deletes only the derived paths (ruling 1).
  for (const [path, entry] of Object.entries(skills)) {
    if (derived.has(path)) continue;
    const users = (entry as { users: string[] }).users;
    if (users.length === 0 || !users.every((u) => !isAssistant(u))) return null;
  }
  // GH-1007: the record reads back with the normalised origin, so a record written with a trailing slash or an
  // upper-case host names a plain origin everywhere below.
  return { ...value, deployment } as unknown as Installation;
}

export type InstallationRead = { state: "none" } | { state: "invalid" } | { state: "ok"; record: Installation };

/** Reads the record. `none` when it is absent, `invalid` when it cannot be read, is not JSON, or fails the shape check. */
export async function readInstallation(config: string, env: Env): Promise<InstallationRead> {
  let text: string;
  try {
    text = await readFile(installationPath(config), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" };
    return { state: "invalid" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: "invalid" };
  }
  const record = parseInstallation(value, env);
  return record ? { state: "ok", record } : { state: "invalid" };
}

/**
 * Writes the record, mode 0o600, only when its bytes have changed, so a run that changed nothing leaves the file
 * untouched. Resolves true when it wrote. GH-1007: a refused write throws the refusal's message and never renames the
 * temp file into place; the writer is a parameter so a test can make it refuse.
 */
export async function writeInstallation(config: string, record: Installation, write: typeof writeFileAtomic = writeFileAtomic): Promise<boolean> {
  const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8");
  if ((await readFile(installationPath(config)).catch(() => null))?.equals(bytes)) return false;
  await mkdir(config, { recursive: true, mode: 0o700 });
  const tmp = `${installationPath(config)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const written = await write(tmp, bytes);
    if (!written.ok) throw new Error(refusalMessage(written.refusal, tmp));
    await rename(tmp, installationPath(config));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  return true;
}

const clone = (record: Installation): Installation => JSON.parse(JSON.stringify(record)) as Installation;

export function emptyInstallation(cliVersion: string, bundleVersion: string, deployment: string): Installation {
  return { schema: INSTALLATION_SCHEMA, cliVersion, bundleVersion, deployment, skills: {}, assistants: {} };
}

// ---- the bundle ----------------------------------------------------------------------------------

export class BundleError extends Error {}

export const SKILL_FILE_NAME = "plugins/precedent/skills/decision-librarian/SKILL.md";
const BUNDLE_FILE_NAMES = [
  ".claude-plugin/marketplace.json",
  ".agents/plugins/marketplace.json",
  "plugins/precedent/.claude-plugin/plugin.json",
  "plugins/precedent/.codex-plugin/plugin.json",
  "plugins/precedent/.mcp.json",
  SKILL_FILE_NAME,
];
const MARKETPLACE = /^precedent-[a-f0-9]{12}$/;
const SKILL_PREFIX = "---\nname: decision-librarian\n";

export type Bundle = { version: string; deployment: string; files: Record<string, string> };

/** The bundle's shape as `integrationBundle` produces it, or a BundleError naming what is wrong. */
export function validateBundle(value: unknown, deployment: string): Bundle {
  if (!isPlainObject(value)) throw new BundleError("not an object");
  const { version, baseUrl, marketplace, files, hashes } = value;
  if (typeof version !== "string" || !version) throw new BundleError("version");
  if (baseUrl !== deployment) throw new BundleError("baseUrl");
  if (typeof marketplace !== "string" || !MARKETPLACE.test(marketplace)) throw new BundleError("marketplace");
  if (!isPlainObject(files) || !isPlainObject(hashes)) throw new BundleError("files");
  const names = Object.keys(files);
  if (names.length !== BUNDLE_FILE_NAMES.length || !BUNDLE_FILE_NAMES.every((name) => name in files)) throw new BundleError("files");
  for (const name of BUNDLE_FILE_NAMES) {
    const content = files[name];
    if (typeof content !== "string") throw new BundleError(name);
    if (hashes[name] !== sha256(Buffer.from(content, "utf8"))) throw new BundleError(`${name} hash`);
  }
  if (!(files[SKILL_FILE_NAME] as string).startsWith(SKILL_PREFIX)) throw new BundleError("skill");
  return { version, deployment, files: files as Record<string, string> };
}

/** Fetches `<deployment>/integrations/precedent`, capped and with a timeout, and validates it. */
export async function fetchBundle(deployment: string, cliVersion: string): Promise<Bundle> {
  const answer = await request(`${deployment}/integrations/precedent`, { cliVersion, timeoutMs: BUNDLE_TIMEOUT_MS, maxBytes: BUNDLE_MAX_BYTES });
  if (answer.status !== 200) throw new BundleError("status");
  return validateBundle(answer.json, deployment);
}

// ---- reading and running a client's MCP entry ----------------------------------------------------

export type McpRead =
  | { kind: "absent" }
  | { kind: "no-binary" }
  | { kind: "present"; endpoint: string | null; scope: Scope | null }
  | { kind: "error"; message: string };

const ABSENT = /not found|no mcp server|does not exist/i;

type RunResult = { code: number; stdout: string; stderr: string };

/**
 * Runs a client command as an argv array, never through a shell, in the working folder given. A command that outlives
 * CLIENT_TIMEOUT_MS is killed and reported as a client failure (ruling 7).
 */
function run(argv: string[], env: Env, cwd: string, timeoutMs: number = CLIENT_TIMEOUT_MS): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: env as unknown as NodeJS.ProcessEnv, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: RunResult) => { if (settled) return; settled = true; clearTimeout(timer); resolveRun(result); };
    const timer = setTimeout(() => { child.kill(); finish({ code: 1, stdout, stderr: C75_TIMEOUT }); }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); });
    child.once("close", (code) => finish({ code: code ?? 1, stdout, stderr }));
  });
}

/** The first `URL:` line, read case-insensitively, or null. */
function urlLine(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*url\s*:\s*(.+?)\s*$/i.exec(line);
    if (match) return match[1];
  }
  return null;
}

/** The `Scope:` line's value as a scope token (`User config` becomes `user`), or null when it is not one. */
function scopeLine(stdout: string): Scope | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*scope\s*:\s*(.+?)\s*$/i.exec(line);
    if (match) {
      const word = match[1].replace(/\s+config$/i, "").trim().toLowerCase();
      return isScope(word) ? word : null;
    }
  }
  return null;
}

/**
 * The live MCP entry named precedent: `codex mcp get precedent --json` read from `transport.url`, `claude mcp get
 * precedent` read from the first `URL:` line and the `Scope:` line. A non-zero exit whose stderr says the entry is
 * missing is `absent`; any other non-zero exit is `error`. An entry with no readable address is `present` with null.
 */
export async function readMcpEntry(assistant: Assistant, env: Env, cwd: string, platform: NodeJS.Platform, timeoutMs: number = CLIENT_TIMEOUT_MS): Promise<McpRead> {
  const binary = await binaryOnPath(assistant, env, platform);
  if (!binary) return { kind: "no-binary" };
  const command = mcpGet(assistant);
  // GH-1003: OpenCode has no `mcp get`, and no caller reaches this for it; treat a missing command as no binary.
  if (!command) return { kind: "no-binary" };
  const argv = clientArgv(platform, binary, command);
  if (!argv) return { kind: "error", message: C75_UNSAFE };
  const result = await run(argv, env, cwd, timeoutMs);
  if (result.code !== 0) {
    if (ABSENT.test(result.stderr)) return { kind: "absent" };
    return { kind: "error", message: result.stderr.trim() || C75_SILENT };
  }
  if (assistant === "codex") {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      parsed = null;
    }
    const url = (parsed as { transport?: { url?: unknown } } | null)?.transport?.url;
    return { kind: "present", endpoint: typeof url === "string" && url ? url : null, scope: null };
  }
  return { kind: "present", endpoint: urlLine(result.stdout), scope: scopeLine(result.stdout) };
}

// ---- GH-1087: Antigravity direct mcp_config.json management --------------------------------------

type AntigravityMcpFile =
  | { state: "missing" }
  | { state: "refused"; message: string }
  | { state: "ok"; value: Record<string, unknown>; bytes: Buffer; mode: number; hasEntry: boolean; endpoint: string | null };

async function readAntigravityMcpConfig(path: string): Promise<AntigravityMcpFile> {
  const info = await lstat(path).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? null : Promise.reject(err)));
  if (!info) return { state: "missing" };
  if (info.isSymbolicLink()) return { state: "refused", message: C81(path) };
  if (info.isDirectory() || !info.isFile()) return { state: "refused", message: C81_FILE(path) };
  const bytes = await readFile(path);
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { state: "refused", message: C39(path) };
  }
  if (!isPlainObject(value)) return { state: "refused", message: C39(path) };
  if (Object.hasOwn(value, "mcpServers") && !isPlainObject(value.mcpServers)) return { state: "refused", message: C39(path) };
  const servers = Object.hasOwn(value, "mcpServers") ? (value.mcpServers as Record<string, unknown>) : null;
  if (!servers || !Object.hasOwn(servers, SERVER_NAME)) {
    return { state: "ok", value, bytes, mode: info.mode & 0o777, hasEntry: false, endpoint: null };
  }
  const entry = servers[SERVER_NAME];
  const endpoint = isPlainObject(entry)
    ? typeof entry.url === "string" && entry.url
      ? entry.url
      : typeof entry.serverUrl === "string" && entry.serverUrl
        ? entry.serverUrl
        : null
    : null;
  return { state: "ok", value, bytes, mode: info.mode & 0o777, hasEntry: true, endpoint };
}

/** GH-1087: reads Antigravity's `mcp_config.json` directly (no `agy` subprocess). Reads both `url` and legacy `serverUrl`. */
export async function readAntigravityMcp(env: Env, root: string, scope: Scope): Promise<McpRead> {
  const file = await readAntigravityMcpConfig(mcpConfigPath("antigravity", env, root, scope));
  if (file.state === "missing") return { kind: "absent" };
  if (file.state === "refused") return { kind: "error", message: file.message };
  if (!file.hasEntry) return { kind: "absent" };
  return { kind: "present", endpoint: file.endpoint, scope };
}

async function backupOnce(path: string, bytes: Buffer, mode: number): Promise<void> {
  const backup = `${path}.precedent.bak`;
  let tmp = "";
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  for (let tries = 1; ; tries += 1) {
    tmp = `${backup}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      handle = await open(tmp, "wx", mode);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || tries >= TEMP_NAME_TRIES) throw err;
    }
  }
  try {
    await handle.chmod(mode);
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (err) {
    await handle.close().catch(() => undefined);
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  await handle.close();
  try {
    await link(tmp, backup);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    await rm(tmp, { force: true });
  }
}

async function writeAntigravityMcp(path: string, url: string): Promise<{ written: boolean; path: string; sha256: string } | Error> {
  const current = await readAntigravityMcpConfig(path);
  if (current.state === "refused") return new Error(current.message);
  const existing = current.state === "ok" ? current.value : {};
  const servers = Object.hasOwn(existing, "mcpServers") && isPlainObject(existing.mcpServers) ? existing.mcpServers : {};
  const nextServers = Object.fromEntries([...Object.entries(servers).filter(([k]) => k !== SERVER_NAME), [SERVER_NAME, { url }]]);
  const nextObj = Object.hasOwn(existing, "mcpServers")
    ? Object.fromEntries(Object.entries(existing).map(([k, v]) => [k, k === "mcpServers" ? nextServers : v]))
    : Object.fromEntries([...Object.entries(existing), ["mcpServers", nextServers]]);
  const nextBytes = Buffer.from(`${JSON.stringify(nextObj, null, 2)}\n`, "utf8");
  const nextHash = sha256(nextBytes);
  if (current.state === "ok" && current.bytes.equals(nextBytes)) return { written: false, path, sha256: nextHash };
  if (current.state === "ok") await backupOnce(path, current.bytes, current.mode);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const written = await writeFileAtomic(path, nextBytes, current.state === "ok" ? { expectedHash: sha256(current.bytes) } : {});
  if (!written.ok) return new Error(refusalMessage(written.refusal, path));
  return { written: true, path, sha256: written.sha256 };
}

async function removeAntigravityMcp(path: string, onlyEndpoint?: string): Promise<{ removed: boolean } | Error> {
  const current = await readAntigravityMcpConfig(path);
  if (current.state === "missing") return { removed: false };
  if (current.state === "refused") return new Error(current.message);
  if (!current.hasEntry) return { removed: false };
  if (onlyEndpoint !== undefined && current.endpoint !== onlyEndpoint) return { removed: false };
  const servers = current.value.mcpServers as Record<string, unknown>;
  const kept = Object.entries(servers).filter(([k]) => k !== SERVER_NAME);
  const nextObj = kept.length === 0
    ? Object.fromEntries(Object.entries(current.value).filter(([k]) => k !== "mcpServers"))
    : Object.fromEntries(Object.entries(current.value).map(([k, v]) => [k, k === "mcpServers" ? Object.fromEntries(kept) : v]));
  const nextBytes = Buffer.from(`${JSON.stringify(nextObj, null, 2)}\n`, "utf8");
  const written = await writeFileAtomic(path, nextBytes, { expectedHash: sha256(current.bytes) });
  if (!written.ok) return new Error(refusalMessage(written.refusal, path));
  return { removed: true };
}

// ---- shared reporting ----------------------------------------------------------------------------

/**
 * Where each kind of line goes: the plan, progress, prompts and errors to stderr; outcomes to stdout, or stderr under
 * --json. In setup's interactive flow (GH-1015) a clack-backed Human draws them all on stderr instead.
 */
export type Human = {
  json: boolean;
  stdout: Output;
  stderr: Output;
  progress(text: string): void;
  outcome(text: string): void;
  err(text: string): void;
};

export function humanFor(o: { stdout: Output; stderr: Output; json?: boolean; env: Env }): Human {
  // GH-1014: colour is decided per stream. Under --json every human line goes to stderr, so it takes stderr's colour.
  const stdoutOn = colourOn(o.stdout, o.env);
  const stderrOn = colourOn(o.stderr, o.env);
  return {
    json: o.json === true,
    stdout: o.stdout,
    stderr: o.stderr,
    progress: (text) => void o.stderr.write(`${line("progress", text, stderrOn)}\n`),
    outcome: (text) => void (o.json ? o.stderr : o.stdout).write(`${line("outcome", text, o.json ? stderrOn : stdoutOn)}\n`),
    err: (text) => void o.stderr.write(`${line("error", text, stderrOn)}\n`),
  };
}

/** The message for a refused write, one per kind (settled ruling 8). */
const refusalMessage = (refusal: WriteRefusal, path: string): string => {
  switch (refusal) {
    case "changed": return C82(path);
    case "parent": return C81_PARENT(path);
    case "symlink": return C81(path);
    default: return C81_FILE(path);
  }
};

/**
 * GH-1003: writes a generated plugin when its bytes differ from what is there, and reports the generator's hash when
 * they already match (rule 8, so an unchanged file is never rewritten). Refusals use the same messages as the skill.
 */
async function writePlugin(pre: { path: string; hash: string | null; exists: boolean }, bytes: Buffer): Promise<{ written: boolean; path: string; sha256: string } | Error> {
  const hash = sha256(bytes);
  if (pre.exists && pre.hash === hash) return { written: false, path: pre.path, sha256: hash };
  await mkdir(dirname(pre.path), { recursive: true, mode: 0o700 });
  const written = await writeFileAtomic(pre.path, bytes, pre.exists && pre.hash !== null ? { expectedHash: pre.hash } : {});
  if (!written.ok) return new Error(refusalMessage(written.refusal, pre.path));
  return { written: true, path: pre.path, sha256: written.sha256 };
}

/** GH-1003: one recorded plugin, refreshed from the generator (rule 8): adopt, rewrite, or refuse a hand-edited file. */
async function refreshPlugin(kind: PluginKind, rec: PluginRecord, bytes: Buffer, files: { path: string; sha256: string }[]): Promise<{ code: string; message: string } | null> {
  const hash = sha256(bytes);
  const info = await lstat(rec.path).catch(() => null);
  if (!info) {
    const placed = await writePlugin({ path: rec.path, hash: null, exists: false }, bytes);
    if (placed instanceof Error) return { code: "plugin", message: placed.message };
    rec.sha256 = placed.sha256;
    files.push({ path: rec.path, sha256: placed.sha256 });
    return null;
  }
  if (info.isSymbolicLink()) return { code: "plugin", message: C81(rec.path) };
  if (info.isDirectory() || !info.isFile()) return { code: "plugin", message: C81_FILE(rec.path) };
  const text = await readFile(rec.path, "utf8");
  if (pluginKind(text) !== kind) return { code: "plugin", message: C80(rec.path) };
  const current = sha256(Buffer.from(text, "utf8"));
  if (current === hash) { rec.sha256 = hash; return null; }
  if (current !== rec.sha256) return { code: "plugin", message: C82(rec.path) };
  const written = await writeFileAtomic(rec.path, bytes, { expectedHash: rec.sha256 });
  if (!written.ok) return { code: "plugin", message: refusalMessage(written.refusal, rec.path) };
  rec.sha256 = written.sha256;
  files.push({ path: rec.path, sha256: written.sha256 });
  return null;
}

// ---- install -------------------------------------------------------------------------------------

export type PlanAssistant = {
  id: Assistant;
  scope: Scope;
  hooks: boolean;
  /**
   * GH-1015 item 5: set when a live connection at another address will be replaced, to that endpoint, or null when
   * the address could not be read. Absent when there is no connection to replace. It reaches `--json`'s plan.
   */
  replaces?: string | null;
};
export type InstallPlan = { assistants: PlanAssistant[] };

/**
 * GH-1015 item 5: the endpoint of a live connection at another address, null when it exists but has no readable
 * address, or undefined when it is ours or there is no entry. A connection at our own address is never replaced.
 */
export function replacementOf(mcp: McpRead, ourUrl: string): string | null | undefined {
  if (mcp.kind !== "present" || mcp.endpoint === ourUrl) return undefined;
  return mcp.endpoint;
}

export type InstallOptions = {
  env: Env;
  cwd: string;
  /**
   * The repository root for project scope (GH-1015 item 2): the folder holding `.precedent.json`, else the git
   * top-level folder `projectRoot` returns. Setup refuses a project-scope run with neither with C-107, so there is no
   * working-folder fallback.
   */
  root: string;
  cliVersion: string;
  deployment: string;
  /** GH-1003: the real paths of the running precedent.mjs and of node, baked into OpenCode's plugins. */
  cliPath: string;
  nodePath: string;
  plan: InstallPlan;
  human: Human;
  platform: NodeJS.Platform;
  /**
   * GH-1015 item 5: the live MCP entry for each chosen assistant, read once by the caller (setup), so the plan and the
   * removal agree and no second `mcp get` runs. Absent, each entry is read here as before.
   */
  live?: ReadonlyMap<Assistant, McpRead>;
  /** How long a client command may run before it is killed; tests pass a short one. */
  clientTimeoutMs?: number;
};

export type InstallOutcome = {
  exit: number;
  bundleVersion: string | null;
  record: Installation | null;
  installed: Assistant[];
  current: Assistant[];
  files: { path: string; sha256: string }[];
  commands: string[][];
  error: { code: string; message: string } | null;
  /** True when this run wrote a file or ran a client command. */
  changed: boolean;
};

/**
 * GH-1007 (criterion 2): a scope change abandons the skill file the old record named. This deletes it only when it is
 * still the plain regular file Precedent wrote: a symlink, a folder, another kind of entry or different bytes are left
 * in place and reported once with C-91, so an abandoned record can never destroy a person's file. A missing file is not
 * an error. The lstat check precedes any read, so a symbolic link is never followed.
 */
async function deleteAbandonedSkill(path: string, recordedSha256: string, human: Human): Promise<void> {
  const info = await lstat(path).catch(() => null);
  if (!info) return;
  if (info.isSymbolicLink() || !info.isFile()) {
    human.err(C91(path));
    return;
  }
  const bytes = await readFile(path).catch(() => null);
  if (!bytes || sha256(bytes) !== recordedSha256) {
    human.err(C91(path));
    return;
  }
  await rm(path, { force: true });
}

/**
 * Installs the skill and the connection for each chosen assistant, in the order settled detail 2 gives: read and
 * validate the bundle; refuse before any write for an unmanaged skill; write the skill and record it with `owned:
 * false`; then, when no entry was found, run `mcp add` and set `owned: true`. A live connection at another address is
 * replaced rather than refused (GH-1015 item 5): the client's `mcp remove` runs first, before this assistant's skill is
 * written, then the usual `mcp add`. A failing remove stops with C-75 and leaves the entry in place.
 */
export async function installPlan(o: InstallOptions): Promise<InstallOutcome> {
  const config = configDir(o.env);
  const base: InstallOutcome = { exit: 1, bundleVersion: null, record: null, installed: [], current: [], files: [], commands: [], error: null, changed: false };
  const fail = (code: string, message: string, over: Partial<InstallOutcome> = {}): InstallOutcome => {
    o.human.err(message);
    return { ...base, ...over, exit: 1, error: { code, message }, changed: (over.files ?? []).length > 0 || (over.commands ?? []).length > 0 };
  };

  const state = await readInstallation(config, o.env);
  if (state.state === "invalid") return fail("record", C79(installationPath(config)));

  let bundle: Bundle;
  try {
    bundle = await fetchBundle(o.deployment, o.cliVersion);
  } catch {
    return fail("bundle", C83(o.deployment));
  }

  const record = state.state === "ok" ? clone(state.record) : emptyInstallation(o.cliVersion, bundle.version, o.deployment);
  record.cliVersion = o.cliVersion;
  record.bundleVersion = bundle.version;
  record.deployment = o.deployment;
  // The project root is normalised, so a recorded `entry.root` passes the record's own check for a project scope.
  const projRoot = resolve(o.root);
  const skillBytes = Buffer.from(bundle.files[SKILL_FILE_NAME], "utf8");
  const skillHash = sha256(skillBytes);
  const ourUrl = mcpUrl(o.deployment);

  // Refusals first, before the skill and the record are written. GH-1049: for a moved assistant this pass also removes
  // the old hooks, so a file that cannot be changed stops the run with nothing written.
  type PluginPre = { kind: PluginKind; path: string; hash: string | null; exists: boolean };
  type Pre = {
    plan: PlanAssistant;
    path: string;
    hash: string | null;
    exists: boolean;
    entry: boolean;
    binary: string;
    /** GH-1003: OpenCode's plugin files at the chosen location. Empty for the other clients. */
    plugins: PluginPre[];
    /** GH-1003: the recorded OpenCode plugin files an earlier scope or root left behind, to delete. */
    stale: { kind: PluginKind; path: string }[];
    /** GH-1015 item 5: the live MCP entry, read once by the caller; empty for OpenCode. */
    mcp: McpRead;
    /** GH-1015 item 5: the endpoint a live connection at another address holds, or null when unreadable. */
    replaces: string | null | undefined;
    /** GH-1049: the recorded hooks file to move Precedent's handlers out of, when a scope or root change moves them. */
    moveHooksFrom: string | null;
    /** GH-1087: Antigravity's older mcp_config.json path to clean up on a scope or root move. */
    moveMcpFrom: { path: string; endpoint: string } | null;
  };
  const pre: Pre[] = [];
  for (const plan of o.plan.assistants) {
    if (plan.id === "opencode") {
      // OpenCode needs no binary and runs no `opencode` command (decision 4), so its connection is the plugin.
      const candidates = opencodeSkillPaths(o.env, projRoot, plan.scope);
      const previous = record.assistants["opencode"];
      // Adopt a skill already recorded for Claude Code or Codex rather than write a second copy (decision 3, settled 13).
      const chosen = previous && candidates.some((c) => c.path === previous.skill) && isPlainObject(record.skills[previous.skill])
        ? previous.skill
        : (candidates.map((c) => c.path).find((path) => isPlainObject(record.skills[path])) ?? skillPath("opencode", o.env, projRoot, plan.scope));
      const info = await lstat(chosen).catch(() => null);
      let hash: string | null = null;
      if (info) {
        if (info.isSymbolicLink()) return fail("skill", C81(chosen));
        if (info.isDirectory() || !info.isFile()) return fail("skill", C81_FILE(chosen));
        hash = sha256(await readFile(chosen));
        const known = record.skills[chosen];
        if (!known) return fail("skill", C80(chosen));
        if (hash !== known.sha256) return fail("skill", C82(chosen));
      }
      const pluginPaths: PluginPre[] = [];
      for (const kind of ["server", "hook"] as PluginKind[]) {
        const path = kind === "server" ? serverPluginPath("opencode", o.env, projRoot, plan.scope) : hookPluginPath("opencode", o.env, projRoot, plan.scope);
        const pluginInfo = await lstat(path).catch(() => null);
        if (!pluginInfo) { pluginPaths.push({ kind, path, hash: null, exists: false }); continue; }
        if (pluginInfo.isSymbolicLink()) return fail("plugin", C81(path));
        if (pluginInfo.isDirectory() || !pluginInfo.isFile()) return fail("plugin", C81_FILE(path));
        const text = await readFile(path, "utf8");
        const pluginHash = sha256(Buffer.from(text, "utf8"));
        const recorded = previous?.plugins?.[kind];
        // An existing file must be ours: the recorded plugin, or a file carrying this kind's marker (settled 12).
        if (recorded && recorded.path === path) {
          if (pluginHash !== recorded.sha256) return fail("plugin", C82(path));
        } else if (pluginKind(text) !== kind) {
          return fail("plugin", C80(path));
        }
        pluginPaths.push({ kind, path, hash: pluginHash, exists: true });
      }
      // Decision 6: an entry at another scope or root has its plugin files deleted, under marker and hash, first.
      const stale: { kind: PluginKind; path: string }[] = [];
      if (previous && (previous.scope !== plan.scope || (plan.scope === "project" && previous.root !== projRoot))) {
        for (const kind of ["server", "hook"] as PluginKind[]) {
          const recorded = previous.plugins?.[kind];
          if (!recorded) continue;
          const staleInfo = await lstat(recorded.path).catch(() => null);
          if (!staleInfo) continue;
          if (staleInfo.isSymbolicLink()) return fail("plugin", C81(recorded.path));
          if (staleInfo.isDirectory() || !staleInfo.isFile()) return fail("plugin", C81_FILE(recorded.path));
          const text = await readFile(recorded.path, "utf8");
          if (pluginKind(text) !== kind) return fail("plugin", C80(recorded.path));
          if (sha256(Buffer.from(text, "utf8")) !== recorded.sha256) return fail("plugin", C82(recorded.path));
          stale.push({ kind, path: recorded.path });
        }
      }
      pre.push({ plan, path: chosen, hash, exists: info !== null, entry: true, binary: "", plugins: pluginPaths, stale, mcp: { kind: "absent" }, replaces: undefined, moveHooksFrom: null, moveMcpFrom: null });
      continue;
    }
    let binary = "";
    if (needsBinary(plan.id)) {
      const foundBin = await binaryOnPath(plan.id, o.env, o.platform);
      if (!foundBin) return fail("binary", C78(ASSISTANT_NAME[plan.id], configFolder(plan.id, o.env), BINARY[plan.id]));
      binary = foundBin;
    }
    // GH-1015 item 5: the caller (setup) reads the live entry once and hands it here, so no second `mcp get` runs. A
    // connection at another address is replaced below, not refused. GH-1087: Antigravity reads mcp_config.json directly.
    const mcp = o.live?.get(plan.id) ?? (plan.id === "antigravity"
      ? await readAntigravityMcp(o.env, projRoot, plan.scope)
      : await readMcpEntry(plan.id, o.env, o.cwd, o.platform, o.clientTimeoutMs));
    if (mcp.kind === "no-binary") return fail("binary", C78(ASSISTANT_NAME[plan.id], configFolder(plan.id, o.env), BINARY[plan.id]));
    if (mcp.kind === "error") return fail("mcp", plan.id === "antigravity" ? mcp.message : C75(ASSISTANT_NAME[plan.id], mcp.message));
    const replaces = replacementOf(mcp, ourUrl);
    if (replaces !== undefined) plan.replaces = replaces;
    const path = skillPath(plan.id, o.env, projRoot, plan.scope);
    const info = await lstat(path).catch(() => null);
    let hash: string | null = null;
    if (info) {
      if (info.isSymbolicLink()) return fail("skill", C81(path));
      if (info.isDirectory() || !info.isFile()) return fail("skill", C81_FILE(path));
      hash = sha256(await readFile(path));
      const known = record.skills[path];
      if (!known) return fail("skill", C80(path));
      if (hash !== known.sha256) return fail("skill", C82(path));
    }
    // GH-1049: a change of scope or root moves this assistant's hooks. The removal runs now, in the refusals before
    // the skill and the record are written, so a file that cannot be changed stops the run with nothing written; the
    // loop below records `installed: false`.
    const previousEntry = record.assistants[plan.id];
    const hookFile = hookSettingsPath(plan.id, o.env, projRoot, plan.scope);
    const moveHooksFrom = previousEntry?.hooks.installed && previousEntry.hooks.file !== hookFile ? previousEntry.hooks.file ?? null : null;
    if (moveHooksFrom !== null) {
      const removal = await removePrecedentHooks(plan.id, moveHooksFrom);
      if (removal instanceof Error || removal === "changed") return fail("hooks", C62(logPath(cacheDir(o.env))));
      if (removal === "unusable") return fail("hooks", C39(moveHooksFrom));
    }
    // GH-1087: on an Antigravity scope/root move, pre-flight the old mcp_config.json before writing anything.
    let moveMcpFrom: { path: string; endpoint: string } | null = null;
    if (plan.id === "antigravity" && previousEntry && previousEntry.mcp.owned) {
      const oldMcpPath = mcpConfigPath("antigravity", o.env, previousEntry.root ?? "", previousEntry.scope);
      const newMcpPath = mcpConfigPath("antigravity", o.env, projRoot, plan.scope);
      if (oldMcpPath !== newMcpPath) {
        const oldCheck = await readAntigravityMcpConfig(oldMcpPath);
        if (oldCheck.state === "refused") return fail("mcp", oldCheck.message);
        moveMcpFrom = { path: oldMcpPath, endpoint: previousEntry.mcp.endpoint };
      }
    }
    pre.push({ plan, path, hash, exists: info !== null, entry: mcp.kind === "present", binary, plugins: [], stale: [], mcp, replaces, moveHooksFrom, moveMcpFrom });
  }

  const files: { path: string; sha256: string }[] = [];
  const commands: string[][] = [];
  const installed: Assistant[] = [];
  const current: Assistant[] = [];
  const writtenSkills = new Set<string>();

  for (const item of pre) {
    const id = item.plan.id;
    let did = false;
    // Every file this run wrote, so a failed record write removes them (settled ruling 2, GH-1003 decision 3).
    const created: string[] = [];
    // GH-1007 (item 2): the abandoned old skill file and its recorded hash, deleted only after the record write below
    // has succeeded, so a failed write leaves the old skill on disk and the assistant keeps a skill.
    let abandoned: { path: string; sha256: string } | null = null;
    // GH-1015 item 5: a connection at another address is removed first, before anything else is written for this
    // assistant, through the client's own command and only for the server named precedent. A failure stops with C-75
    // and leaves the entry in place.
    if (item.replaces !== undefined && id !== "antigravity") {
      const command = mcpRemove(id, SERVER_NAME, item.mcp.kind === "present" ? item.mcp.scope : null);
      const argv = command && clientArgv(o.platform, item.binary, command);
      if (!command || !argv) return fail("mcp", C75(ASSISTANT_NAME[id], C75_UNSAFE), { record, files, commands, bundleVersion: bundle.version });
      commands.push(command);
      const removed = await run(argv, o.env, o.cwd, o.clientTimeoutMs);
      if (removed.code !== 0) return fail("mcp", C75(ASSISTANT_NAME[id], removed.stderr.trim() || C75_SILENT), { record, files, commands, bundleVersion: bundle.version });
      did = true;
    }
    if (item.hash !== skillHash && !writtenSkills.has(item.path)) {
      // The writer refuses a parent that is not a directory, so the skill's own folder is created first (0700, like
      // hooks on), after every refusal above has been checked and the plan confirmed.
      await mkdir(dirname(item.path), { recursive: true, mode: 0o700 });
      const written = await writeFileAtomic(item.path, skillBytes, item.exists && item.hash !== null ? { expectedHash: item.hash } : {});
      if (!written.ok) return fail("skill", refusalMessage(written.refusal, item.path), { record, files, commands, bundleVersion: bundle.version });
      files.push({ path: item.path, sha256: written.sha256 });
      created.push(item.path);
      writtenSkills.add(item.path);
      did = true;
    }
    record.skills[item.path] = { sha256: skillHash, users: unique([...(record.skills[item.path]?.users ?? []), id]) };
    const previous = record.assistants[id];
    // A scope change moves this assistant's skill: drop it from the old skill's users, and the key once no user is
    // left, so the record keeps naming only derived skill paths. GH-1007 (item 2): the old file goes only after the
    // record write below succeeded, and only when it is still the bytes Precedent wrote; otherwise it is left and
    // reported. The key goes now, so the record never names a file this run abandoned.
    if (previous && previous.skill !== item.path) {
      const old = record.skills[previous.skill];
      if (old) {
        const users = old.users.filter((u) => u !== id);
        if (users.length === 0) {
          abandoned = { path: previous.skill, sha256: old.sha256 };
          delete record.skills[previous.skill];
        } else record.skills[previous.skill] = { ...old, users };
      }
    }
    if (id === "opencode") {
      // An old scope or root's plugins go first, so a hidden connection can never keep registering the server.
      for (const old of item.stale) await rm(old.path, { force: true });
      const server = item.plugins.find((p) => p.kind === "server")!;
      const serverResult = await writePlugin(server, Buffer.from(serverPlugin({ nodePath: o.nodePath, cliPath: o.cliPath, endpoint: ourUrl }), "utf8"));
      if (serverResult instanceof Error) return fail("plugin", serverResult.message, { record, files, commands, bundleVersion: bundle.version });
      if (serverResult.written) { files.push({ path: server.path, sha256: serverResult.sha256 }); created.push(server.path); did = true; }
      // The hook plugin is written only by `hooks on`; the record keeps the previous one while the location is unchanged.
      const recordedHook = item.stale.length === 0 ? previous?.plugins?.hook : undefined;
      const hook = recordedHook && item.plugins.some((p) => p.kind === "hook" && p.path === recordedHook.path) ? recordedHook : undefined;
      record.assistants[id] = {
        scope: item.plan.scope,
        ...(item.plan.scope === "project" ? { root: projRoot } : {}),
        skill: item.path,
        mcp: { serverName: SERVER_NAME, endpoint: ourUrl, scope: item.plan.scope, owned: true },
        hooks: { installed: hook !== undefined },
        plugins: { server: { path: server.path, sha256: serverResult.sha256 }, ...(hook ? { hook } : {}) },
      };
    } else {
      record.assistants[id] = {
        scope: item.plan.scope,
        ...(item.plan.scope === "project" ? { root: projRoot } : {}),
        skill: item.path,
        mcp: { serverName: SERVER_NAME, endpoint: ourUrl, scope: id === "codex" ? "user" : item.plan.scope, owned: previous?.mcp.owned ?? false },
        // GH-1049: a moved assistant's hooks were removed in the refusals above, so the record says they are off.
        hooks: { installed: item.moveHooksFrom !== null ? false : previous?.hooks.installed ?? false, file: hookSettingsPath(id, o.env, projRoot, item.plan.scope) },
      };
    }
    // Persist the record before any client command, so a failure never leaves bytes on disk with no record. If the
    // record cannot be written, the files this run wrote are removed, so nothing is left behind (settled ruling 2).
    try {
      await writeInstallation(config, record);
    } catch (err) {
      for (const path of created) await rm(path, { force: true }).catch(() => undefined);
      throw err;
    }
    // GH-1007 (item 2): the record now names the new path, so the abandoned file may go. It is deleted only when it is
    // still the plain regular file Precedent wrote; otherwise it is left in place and reported with C-91.
    if (abandoned) await deleteAbandonedSkill(abandoned.path, abandoned.sha256, o.human);
    // GH-1015 item 5: an absent entry is added, and so is one just removed, so the replacement lands on our endpoint.
    if (id === "antigravity") {
      if (item.moveMcpFrom) {
        const cleaned = await removeAntigravityMcp(item.moveMcpFrom.path, item.moveMcpFrom.endpoint);
        if (cleaned instanceof Error) return fail("mcp", cleaned.message, { record, files, commands, bundleVersion: bundle.version });
        if (cleaned.removed) did = true;
      }
      if (!item.entry || item.replaces !== undefined) {
        const target = mcpConfigPath("antigravity", o.env, projRoot, item.plan.scope);
        const written = await writeAntigravityMcp(target, ourUrl);
        if (written instanceof Error) return fail("mcp", written.message, { record, files, commands, bundleVersion: bundle.version });
        if (written.written) {
          files.push({ path: written.path, sha256: written.sha256 });
          did = true;
        }
        record.assistants[id]!.mcp.owned = true;
        await writeInstallation(config, record);
      }
    } else if (!item.entry || item.replaces !== undefined) {
      // `commands` records the logical command (`["claude", "mcp", "add", ...]`), as the JSON shape names it, not the
      // resolved path, so the output carries no home path.
      const command = mcpAdd(id, ourUrl, item.plan.scope)!;
      const argv = clientArgv(o.platform, item.binary, command);
      if (!argv) return fail("mcp", C75(ASSISTANT_NAME[id], C75_UNSAFE), { record, files, commands, bundleVersion: bundle.version });
      commands.push(command);
      const result = await run(argv, o.env, o.cwd, o.clientTimeoutMs);
      if (result.code !== 0) return fail("mcp", C75(ASSISTANT_NAME[id], result.stderr.trim() || C75_SILENT), { record, files, commands, bundleVersion: bundle.version });
      record.assistants[id]!.mcp.owned = true;
      await writeInstallation(config, record);
      did = true;
    }
    (did ? installed : current).push(id);
  }

  await writeInstallation(config, record);
  for (const plan of o.plan.assistants) o.human.outcome(installed.includes(plan.id) ? C74(ASSISTANT_NAME[plan.id]) : C74_CURRENT(ASSISTANT_NAME[plan.id]));
  return { exit: 0, bundleVersion: bundle.version, record, installed, current, files, commands, error: null, changed: files.length > 0 || commands.length > 0 };
}

// ---- upgrade and uninstall -----------------------------------------------------------------------

export type UpgradeOptions = {
  env: Env;
  cwd: string;
  cliVersion: string;
  stdout: Output;
  stderr: Output;
  json: boolean;
  yes: boolean;
  /** GH-1005: `--cli` updates the CLI's own installed copy first, even when it was not installed by npx. */
  cli?: boolean;
  deployment?: string;
  cliPath: string;
  nodePath: string;
  stdin: NodeJS.ReadableStream;
  now?: () => Date;
  platform?: NodeJS.Platform;
  /** How long a client command may run before it is killed; tests pass a short one. */
  clientTimeoutMs?: number;
  beforeRename?: (attempt: number) => void | Promise<void>;
};

export type UninstallOptions = {
  env: Env;
  cwd: string;
  cliVersion: string;
  stdout: Output;
  stderr: Output;
  json: boolean;
  yes: boolean;
  now?: () => Date;
  platform?: NodeJS.Platform;
  /** How long a client command may run before it is killed; tests pass a short one. */
  clientTimeoutMs?: number;
  beforeRename?: (attempt: number) => void | Promise<void>;
};

/**
 * A buffer for a command's output that is printed later. It passes through the destination's `isTTY` and `columns`, so
 * the lines a buffered command styles for itself, and a clack prompt sized for it, match the stream they are later
 * written to, rather than printing plain on a terminal (GH-1014; setup's sync, GH-1015).
 */
export function bufferOutput(stream: Output): Output & { text: string; isTTY?: boolean; columns?: number } {
  const source = stream as { isTTY?: boolean; columns?: number };
  let text = "";
  return {
    get isTTY() { return source.isTTY; },
    get columns() { return source.columns; },
    write: (chunk: string) => { text += chunk; return true; },
    get text() { return text; },
  };
}

const planJson = (record: Installation) =>
  Object.entries(record.assistants).map(([id, entry]) => ({ id, scope: entry.scope, hooks: entry.hooks.installed }));

function emitJson(o: { stdout: Output; json: boolean }, value: unknown): void {
  if (o.json) o.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** The assistant ids this CLI knows, and the ids another CLI recorded, in record order (ruling 2). */
const splitAssistants = (record: Installation) => {
  const ids = Object.keys(record.assistants);
  return { known: ids.filter(isAssistant), unknown: ids.filter((id) => !isAssistant(id)) };
};

/** A client command, or null when it is refused; reports the refusal itself. */
function unsafeCommand(assistant: Assistant, platform: NodeJS.Platform, binary: string, command: string[]): { argv: string[] } | { error: { code: string; message: string } } {
  const argv = clientArgv(platform, binary, command);
  if (!argv) return { error: { code: "mcp", message: C75(ASSISTANT_NAME[assistant], C75_UNSAFE) } };
  return { argv };
}

/**
 * `precedent upgrade`: with no record, the nothing-to-upgrade line and exit 0 without a network call; otherwise fetch
 * the bundle and refresh the skill, the connection and the hooks recorded. It never reads `.precedent.json`. An
 * assistant id this CLI does not know is reported and left untouched (ruling 2).
 */
export async function upgrade(o: UpgradeOptions): Promise<number> {
  const platform = o.platform ?? process.platform;
  const human = humanFor(o);
  const config = configDir(o.env);
  const log = commandLog(cacheDir(o.env, platform), "upgrade", o.cliVersion, o.now ?? (() => new Date()), o.env);
  const files: { path: string; sha256: string }[] = [];
  const commands: string[][] = [];
  const emit = (ok: boolean, deployment: string | null, bundleVersion: string | null, record: Installation | null, error: { code: string; message: string } | null) =>
    emitJson(o, { ok, command: "upgrade", deployment, bundleVersion, plan: record ? { assistants: planJson(record) } : { assistants: [] }, files, commands, error });

  try {
    const state = await readInstallation(config, o.env);
    if (state.state === "invalid") {
      const message = C79(installationPath(config));
      human.err(message);
      await log.line("failed", "record");
      emit(false, null, null, null, { code: "record", message });
      return 1;
    }
    // GH-1005 item 4: the CLI updates its own copy before the assistant refresh, so everything below points at the
    // new copy. It runs only for `--cli`, or when `setup` installed a copy, never for a plain checkout build.
    // GH-1106: a run this CLI handed to a newly installed copy carries the marker, and skips the self-update entirely,
    // so the hand-off cannot loop. `hookCli` stays the child's own `cliPath`, which already names the installed copy.
    const handedFrom = o.env.PRECEDENT_UPGRADE_FROM;
    let hookCli = o.cliPath;
    if (!handedFrom) {
      const { readCliState, upgradeCli, refreshUpdateCheck } = await import("./self.mjs");
      const cliStateBefore = await readCliState(config);
      if (o.cli === true || cliStateBefore) {
        const result = await upgradeCli({ env: o.env, platform, cliVersion: o.cliVersion, nodePath: o.nodePath, stderr: o.stderr });
        if (result.ok) {
          hookCli = result.shim;
          // GH-1005 finding 1: the check asks the version now installed, so a run that just upgraded to the newest does
          // not immediately say a newer one is available.
          const newer = await refreshUpdateCheck({ env: o.env, platform, cliVersion: result.version, now: o.now });
          if (newer) human.progress(C92(newer));
          if (result.version !== o.cliVersion) {
            // GH-1106: the rest of the refresh belongs to the new version's code, not to this process's copy of it, so
            // the whole run is handed over and the child's exit code becomes this run's. The marker above stops the
            // child updating the CLI again. `--cli` is never passed on: the child is already the installed copy.
            human.progress(C123(o.cliVersion, result.version));
            await log.line("handed_off");
            const extra = [
              ...(o.deployment !== undefined ? ["--deployment", o.deployment] : []),
              ...(o.yes ? ["--yes"] : []),
              ...(o.json ? ["--json"] : []),
            ];
            // GH-1014: the child's output is piped, so colour is forced when the stream it will print on asked for it.
            const childEnv: Env = { ...o.env, PRECEDENT_UPGRADE_FROM: o.cliVersion, ...(colourOn(o.stderr, o.env) ? { FORCE_COLOR: "1" } : {}) };
            const handoff = await new Promise<{ code: number | null; error: Error | null }>((resolveHandoff) => {
              let launchError: Error | null = null;
              // Next's types add a required `NODE_ENV` to `ProcessEnv`, which `Env` does not carry, so the one cast is
              // needed here and says nothing about the values: they are this environment's own, as everywhere else.
              const child = spawn(o.nodePath, ["--disable-warning=ExperimentalWarning", result.shim, "upgrade", ...extra], {
                cwd: o.cwd, env: childEnv as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], shell: false,
              });
              child.stdout?.on("data", (chunk: Buffer) => { o.stdout.write(chunk.toString("utf8")); });
              child.stderr?.on("data", (chunk: Buffer) => { o.stderr.write(chunk.toString("utf8")); });
              child.once("error", (error: Error) => { launchError = error; resolveHandoff({ code: null, error }); });
              child.once("close", (code) => { if (!launchError) resolveHandoff({ code, error: null }); });
            });
            if (handoff.error) {
              const message = C124(result.version, handoff.error.message);
              human.err(message);
              await log.line("failed", "handoff");
              emit(false, null, null, null, { code: "handoff", message });
              return 1;
            }
            return handoff.code ?? 1;
          }
        } else if (result.kind === "failed" || o.cli === true) {
          // An attempted update that failed is fatal (criterion 7), and `--cli` is fatal whenever the CLI cannot update.
          const message = result.kind === "failed" ? result.message : C97(result.reason);
          human.err(message);
          await log.line("failed", "cli");
          emit(false, null, null, null, { code: "cli", message });
          return 1;
        } else {
          // GH-1005 D7/CF1: a plain upgrade keeps going when the registry cannot be read; the recorded shim still names
          // the installed copy, so the skill, connection and hook refresh below runs as usual.
          human.err(C99(result.reason));
          hookCli = cliStateBefore?.shim ?? o.cliPath;
        }
      }
    }
    if (state.state === "none") {
      human.outcome(C76);
      await log.line("finished");
      emit(true, null, null, null, null);
      return 0;
    }
    const record = state.record;
    const { known, unknown } = splitAssistants(record);
    for (const id of unknown) human.err(C89(id));
    let deployment = record.deployment;
    if (o.deployment !== undefined) {
      const parsed = parseDeployment(o.deployment);
      if (!parsed) {
        human.err(C63C(o.deployment));
        emit(false, null, null, null, { code: "deployment", message: C63C(o.deployment) });
        return 2;
      }
      deployment = parsed;
      record.deployment = parsed;
    }

    const failed = async (code: string, message: string, exit = 1) => {
      if (message) human.err(message);
      await log.line("failed", code);
      emit(false, deployment, record.bundleVersion, record, { code, message });
      return exit;
    };

    let bundle: Bundle;
    try {
      bundle = await fetchBundle(deployment, o.cliVersion);
    } catch {
      return failed("bundle", C83(deployment));
    }
    record.cliVersion = o.cliVersion;
    record.bundleVersion = bundle.version;
    const skillBytes = Buffer.from(bundle.files[SKILL_FILE_NAME], "utf8");
    const skillHash = sha256(skillBytes);
    const url = mcpUrl(deployment);

    // Only this CLI's own skill paths are touched; a skill an unknown assistant owns is left alone.
    const ownedSkills = new Set(known.map((id) => record.assistants[id].skill));
    // Refusals first: an unreadable or edited skill, or a recorded assistant whose command cannot run. A recorded
    // skill that is simply gone is not a refusal: it is written again from the bundle below (ruling 1).
    for (const [path, entry] of Object.entries(record.skills)) {
      if (!ownedSkills.has(path)) continue;
      const info = await lstat(path).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink()) return failed("skill", C81(path));
      if (info.isDirectory() || !info.isFile()) return failed("skill", C81_FILE(path));
      const hash = sha256(await readFile(path));
      if (hash !== entry.sha256 && hash !== skillHash) return failed("skill", C82(path));
    }
    for (const id of known) {
      if (!needsBinary(id)) continue;
      if (!(await binaryOnPath(id, o.env, platform))) return failed("binary", C78(ASSISTANT_NAME[id], configFolder(id, o.env), BINARY[id]));
    }
    // GH-1087: pre-flight Antigravity's mcp_config.json before writing any skill or record.
    for (const id of known) {
      if (id !== "antigravity") continue;
      const entry = record.assistants[id];
      const check = await readAntigravityMcpConfig(mcpConfigPath("antigravity", o.env, entry.root ?? "", entry.scope));
      if (check.state === "refused") return failed("mcp", check.message);
    }
    // GH-1003: OpenCode's recorded plugins are checked before any write too (criterion 8): a hand-edited file (neither
    // the recorded bytes nor the generator's) stops the run and changes nothing. A missing file is recreated below.
    for (const id of known) {
      if (id !== "opencode") continue;
      const entry = record.assistants[id];
      const wanted: { kind: PluginKind; rec: PluginRecord; bytes: Buffer }[] = [
        { kind: "server", rec: entry.plugins!.server, bytes: Buffer.from(serverPlugin({ nodePath: o.nodePath, cliPath: hookCli, endpoint: url }), "utf8") },
      ];
      if (entry.hooks.installed && entry.plugins?.hook) {
        wanted.push({ kind: "hook", rec: entry.plugins.hook, bytes: Buffer.from(hookPlugin({ nodePath: o.nodePath, cliPath: hookCli }), "utf8") });
      }
      for (const want of wanted) {
        const info = await lstat(want.rec.path).catch(() => null);
        if (!info) continue;
        if (info.isSymbolicLink()) return failed("plugin", C81(want.rec.path));
        if (info.isDirectory() || !info.isFile()) return failed("plugin", C81_FILE(want.rec.path));
        const text = await readFile(want.rec.path, "utf8");
        if (pluginKind(text) !== want.kind) return failed("plugin", C80(want.rec.path));
        const hash = sha256(Buffer.from(text, "utf8"));
        if (hash !== want.rec.sha256 && hash !== sha256(want.bytes)) return failed("plugin", C82(want.rec.path));
      }
    }

    // Skills: leave unchanged bytes (and record the bundle's hash, so the record never names an old hash for bytes
    // Precedent wrote), rewrite when they differ and still match the record, and write again a recorded skill that is
    // gone.
    for (const [path, entry] of Object.entries(record.skills)) {
      if (!ownedSkills.has(path)) continue;
      const info = await lstat(path).catch(() => null);
      if (info && sha256(await readFile(path)) === skillHash) {
        entry.sha256 = skillHash;
        continue;
      }
      if (!info) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const written = await writeFileAtomic(path, skillBytes, info ? { expectedHash: entry.sha256 } : {});
      if (!written.ok) return failed("skill", refusalMessage(written.refusal, path));
      entry.sha256 = written.sha256;
      files.push({ path, sha256: written.sha256 });
    }

    // Save the record before any client command, so a client failure never leaves the record behind the bytes on disk
    // (settled ruling 2): a later `uninstall` still matches the rewritten skill.
    await writeInstallation(config, record);

    let hooksFailed = false;
    for (const id of known) {
      const entry = record.assistants[id];
      // GH-1003 decision 7: OpenCode's connection is the plugin, regenerated always; its hook plugin only when hooks
      // are installed and --yes was not given. No `opencode` process runs.
      if (id === "opencode") {
        const serverFailure = await refreshPlugin("server", entry.plugins!.server, Buffer.from(serverPlugin({ nodePath: o.nodePath, cliPath: hookCli, endpoint: url }), "utf8"), files);
        if (serverFailure) return failed(serverFailure.code, serverFailure.message);
        if (entry.hooks.installed && entry.plugins?.hook) {
          const hookFailure = await refreshPlugin("hook", entry.plugins.hook, Buffer.from(hookPlugin({ nodePath: o.nodePath, cliPath: hookCli }), "utf8"), files);
          if (hookFailure) return failed(hookFailure.code, hookFailure.message);
        }
        entry.mcp.serverName = SERVER_NAME;
        entry.mcp.endpoint = url;
        entry.mcp.scope = entry.scope;
        entry.mcp.owned = true;
        continue;
      }
      if (id === "antigravity") {
        const mcpPath = mcpConfigPath("antigravity", o.env, entry.root ?? "", entry.scope);
        const live = await readAntigravityMcp(o.env, entry.root ?? "", entry.scope);
        if (live.kind === "error") return failed("mcp", live.message);
        const needsWrite = !entry.mcp.owned || live.kind === "absent" || (live.kind === "present" && live.endpoint !== url);
        if (needsWrite) {
          const written = await writeAntigravityMcp(mcpPath, url);
          if (written instanceof Error) return failed("mcp", written.message);
          if (written.written) files.push({ path: written.path, sha256: written.sha256 });
          entry.mcp.owned = true;
        }
        entry.mcp.serverName = SERVER_NAME;
        entry.mcp.endpoint = url;
        entry.mcp.scope = entry.scope;
        if (needsWrite) await writeInstallation(config, record);
        if (entry.hooks.installed) {
          const result = await runHooksOn({
            env: o.env, stdin: o.stdin, stdout: o.stderr, stderr: o.stderr, cwd: o.cwd, cliVersion: o.cliVersion,
            cliPath: hookCli, nodePath: o.nodePath, now: o.now, platform, assistant: id, file: entry.hooks.file, beforeRename: o.beforeRename,
          });
          // GH-1106: any refusal to refresh the hooks fails the run, not only a settings file that could not be used.
          if (result.exit !== 0) hooksFailed = true;
        }
        continue;
      }
      const live = await readMcpEntry(id, o.env, o.cwd, platform, o.clientTimeoutMs);
      if (live.kind === "error") return failed("mcp", C75(ASSISTANT_NAME[id], live.message));
      const needsAdd = !entry.mcp.owned || live.kind === "absent" || (live.kind === "present" && live.endpoint !== url);
      if (needsAdd) {
        const binary = (await binaryOnPath(id, o.env, platform))!;
        const command = mcpAdd(id, url, entry.scope)!;
        const attempted = unsafeCommand(id, platform, binary, command);
        if ("error" in attempted) return failed(attempted.error.code, attempted.error.message);
        commands.push(command);
        const result = await run(attempted.argv, o.env, o.cwd, o.clientTimeoutMs);
        if (result.code !== 0) return failed("mcp", C75(ASSISTANT_NAME[id], result.stderr.trim() || C75_SILENT));
        entry.mcp.owned = true;
      }
      entry.mcp.serverName = SERVER_NAME;
      entry.mcp.endpoint = url;
      entry.mcp.scope = id === "codex" ? "user" : entry.scope;
      // GH-1007 (criterion 1): persist this assistant's connection as soon as its `mcp add` succeeded and its fields
      // are set, so a later assistant's failure cannot lose it. The final write below still covers every other case.
      if (needsAdd) await writeInstallation(config, record);
      if (entry.hooks.installed) {
        // Every hook line and prompt goes to stderr, so stdout carries only this run's outcomes (settled ruling 3).
        const result = await runHooksOn({
          env: o.env, stdin: o.stdin, stdout: o.stderr, stderr: o.stderr, cwd: o.cwd, cliVersion: o.cliVersion,
          cliPath: hookCli, nodePath: o.nodePath, now: o.now, platform, assistant: id, file: entry.hooks.file, beforeRename: o.beforeRename,
        });
        // GH-1106: any refusal to refresh the hooks fails the run, not only a settings file that could not be used.
        if (result.exit !== 0) hooksFailed = true;
      }
    }

    await writeInstallation(config, record);
    // GH-1105 D2: upgrade never turns hooks on for an assistant the person turned them off for (nor refreshes them),
    // so it names how to turn them on instead.
    for (const id of known) {
      if (!record.assistants[id].hooks.installed) human.progress(C125(ASSISTANT_NAME[id], id));
    }
    human.outcome(C85(o.cliVersion, bundle.version));
    if (hooksFailed) return failed("hooks", "", 1);
    await log.line("finished");
    emit(true, deployment, bundle.version, record, null);
    return 0;
  } catch {
    const message = C62(logPath(cacheDir(o.env, platform)));
    await log.error(o.stderr, "unexpected");
    emit(false, null, null, null, { code: "unexpected", message });
    return 1;
  }
}

/**
 * `precedent uninstall`: pre-flights every removal, then removes the recorded skill whose bytes still match, the
 * connection when it still reports our endpoint, and the hooks recorded, then deletes the record. It keeps
 * `.precedent.json` and the sign-in, and prints the settings line last. An assistant id this CLI does not know is
 * reported and left untouched: the record stays, without the entries this CLI removed (ruling 2).
 */
export async function uninstall(o: UninstallOptions): Promise<number> {
  const platform = o.platform ?? process.platform;
  const human = humanFor(o);
  const config = configDir(o.env);
  const log = commandLog(cacheDir(o.env, platform), "uninstall", o.cliVersion, o.now ?? (() => new Date()), o.env);
  const files: { path: string; sha256: string }[] = [];
  const commands: string[][] = [];
  const emit = (ok: boolean, record: Installation | null, error: { code: string; message: string } | null) =>
    emitJson(o, { ok, command: "uninstall", deployment: record?.deployment ?? null, bundleVersion: record?.bundleVersion ?? null, plan: record ? { assistants: planJson(record) } : { assistants: [] }, files, commands, error });

  try {
    const state = await readInstallation(config, o.env);
    if (state.state === "invalid") {
      const message = C79(installationPath(config));
      human.err(message);
      await log.line("failed", "record");
      emit(false, null, { code: "record", message });
      return 1;
    }
    if (state.state === "none") {
      // GH-1005 item 6: the CLI's own copy, launcher and PATH line go even when no assistant was recorded.
      await (await import("./self.mjs")).removeSelf({ env: o.env, platform, stderr: o.stderr }).catch(() => undefined);
      await log.line("finished");
      emit(true, null, null);
      return 0;
    }
    const record = state.record;
    const { known, unknown } = splitAssistants(record);
    for (const id of unknown) human.err(C89(id));
    const failed = async (code: string, message: string) => {
      if (message) human.err(message);
      await log.line("failed", code);
      emit(false, record, { code, message });
      return 1;
    };

    // Pre-flight every removal before touching anything. Only this CLI's own skill paths are touched; a skill an
    // unknown assistant owns is left alone.
    const ownedSkills = new Set(known.map((id) => record.assistants[id].skill));
    for (const [path, entry] of Object.entries(record.skills)) {
      if (!ownedSkills.has(path)) continue;
      const info = await lstat(path).catch(() => null);
      if (!info) continue;
      if (info.isSymbolicLink()) return failed("skill", C81(path));
      if (info.isDirectory() || !info.isFile()) return failed("skill", C81_FILE(path));
      if (sha256(await readFile(path)) !== entry.sha256) return failed("skill", C82(path));
    }
    const binaries = new Map<Assistant, string>();
    for (const id of known) {
      // GH-1003 / GH-1087: OpenCode and Antigravity need no binary; Antigravity's mcp_config.json is pre-flighted below.
      if (id === "antigravity") {
        const entry = record.assistants[id];
        const check = await readAntigravityMcpConfig(mcpConfigPath("antigravity", o.env, entry.root ?? "", entry.scope));
        if (check.state === "refused") return failed("mcp", check.message);
        continue;
      }
      if (!needsBinary(id)) continue;
      const binary = await binaryOnPath(id, o.env, platform);
      if (!binary) return failed("binary", C78(ASSISTANT_NAME[id], configFolder(id, o.env), BINARY[id]));
      const live = await readMcpEntry(id, o.env, o.cwd, platform, o.clientTimeoutMs);
      if (live.kind === "error") return failed("mcp", C75(ASSISTANT_NAME[id], live.message));
      binaries.set(id, binary);
    }
    // GH-1003: both OpenCode plugin files are pre-flighted (plain file, marker, hash) before anything is removed.
    for (const id of known) {
      if (id !== "opencode") continue;
      const entry = record.assistants[id];
      const recorded: { kind: PluginKind; rec: PluginRecord }[] = [{ kind: "server", rec: entry.plugins!.server }];
      if (entry.plugins?.hook) recorded.push({ kind: "hook", rec: entry.plugins.hook });
      for (const { kind, rec } of recorded) {
        const info = await lstat(rec.path).catch(() => null);
        if (!info) continue;
        if (info.isSymbolicLink()) return failed("plugin", C81(rec.path));
        if (info.isDirectory() || !info.isFile()) return failed("plugin", C81_FILE(rec.path));
        const text = await readFile(rec.path, "utf8");
        if (pluginKind(text) !== kind) return failed("plugin", C80(rec.path));
        if (sha256(Buffer.from(text, "utf8")) !== rec.sha256) return failed("plugin", C82(rec.path));
      }
    }

    // Hooks off first, so a failure leaves everything else in place. Its output is kept and printed after the record goes.
    const hooksOutput = bufferOutput(o.json ? o.stderr : o.stdout);
    const hooksErrors = bufferOutput(o.stderr);
    for (const id of known) {
      const entry = record.assistants[id];
      if (!entry.hooks.installed) continue;
      const code = await hooksOff({
        env: o.env, stdout: hooksOutput, stderr: hooksErrors, cliVersion: o.cliVersion, now: o.now, platform, assistant: id, file: entry.hooks.file, beforeRename: o.beforeRename,
      });
      if (code !== 0) {
        o.stderr.write(hooksErrors.text);
        return failed("hooks", "");
      }
    }

    // GH-1003: OpenCode's connection plugin goes after its hook, before the record does.
    for (const id of known) {
      if (id !== "opencode") continue;
      const rec = record.assistants[id].plugins?.server;
      if (rec) await rm(rec.path, { force: true });
    }

    // Skills: remove each whose hash matches and whose users list is then empty; otherwise drop the removed assistants
    // from users and keep the file, which an unknown assistant may still own.
    const removed = new Set<Assistant>(known);
    for (const [path, entry] of Object.entries(record.skills)) {
      if (!ownedSkills.has(path)) continue;
      const users = entry.users.filter((u) => !isAssistant(u) || !removed.has(u));
      if (users.length === 0) {
        await rm(path, { force: true });
        delete record.skills[path];
      } else {
        record.skills[path] = { ...entry, users };
      }
    }

    // The MCP entry, only when the live one still reports our endpoint. The server name is always the constant.
    for (const id of known) {
      if (id === "opencode") continue;
      const entry = record.assistants[id];
      if (id === "antigravity") {
        if (!entry.mcp.owned) continue;
        const removedMcp = await removeAntigravityMcp(mcpConfigPath("antigravity", o.env, entry.root ?? "", entry.scope), entry.mcp.endpoint);
        if (removedMcp instanceof Error) return failed("mcp", removedMcp.message);
        continue;
      }
      const live = await readMcpEntry(id, o.env, o.cwd, platform, o.clientTimeoutMs);
      if (live.kind !== "present" || live.endpoint !== entry.mcp.endpoint) continue;
      const scope = live.scope ?? entry.mcp.scope;
      const command = mcpRemove(id, SERVER_NAME, scope)!;
      const attempted = unsafeCommand(id, platform, binaries.get(id)!, command);
      if ("error" in attempted) return failed(attempted.error.code, attempted.error.message);
      commands.push(command);
      const result = await run(attempted.argv, o.env, o.cwd, o.clientTimeoutMs);
      if (result.code !== 0) return failed("mcp", C75(ASSISTANT_NAME[id], result.stderr.trim() || C75_SILENT));
    }

    for (const id of known) delete record.assistants[id];
    if (Object.keys(record.assistants).length === 0) await rm(installationPath(config), { force: true });
    else await writeInstallation(config, record);
    // GH-1005 item 6: then the CLI's own copy, launcher and the one PATH line it added.
    await (await import("./self.mjs")).removeSelf({ env: o.env, platform, stderr: o.stderr }).catch(() => undefined);
    (o.json ? o.stderr : o.stdout).write(hooksOutput.text);
    human.outcome(C86);
    await log.line("finished");
    emit(true, record, null);
    return 0;
  } catch {
    const message = C62(logPath(cacheDir(o.env, platform)));
    await log.error(o.stderr, "unexpected");
    emit(false, null, { code: "unexpected", message });
    return 1;
  }
}
