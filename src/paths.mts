// The CLI's folders (A3.1): credentials under the config folder, local copies and the log under the cache folder.
// Every function takes the environment it reads, so tests point HOME and the overrides at temporary folders.
import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

/** GH-1005 D11: the first line of the stable shim `<config>/bin/precedent.mjs`, in one place for the writer and the entry. */
export const SHIM_MARKER = "// precedent-cli-shim 1";

export function homeDir(env: Env): string {
  return env.HOME || env.USERPROFILE || homedir();
}

export function configDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (env.PRECEDENT_CONFIG_DIR) return env.PRECEDENT_CONFIG_DIR;
  if (platform === "win32") return join(env.APPDATA || join(homeDir(env), "AppData", "Roaming"), "Precedent");
  if (platform === "darwin") return join(homeDir(env), ".config", "precedent");
  return join(env.XDG_CONFIG_HOME || join(homeDir(env), ".config"), "precedent");
}

export function cacheDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (env.PRECEDENT_CACHE_DIR) return env.PRECEDENT_CACHE_DIR;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(homeDir(env), "AppData", "Local"), "Precedent", "Cache");
  if (platform === "darwin") return join(homeDir(env), "Library", "Caches", "Precedent");
  return join(env.XDG_CACHE_HOME || join(homeDir(env), ".cache"), "precedent");
}

export function credentialsPath(config: string): string {
  return join(config, "credentials.json");
}

export function cliSettingsPath(config: string): string {
  return join(config, "settings.json");
}

export function credentialsLockPath(config: string): string {
  return join(config, "credentials.lock");
}

export function logPath(cache: string): string {
  return join(cache, "log.jsonl");
}

/** `<cache>/<host>/<workspaceId>`: the host lower-cased with `_<port>` when there is one, and anything outside [a-z0-9.-] as `_`. */
export function profileDir(cache: string, deployment: string, workspaceId: string): string {
  const url = new URL(deployment);
  return join(cache, segment(`${url.hostname.toLowerCase()}${url.port ? `_${url.port}` : ""}`), segment(workspaceId.toLowerCase()));
}

/** One path segment: never empty, `.` or `..`, so a profile folder always stays under the cache folder. */
function segment(value: string): string {
  const safe = value.replace(/[^a-z0-9.-]/g, "_");
  return /^\.*$/.test(safe) ? safe.replace(/\./g, "_") || "_" : safe;
}

/**
 * `<cache>/<host>/<workspaceId>.sync.lock`, beside the profile folder rather than in it (GH-860 settled detail 10), so
 * deleting the profile folder never removes a lock that is held.
 */
export function syncLockPath(cache: string, deployment: string, workspaceId: string): string {
  return `${profileDir(cache, deployment, workspaceId)}.sync.lock`;
}

/** `<profileDir>/sessions.db` (A6.3): what hooks have shown in each session, and the repositories this computer has seen. */
export function sessionsPath(profileDirectory: string): string {
  return join(profileDirectory, "sessions.db");
}

/** `<deployment host>` in the copy: the address's host with its port, for example `localhost:3000`. */
export function deploymentHost(deployment: string): string {
  return new URL(deployment).host;
}
