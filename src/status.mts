// precedent status (A12.2): what this computer is signed in to, read from local files only. It makes no network call
// and exits 0, except 2 for a usage error, which the command line reports before calling it, and 1 with C-62 for a
// credentials file that cannot be parsed (GH-854 settled detail 38).
import {
  C15, C23, C23_ACCESS, C23_FAILURES, C23_NO_COPY, C23_NONE, C23_REFUSED, C24, C24_BOUND_ELSEWHERE, C24_DROPPED, C24_NONE, C24_NOT_FOUND,
  C25_GONE, C25_OFF, C25_ON, C26, C27, C27_FTS5, C28, C28_NONE, C69, C79, C87, C88, C89, C90, C92, C113, C126, approxTokens,
} from "./copy.mjs";
import { CredentialsError, readCredentials } from "./credentials.mjs";
import { followsText } from "./hook-output.mjs";
import { dateInWords } from "./dates.mjs";
import { sessionBlockFigures } from "./hooks-run.mjs";
import { ASSISTANT_NAME, hookStates, olderReminders, reminderFiles } from "./hooks-install.mjs";
import { installationPath, readAntigravityMcp, readInstallation, readMcpEntry } from "./installation.mjs";
import { fts5Available, readCopySummary } from "./local-copy.mjs";
import { commandLog, errorCode, readLog } from "./log.mjs";
import { cacheDir, configDir, credentialsPath, deploymentHost, profileDir, type Env } from "./paths.mjs";
import { resolveRepository, type Repository } from "./repository.mjs";
import { noProfileMessage } from "./search.mjs";
import { promptSearchStatusLine, readCliSettings } from "./settings.mjs";
import { readState } from "./sync.mjs";
import { isAssistant, type Assistant, type Scope } from "./assistants.mjs";
import type { Installation, PluginRecord } from "./installation.mjs";
import { colourOn, labelLine, line } from "./style.mjs";
import { sha256 } from "./write-file.mjs";
import type { Output } from "./terminal.mjs";
import { lstat, readFile } from "node:fs/promises";

export type StatusOptions = {
  json: boolean;
  /** GH-1002: `--verify` runs one `mcp get` per recorded assistant (the only subprocess `status` runs). */
  verify?: boolean;
  /** How long a client command may run before it is killed; tests pass a short one. */
  clientTimeoutMs?: number;
  /** The working folder whose repository and older reminders are shown (settled detail 11; GH-855 settled detail 24). */
  cwd?: string;
  env: Env;
  stdout: Output;
  stderr: Output;
  cliVersion: string;
  /**
   * GH-1108: the Node and CLI paths `hooks on` would write, so `status` can say whether each assistant's hooks are
   * current. Absent, no comparison is made and `current` is null.
   */
  hookCliPath?: string;
  hookNodePath?: string;
  now?: () => Date;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  /** Whether this Node's SQLite has FTS5; tests inject false. */
  fts5?: () => boolean | Promise<boolean>;
};

type HookRuns = { count: number; p50Ms: number | null; p95Ms: number | null; deadline: number; errors: number };

const HOOK_RUNS_WINDOW = 100;

/** Nearest-rank percentile of sorted values. */
function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
}

/** The last 100 `hooks run` lines of log.jsonl (settled details 5 and 40). A line without a duration is damaged and skipped. */
export function hookRuns(lines: Record<string, unknown>[]): HookRuns {
  const runs = lines.filter((l) => l.cmd === "hooks run" && typeof l.ms === "number" && Number.isFinite(l.ms)).slice(-HOOK_RUNS_WINDOW);
  const ms = runs.map((l) => l.ms as number).sort((a, b) => a - b);
  return {
    count: runs.length,
    p50Ms: percentile(ms, 50),
    p95Ms: percentile(ms, 95),
    deadline: runs.filter((l) => l.outcome === "deadline").length,
    errors: runs.filter((l) => l.outcome === "error").length,
  };
}

/** The A12.2 `repository` field (settled details 17 and 38): null outside a repository. */
function repositoryJson(r: Repository | null) {
  if (!r || r.state === "none") return null;
  return {
    root: r.root,
    version: r.version,
    profileKey: r.profile?.key ?? null,
    areasForAllFiles: r.areasForAllFiles.map((a) => a.name),
    folders: r.folders.length,
    droppedAreas: r.droppedAreas,
    repositoryStatus: r.state,
  };
}

/**
 * The terminal's repository line (settled details 17, 37 and 38), or null for none to print: `refused` and `no_copy`,
 * which the profile's own line already explains, and a version 3 repository that resolved no Areas.
 */
