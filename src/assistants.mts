// GH-1002: every difference between the assistants the CLI knows, in one place. `hooks-install.mts` re-exports the
// four names it always had (Assistant, ASSISTANTS, ASSISTANT_NAME, configFolder), and the installer reads the rest.
//
// The skill each assistant reads comes from the deployment's bundle, so the paths here only decide where it is written:
// Claude Code keeps skills under its own config folder (honouring `$CLAUDE_CONFIG_DIR`, which `installer/setup.py` did
// not), and Codex keeps them under `~/.agents/skills`, the path the Python installer wrote and OpenCode reads too. MCP
// is registered by the client's own command, so the client keeps its configuration and its credentials.
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { ANTIGRAVITY, CLAUDE_CODE, CODEX, OPENCODE } from "./copy.mjs";
import { homeDir, type Env } from "./paths.mjs";

export type Assistant = "claude-code" | "codex" | "opencode" | "antigravity";
export const ASSISTANTS: readonly Assistant[] = ["claude-code", "codex", "opencode", "antigravity"];
export const ASSISTANT_NAME: Record<Assistant, string> = { "claude-code": CLAUDE_CODE, codex: CODEX, opencode: OPENCODE, antigravity: ANTIGRAVITY };

/** The MCP server name, always `precedent` (GH-1002). */
export const SERVER_NAME = "precedent";

/** Where the skill and the MCP entry go. Codex registers MCP at account scope whatever the choice (GH-1002). */
export type Scope = "user" | "project";

export const isAssistant = (value: string): value is Assistant => (ASSISTANTS as readonly string[]).includes(value);
export const isScope = (value: string): value is Scope => value === "user" || value === "project";

/**
 * A11.1: `$CLAUDE_CONFIG_DIR` or `~/.claude`, `$CODEX_HOME` or `~/.codex`, (GH-1003) `$OPENCODE_CONFIG_DIR`,
 * `$XDG_CONFIG_HOME/opencode`, or `~/.config/opencode`, and (GH-1087) `~/.gemini/config` for Antigravity.
 */
export function configFolder(assistant: Assistant, env: Env): string {
  if (assistant === "claude-code") return env.CLAUDE_CONFIG_DIR || join(homeDir(env), ".claude");
  if (assistant === "codex") return env.CODEX_HOME || join(homeDir(env), ".codex");
  if (assistant === "antigravity") return join(homeDir(env), ".gemini", "config");
  return env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homeDir(env), ".config"), "opencode");
}

/** The command name each assistant is found by on PATH (GH-1002). OpenCode and Antigravity need no command, but detection still offers them. */
export const BINARY: Record<Assistant, string> = { "claude-code": "claude", codex: "codex", opencode: "opencode", antigravity: "agy" };

/** Whether setup/upgrade/uninstall must find and run the assistant's own CLI binary. */
export const needsBinary = (assistant: Assistant): boolean => assistant === "claude-code" || assistant === "codex";

const isDirectory = (path: string) => stat(path).then((s) => s.isDirectory(), () => false);
const isFile = (path: string) => stat(path).then((s) => s.isFile(), () => false);

