// GH-991: per-machine CLI settings stored in <configDir>/settings.json. Fails closed to promptSearch: "off" on any
// unreadable, malformed, or symlink-dangling file so prompts stay on the computer when in doubt.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { C_PROMPT_SEARCH_OFF, C_PROMPT_SEARCH_ON, C_PROMPT_SEARCH_UNREADABLE } from "./copy.mjs";
import { cliSettingsPath } from "./paths.mjs";

export type CliSettings = { promptSearch: "on" | "off"; source: "default" | "file" | "unreadable" };

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The status line describing the current prompt-search setting, shared by `status` and `prompt-search`. */
export function promptSearchStatusLine(settings: CliSettings, configDir: string): string {
  if (settings.source === "unreadable") return C_PROMPT_SEARCH_UNREADABLE(cliSettingsPath(configDir));
  return settings.promptSearch === "on" ? C_PROMPT_SEARCH_ON : C_PROMPT_SEARCH_OFF;
}

/** Reads <configDir>/settings.json. Missing file -> on/default; unreadable or invalid -> off/unreadable. */
export async function readCliSettings(configDir: string): Promise<CliSettings> {
  const file = cliSettingsPath(configDir);
  try {
    await lstat(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { promptSearch: "on", source: "default" };
    return { promptSearch: "off", source: "unreadable" };
  }
  try {
    const text = await readFile(file, "utf8");
    const parsed: unknown = JSON.parse(text);
    if (isPlainObject(parsed) && parsed.format === 1 && (parsed.promptSearch === "on" || parsed.promptSearch === "off")) {
      return { promptSearch: parsed.promptSearch, source: "file" };
    }
    return { promptSearch: "off", source: "unreadable" };
  } catch {
    return { promptSearch: "off", source: "unreadable" };
  }
}

/** Writes compact JSON to <configDir>/settings.json atomically with mode 0600 (creating missing dir with 0700). */
export async function writePromptSearch(configDir: string, value: "on" | "off"): Promise<void> {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const file = cliSettingsPath(configDir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify({ format: 1, promptSearch: value })}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