function repositoryLine(r: Repository): string | null {
  switch (r.state) {
    case "none": return C24_NONE;
    case "invalid": return C15(r.invalidPath ?? "body");
    case "no_profile": return noProfileMessage(r.file!.deployment);
    case "pending": return C69;
    case "not_found": return C24_NOT_FOUND;
    case "bound_elsewhere": return C24_BOUND_ELSEWHERE;
    case "refused":
    case "no_copy":
      return null;
    case "ok": {
      const follows = followsText(r.areasForAllFiles.map((a) => a.name), r.folders);
      const dropped = r.droppedAreas > 0 ? C24_DROPPED(r.droppedAreas) : null;
      if (!follows) return r.version === 2 ? dropped : null;
      return [C24(r.root!, follows), dropped].filter(Boolean).join(" ");
    }
  }
}

type SkillState = "current" | "changed" | "missing";
/** `known` false is an assistant id this CLI does not know; it is reported and never verified (settled ruling 2). */
type InstalledAssistant = {
  id: string;
  known: boolean;
  scope: Scope;
  skill: string;
  skillState: SkillState;
  owned: boolean;
  endpoint: string;
  /** GH-1003: OpenCode's two plugin files, `hook` null when none is installed. Null for every other client. */
  plugins: { server: SkillState; hook: SkillState | null } | null;
};
type VerifyState = "current" | "changed" | "unknown";

/** GH-1003: whether one recorded plugin file still exists and hashes to the record. */
async function pluginState(rec: PluginRecord): Promise<SkillState> {
  const info = await lstat(rec.path).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink()) return "missing";
  return sha256(await readFile(rec.path)) === rec.sha256 ? "current" : "changed";
}

/**
 * GH-1002: the read-only view of the installation record, running no client command: each recorded assistant, whether
 * its recorded skill file still hashes to the record, whether the record says Precedent owns the connection, and
 * (GH-1003) the state of OpenCode's two plugins. The caller names a record it cannot read.
 */
async function installationView(config: string, env: Env): Promise<{ state: "none" | "invalid" | "ok"; assistants: InstalledAssistant[]; record: Installation | null }> {
  const read = await readInstallation(config, env);
  if (read.state !== "ok") return { state: read.state, assistants: [], record: null };
  const record = read.record;
  const assistants: InstalledAssistant[] = [];
  for (const [id, entry] of Object.entries(record.assistants)) {
    const info = await lstat(entry.skill).catch(() => null);
    const skillState: SkillState = info?.isFile() && !info.isSymbolicLink()
      ? (sha256(await readFile(entry.skill)) === record.skills[entry.skill]?.sha256 ? "current" : "changed")
      : "missing";
    const plugins = entry.plugins
      ? { server: await pluginState(entry.plugins.server), hook: entry.plugins.hook ? await pluginState(entry.plugins.hook) : null }
      : null;
    assistants.push({ id, known: isAssistant(id), scope: entry.scope, skill: entry.skill, skillState, owned: entry.mcp.owned, endpoint: entry.mcp.endpoint, plugins });
  }
  return { state: "ok", assistants, record };
}

/**
 * GH-1002: `status --verify`, the only part of `status` that runs a client command. One `mcpGet` per known recorded
 * assistant: `current` when the live address is the recorded one, `changed` when it is a different readable address, and
 * `unknown` when there is no live entry or no binary to read it with. GH-1003: OpenCode is verified from its recorded
 * server plugin and runs no `opencode` process.
 */
async function verifyAssistants(installed: InstalledAssistant[], o: { env: Env; cwd: string; platform: NodeJS.Platform; clientTimeoutMs?: number; record: Installation | null }): Promise<Record<string, { state: VerifyState; endpoint: string | null }>> {
  const rows = await Promise.all(installed.filter((a) => a.known).map(async (a): Promise<[string, { state: VerifyState; endpoint: string | null }]> => {
    if (a.id === "opencode") {
      const rec = o.record?.assistants["opencode"]?.plugins?.server;
      const current = rec !== undefined && (await pluginState(rec)) === "current";
      return [a.id, current ? { state: "current", endpoint: a.endpoint } : { state: "unknown", endpoint: null }];
    }
    if (a.id === "antigravity") {
      const rec = o.record?.assistants["antigravity"];
      if (!rec) return [a.id, { state: "unknown", endpoint: null }];
      const live = await readAntigravityMcp(o.env, rec.root ?? "", rec.scope);
      if (live.kind === "present" && live.endpoint !== null) return [a.id, { state: live.endpoint === a.endpoint ? "current" : "changed", endpoint: live.endpoint }];
      return [a.id, { state: "unknown", endpoint: null }];
    }
    const live = await readMcpEntry(a.id as Assistant, o.env, o.cwd, o.platform, o.clientTimeoutMs);
    if (live.kind === "present" && live.endpoint !== null) return [a.id, { state: live.endpoint === a.endpoint ? "current" : "changed", endpoint: live.endpoint }];
    return [a.id, { state: "unknown", endpoint: null }];
  }));
  return Object.fromEntries(rows);
}