/** The file at `path` when it is executable, or null. Windows has no execute bit, so callers skip that check there. */
async function executableFile(path: string): Promise<string | null> {
  if (!(await isFile(path))) return null;
  try {
    await access(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
}

/**
 * GH-1002: the binary's path when it is on `env.PATH` (never `process.env.PATH`), split with `path.delimiter`. On
 * Windows the execute bit does not exist, so `<binary>.exe`, `<binary>.cmd` and `<binary>.bat` are each tried instead.
 */
export async function binaryOnPath(assistant: Assistant, env: Env, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const path = env.PATH;
  if (!path) return null;
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    if (platform === "win32") {
      for (const ext of [".exe", ".cmd", ".bat"]) {
        const candidate = join(dir, `${BINARY[assistant]}${ext}`);
        if (await isFile(candidate)) return candidate;
      }
    } else {
      const found = await executableFile(join(dir, BINARY[assistant]));
      if (found) return found;
    }
  }
  return null;
}

/**
 * GH-1002: an assistant is found when its config folder exists, or its binary is on `env.PATH`. Claude Code first, then
 * Codex, then OpenCode. A pure detector: the refusal when a binary is missing lives in `install()` and setup's
 * pre-flight, so `hooks on` is unaffected. OpenCode needs no binary (GH-1003 decision 4).
 */
export async function foundAssistants(env: Env, platform: NodeJS.Platform = process.platform): Promise<Assistant[]> {
  const found: Assistant[] = [];
  for (const a of ASSISTANTS) {
    if (await isDirectory(configFolder(a, env))) { found.push(a); continue; }
    if (await binaryOnPath(a, env, platform)) found.push(a);
  }
  return found;
}

/**
 * GH-1003 settled 13: the skill paths OpenCode may use, its own first. OpenCode reads Claude Code's `~/.claude/skills`
 * (but not `$CLAUDE_CONFIG_DIR`, which is not a source when it is set) and Codex's `~/.agents/skills`, so an install
 * may adopt a skill already recorded for one of them instead of writing a second copy.
 */
export function opencodeSkillPaths(env: Env, root: string, scope: Scope): { path: string; source: Assistant }[] {
  const paths: { path: string; source: Assistant }[] = [{ path: skillPath("opencode", env, root, scope), source: "opencode" }];
  if (!env.CLAUDE_CONFIG_DIR) paths.push({ path: skillPath("claude-code", env, root, scope), source: "claude-code" });
  paths.push({ path: skillPath("codex", env, root, scope), source: "codex" });
  return paths;
}

/**
 * The folder the skill is written under. `root` is the repository root for project scope; user scope ignores it. The
 * installer derives each assistant's skill path from this, so a record can never point the CLI at another file.
 * OpenCode keeps its own skill under its config folder (user) or `.opencode` (project).
 */
export function skillRoot(assistant: Assistant, env: Env, root: string, scope: Scope): string {
  if (assistant === "claude-code") return scope === "user" ? configFolder(assistant, env) : join(root, ".claude");
  if (assistant === "codex") return scope === "user" ? join(homeDir(env), ".agents") : join(root, ".agents");
  if (assistant === "antigravity") return scope === "user" ? configFolder(assistant, env) : join(root, ".agents");
  return scope === "user" ? configFolder(assistant, env) : join(root, ".opencode");
}

/** `root` is the repository root for project scope; user scope ignores it. */
export function skillPath(assistant: Assistant, env: Env, root: string, scope: Scope): string {
  return join(skillRoot(assistant, env, root, scope), "skills", "decision-librarian", "SKILL.md");
}

/** GH-1003: OpenCode's plugin folder, beside its skill: `<cfg>/plugins` at user scope, `<root>/.opencode/plugins`. */
export function pluginRoot(assistant: Assistant, env: Env, root: string, scope: Scope): string {
  return join(skillRoot(assistant, env, root, scope), "plugins");
}

/** The plugin that registers the connection. Written on every OpenCode install (GH-1003 decision 1). */
export const serverPluginPath = (assistant: Assistant, env: Env, root: string, scope: Scope): string =>
  join(pluginRoot(assistant, env, root, scope), "precedent.ts");

/** The plugin that registers the prompt hook. Written only when hooks are accepted (GH-1003 decision 1). */
export const hookPluginPath = (assistant: Assistant, env: Env, root: string, scope: Scope): string =>
  join(pluginRoot(assistant, env, root, scope), "precedent-hook.ts");

/**
 * The user settings file each assistant reads its hooks from (settled detail 41). Claude Code keeps its own
 * `settings.json` under its config folder; Codex keeps `hooks.json`. OpenCode's hook is a plugin, not a settings
 * file, so no caller reaches this for it.
 */
export function settingsPath(assistant: Assistant, env: Env): string {
  return join(configFolder(assistant, env), assistant === "claude-code" ? "settings.json" : "hooks.json");
}

/**
 * GH-1049 / GH-1087: where an assistant's hooks go. User scope is the user settings file (`settingsPath`). Project
 * scope is `.claude/settings.local.json`, `.codex/hooks.json`, or `.agents/hooks.json` for Antigravity.
 */
export function hookSettingsPath(assistant: "claude-code" | "codex" | "antigravity", env: Env, root: string, scope: Scope): string {
  if (scope === "user") return settingsPath(assistant, env);
  if (assistant === "claude-code") return join(root, ".claude", "settings.local.json");
  if (assistant === "antigravity") return join(root, ".agents", "hooks.json");
  return join(root, ".codex", "hooks.json");
}

/** GH-1087: Antigravity's MCP configuration file (`~/.gemini/config/mcp_config.json` or `<root>/.agents/mcp_config.json`). */
export function mcpConfigPath(assistant: "antigravity", env: Env, root: string, scope: Scope): string {
  return scope === "user" ? join(configFolder(assistant, env), "mcp_config.json") : join(root, ".agents", "mcp_config.json");
}

/** The MCP server's URL for a deployment origin: `<origin>/mcp`. */
export const mcpUrl = (deployment: string): string => `${deployment}/mcp`;

/**
 * The argv `mcpAdd` runs. `url` is the server's `/mcp` address. Codex has no scope: it registers at account scope.
 * Null for OpenCode, which registers its server through the plugin and never runs an `opencode mcp` command
 * (GH-1003 decision 2).
 */
export function mcpAdd(assistant: Assistant, url: string, scope: Scope): string[] | null {
  if (assistant === "claude-code") return [BINARY[assistant], "mcp", "add", "--transport", "http", "--scope", scope, SERVER_NAME, url];
  if (assistant === "codex") return [BINARY[assistant], "mcp", "add", SERVER_NAME, "--url", url];
  return null;
}

/** The argv `mcpGet` runs to read the entry back, or null for OpenCode, which has no such command. */
export function mcpGet(assistant: Assistant, name: string = SERVER_NAME): string[] | null {
  if (assistant === "claude-code") return [BINARY[assistant], "mcp", "get", name];
  if (assistant === "codex") return [BINARY[assistant], "mcp", "get", name, "--json"];
  return null;
}

/**
 * The argv `mcpRemove` runs, or null for OpenCode, which has no such command. `scope` is null when the live entry's
 * `Scope:` line was missing, so no `--scope` is passed and the client removes the entry wherever it finds it
 * (GH-1015 item 5).
 */
export function mcpRemove(assistant: Assistant, name: string, scope: Scope | null): string[] | null {
  if (assistant === "claude-code") return scope === null ? [BINARY[assistant], "mcp", "remove", name] : [BINARY[assistant], "mcp", "remove", name, "--scope", scope];
  if (assistant === "codex") return [BINARY[assistant], "mcp", "remove", name];
  return null;
}

/** Characters cmd.exe treats as more than a word, when they are not escaped (settled ruling 5). */
const CMD_METACHARACTERS = /[&|<>()^%]/;

/**
 * GH-1002: the argv array a resolved client binary runs with, or null when it is refused. `command` is the full command
 * a helper above returns (`["claude", "mcp", "add", ...]`), so its first element, the bare command name, is replaced by
 * the resolved path. A Windows `.cmd` or `.bat` cannot run without a shell, so it goes through `cmd.exe /d /s /c` with
 * each argument its own array entry, never a joined command line. This returns null for that route when any element
 * holds a shell metacharacter, so a tampered record can never inject a command (settled ruling 5).
 */
export function clientArgv(platform: NodeJS.Platform, path: string, command: string[]): string[] | null {
  const args = command.slice(1);
  if (platform === "win32" && /\.(?:cmd|bat)$/i.test(path)) {
    // The resolved binary path goes into the cmd.exe line too, so it is checked as well as the arguments.
    if (CMD_METACHARACTERS.test(path) || args.some((arg) => CMD_METACHARACTERS.test(arg))) return null;
    return ["cmd.exe", "/d", "/s", "/c", path, ...args];
  }
  return [path, ...args];
}