export async function status(o: StatusOptions): Promise<number> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const cache = cacheDir(o.env, platform);
  const config = configDir(o.env, platform);
  const log = commandLog(cache, "status", o.cliVersion, now, o.env);
  // GH-1014: each human line's label is a heading, and only the values that need action now take the `attention`
  // role. The whole plain-text line is one string, so under --json nothing is styled (criterion 7).
  const on = colourOn(o.stdout, o.env);
  const errOn = colourOn(o.stderr, o.env);
  const out = (text: string, attention = false) => o.stdout.write(`${o.json ? text : labelLine(text, attention, on)}\n`);
  try {
    const installation = await installationView(config, o.env);
    // GH-1002: an unreadable record is named on stderr, then status reports the rest of its output and exits 0.
    if (installation.state === "invalid") o.stderr.write(`${line("progress", C79(installationPath(config)), errOn)}\n`);
    const file = credentialsPath(config);
    let read;
    try {
      read = await readCredentials(config, platform);
    } catch (error) {
      // Settled detail 38: a credentials file that cannot be parsed is C-62 and exit 1.
      if (!(error instanceof CredentialsError)) throw error;
      await log.error(o.stderr, errorCode(error));
      return 1;
    }
    const profiles = read.state === "ok" ? read.credentials.profiles : [];
    // The order of settled detail 16: the credentials file, then the state. Other users can read an insecure file, so
    // nothing in it is used, and C-27 says why there is no repository line.
    const repo = read.state === "insecure" ? null : await resolveRepository(o.cwd ?? process.cwd(), profiles, cache);
    // GH-1071: the repository line, and the Figures for a new Claude Code session, before the copy is closed. The
    // figures are read only when the line is printed, so a repository that prints nothing writes no sessionBlock either.
    const repositoryText = repo ? repositoryLine(repo) : null;
    const figures = repo && repo.state === "ok" && repositoryText && repo.copy ? await sessionBlockFigures(repo, now()) : null;
    repo?.copy?.close();
    const rows = await Promise.all(profiles.map(async (p) => {
      const dir = profileDir(cache, p.deployment, p.workspaceId);
      return { profile: p, state: await readState(dir), copy: await readCopySummary(dir) };
    }));
    const runs = hookRuns(await readLog(cache));
    const fts5 = await (o.fts5 ?? fts5Available)();
    const nodeVersion = o.nodeVersion ?? process.versions.node;
    const hooks = await hookStates(o.env, installation.record, o.hookCliPath && o.hookNodePath ? { cliPath: o.hookCliPath, nodePath: o.hookNodePath } : undefined);
    const promptSearch = await readCliSettings(config);
    const reminders = await olderReminders(o.env, o.cwd ?? process.cwd());

    if (o.json) {
      out(JSON.stringify({
        cliVersion: o.cliVersion,
        node: nodeVersion,
        fts5,
        credentialsFile: { path: file, modeOk: read.state !== "insecure" },
        profiles: rows.map(({ profile: p, state: s, copy: c }) => ({
          key: p.key,
          deployment: p.deployment,
          workspaceName: p.workspaceName,
          workspaceSlug: p.workspaceSlug,
          refused: p.refusedAt !== null,
          lastSuccessAt: s.lastSuccessAt,
          lastAttemptAt: s.lastAttemptAt,
          failures: s.failures,
          // GH-860 settled detail 23: from the local copy, or null when there is none.
          decisions: c?.decisions ?? null,
          areas: c?.areas ?? null,
          boundAreaId: c?.boundAreaId ?? null,
          localCopyBytes: c?.bytes ?? null,
        })),
        repository: repositoryJson(repo),
        // GH-1071: null whenever the C-113 line is not printed.
        sessionBlock: figures === null ? null : {
          rulesTotal: figures.total, rulesAtStart: figures.atStart, rulesWithFirstPrompt: figures.total - figures.atStart,
          chars: figures.text.length, approxTokens: approxTokens(figures.text.length),
        },
        hooks: hooks.map(({ assistant, file, on, events, nodePathExists, cliPathExists, current }) => ({ assistant, file, on, events, nodePathExists, cliPathExists, current })),
        promptSearch: { state: promptSearch.promptSearch, source: promptSearch.source },
        projectReminders: reminders,
        hookRuns: runs,
        installation: installation.state === "ok"
          ? {
              deployment: installation.record!.deployment,
              bundleVersion: installation.record!.bundleVersion,
              assistants: installation.assistants.map((a) => ({ id: a.id, known: a.known, scope: a.scope, skill: a.skill, skillState: a.skillState, owned: a.owned, endpoint: a.endpoint, plugins: a.plugins })),
            }
          : null,
        ...(o.verify ? { verify: await verifyAssistants(installation.assistants, { env: o.env, cwd: o.cwd ?? process.cwd(), platform, clientTimeoutMs: o.clientTimeoutMs, record: installation.record }) } : {}),
      }, null, 2));
      return 0;
    }

    if (rows.length === 0) out(C23_NONE);
    for (const { profile: p, state: s, copy: c } of rows) {
      const host = deploymentHost(p.deployment);
      if (p.refusedAt !== null) {
        out(C23_REFUSED(p.workspaceName, host));
        continue;
      }
      // Settled details 23 and 28: the date is the last confirmed sync, or the copy's own when state.json is gone.
      const parts = [c ? C23(p.workspaceName, host, c.decisions, dateInWords(s.lastSuccessAt ?? c.syncedAt ?? now())) : C23_NO_COPY(p.workspaceName, host)];
      if (s.failures > 0) parts.push(C23_FAILURES(s.failures));
      if (c?.boundAreaName) parts.push(C23_ACCESS(c.boundAreaName));
      // GH-1014 criterion 6: a sync that failed makes the local copy stale, and is one of the three attention values.
      out(parts.join(" "), s.failures > 0);
    }
    if (repositoryText) out(repositoryText);
    // GH-1071: straight after C-24, what a new Claude Code session loads of the Rules for every file.
    if (figures) out(C113(figures.total, figures.atStart, figures.text.length, figures.total - figures.atStart));
    // GH-855 settled details 24, 37 and 41: after the repository line, C-25 for each assistant whose config folder exists, then C-26 per file.
    for (const h of hooks) {
      if (!h.folderExists) continue;
      const name = ASSISTANT_NAME[h.assistant];
      // GH-1108: hooks that are on but are not what this CLI would write take the attention role, as other
      // not-current lines do, and say which command refreshes them.
      if (!h.on) out(C25_OFF(name));
      else if (!h.nodePathExists || !h.cliPathExists) out(`${C25_ON(name, h.file)} ${C25_GONE}`);
      else if (h.current === false) out(C126(name, h.file), true);
      else out(C25_ON(name, h.file));
    }
    // GH-991: straight after the hook lines, before any C-26 line.
    out(promptSearchStatusLine(promptSearch, config));
    // GH-1002: each recorded assistant, its skill's state and who owns its connection, then --verify's live check.
    for (const a of installation.assistants) {
      if (!a.known) { out(C89(a.id)); continue; }
      // GH-1014 criterion 6: a skill or connection that is not current takes the attention role. `owned` says who
      // wrote the connection, not whether it is current, so it is not part of this.
      out(C87(ASSISTANT_NAME[a.id as Assistant], a.scope, a.skillState, a.owned), a.skillState !== "current");
      // GH-1003: OpenCode's two plugin files are reported beside its skill.
      if (a.plugins) out(C90(ASSISTANT_NAME[a.id as Assistant], a.plugins.server, a.plugins.hook));
    }
    if (o.verify) {
      const states = await verifyAssistants(installation.assistants, { env: o.env, cwd: o.cwd ?? process.cwd(), platform, clientTimeoutMs: o.clientTimeoutMs, record: installation.record });
      for (const a of installation.assistants) if (a.known) {
        const state = states[a.id];
        out(C88(ASSISTANT_NAME[a.id as Assistant], state.state, state.endpoint ?? ""), state.state !== "current");
      }
    }
    for (const file of reminderFiles(reminders)) out(C26(file));
    if (read.state === "insecure") out(C27(file));
    if (!fts5) out(C27_FTS5(nodeVersion));
    // GH-1014 criterion 6: a hook run that stopped at the time limit or errored takes the attention role.
    out(runs.p50Ms === null || runs.p95Ms === null ? C28_NONE : C28(runs.count, runs.p50Ms, runs.p95Ms, runs.deadline, runs.errors), runs.deadline > 0 || runs.errors > 0);
    // GH-1005 item 5: the cached once-a-day check, never a network call, so `status` still makes none.
    const newer = await (await import("./self.mjs")).cachedUpdate({ env: o.env, platform, cliVersion: o.cliVersion });
    if (newer && !o.json) o.stderr.write(`${line("progress", C92(newer), errOn)}\n`);
    return 0;
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 0;
  }
}
