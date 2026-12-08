// precedent setup (A12.1, as GH-1002 makes it the installer): resolve the deployment and this folder's
// .precedent.json, detect the assistants, install the skill and the connection for each, then sign in and sync when the
// file names a workspace, and offer hooks. It calls the commands' own functions, not child processes, and in user scope
// it writes nothing into this folder.
import { ASSISTANTS, ASSISTANT_NAME, BINARY, binaryOnPath, configFolder, foundAssistants, isAssistant, isScope, type Assistant, type Scope } from "./assistants.mjs";
import {
  C14, C15, C15_NO_FILE, C41, C41_OFF, C62, C63C, C63E, C63H, C73, C73_DECLINED, C73_NO_TTY, C73_QUESTION, C77, C78, C92, C93, C94, C95, C96, joinWithAnd,
} from "./copy.mjs";
import { profileKey, readCredentials, type Profile } from "./credentials.mjs";
import { hookStates, runHooksOn, type HooksOnOptions } from "./hooks-install.mjs";
import { humanFor, installPlan, readInstallation, writeInstallation, type PlanAssistant } from "./installation.mjs";
import { readCopySummary } from "./local-copy.mjs";
import { commandLog, errorCode, type CommandLog } from "./log.mjs";
import { cacheDir, configDir, logPath, profileDir, type Env } from "./paths.mjs";
import { parseProjectFile } from "./project-file.mjs";
import { findProjectFile, originOf } from "./repository.mjs";
import { DEFAULT_DEPLOYMENT, parseDeployment, signIn, type SignInOptions } from "./sign-in.mjs";
import { syncAndLog, syncRepositoryIds, type SyncOptions } from "./sync.mjs";
import { isTty, questionReader, type Output, type QuestionReader } from "./terminal.mjs";
import { sha256 } from "./write-file.mjs";
import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export type SetupOptions = {
  env: Env;
  stdin: NodeJS.ReadableStream;
  stdout: Output;
  stderr: Output;
  /** The working folder whose .precedent.json is read. Required, so a test never reads this repository's own file. */
  cwd: string;
  cliVersion: string;
  /** The real paths of the running precedent.mjs and of node, for the hook entries. */
  cliPath: string;
  nodePath: string;
  /** --assistant, repeatable. Absent means every assistant found. */
  assistant?: string[];
  /** --scope: user (the default) or one repository. */
  scope?: string;
  /** --deployment, used only when there is no .precedent.json. */
  deployment?: string;
  /** --no-hooks: never offer hooks. */
  noHooks?: boolean;
  /** --yes: accept the plan, and never install hooks. */
  yes?: boolean;
  /** --json: one object on stdout, every human line on stderr. */
  json?: boolean;
  now?: () => Date;
  platform?: NodeJS.Platform;
  /** How long a client command may run before it is killed; tests pass a short one. */
  clientTimeoutMs?: number;
  /** sign-in's own test options, passed through. */
  signIn?: Pick<SignInOptions, "openBrowser" | "timeoutMs" | "hostname" | "lockWaitMs" | "sync">;
  /** sync's own test options, passed through. */
  sync?: Pick<SyncOptions, "fts5" | "nodeVersion" | "lockWaitMs" | "credentialsLockWaitMs" | "pageTimeoutMs">;
  beforeRename?: HooksOnOptions["beforeRename"];
};

/** One `setup` log line: `finished`, or `failed` with the step, or `error` from an unexpected failure. */
export async function setup(o: SetupOptions): Promise<number> {
  const platform = o.platform ?? process.platform;
  const cache = cacheDir(o.env, platform);
  const log = commandLog(cache, "setup", o.cliVersion, o.now ?? (() => new Date()));
  try {
    return await run(o, log, platform);
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    // Settled ruling 4: an unexpected failure under --json still emits the failure object.
    if (o.json) o.stdout.write(`${JSON.stringify({ ok: false, command: "setup", deployment: null, bundleVersion: null, plan: { assistants: [] }, files: [], commands: [], error: { code: "unexpected", message: C62(logPath(cache)) } }, null, 2)}\n`);
    return 1;
  }
}

/** The profile for `key` when it is stored and not refused. A file other users can read gives none: sign-in then says why. */
async function liveProfile(config: string, key: string, platform: NodeJS.Platform): Promise<Profile | undefined> {
  const read = await readCredentials(config, platform);
  if (read.state !== "ok") return undefined;
  return read.credentials.profiles.find((p) => p.key === key && p.refusedAt === null);
}

async function run(o: SetupOptions, log: CommandLog, platform: NodeJS.Platform): Promise<number> {
  const now = o.now ?? (() => new Date());
  const human = humanFor(o);
  const cache = cacheDir(o.env, platform);
  const config = configDir(o.env, platform);
  const files: { path: string; sha256: string }[] = [];
  const commands: string[][] = [];
  let plan: { assistants: PlanAssistant[] } = { assistants: [] };

  const emitJson = (ok: boolean, deployment: string | null, bundleVersion: string | null, error: { code: string; message: string } | null) => {
    if (o.json) o.stdout.write(`${JSON.stringify({ ok, command: "setup", deployment, bundleVersion, plan, files, commands, error }, null, 2)}\n`);
  };
  const failed = async (code: string, message: string, exit: number) => {
    if (message) human.err(message);
    await log.line("failed", code);
    emitJson(false, deployment, null, { code, message });
    return exit;
  };

  // 1. The deployment: the working folder's .precedent.json, else --deployment, else the default. An invalid or
  // unreadable file stops the run before any change, with today's exit code 4.
  const found = await findProjectFile(o.cwd);
  let project = null;
  let deployment = "";
  let root = o.cwd;
  if (found.kind === "file") {
    const check = parseProjectFile(found.text);
    if (!check.ok) return failed("repository", C15(check.path), 4);
    project = check.file;
    root = found.root;
    const origin = originOf(project.deployment) ?? project.deployment;
    const parsed = parseDeployment(origin);
    if (!parsed) return failed("deployment", C63C(origin), 2);
    deployment = parsed;
  } else if (found.kind === "invalid") {
    return failed("repository", C15("body"), 4);
  } else {
    const given = o.deployment ?? DEFAULT_DEPLOYMENT;
    const parsed = parseDeployment(given);
    if (!parsed) return failed("deployment", C63C(given), 2);
    deployment = parsed;
  }

  // 2 and 3. Detect, choose and confirm the plan.
  let scope: Scope = "user";
  if (o.scope !== undefined) {
    if (!isScope(o.scope)) return failed("scope", C63H(o.scope), 2);
    scope = o.scope;
  }
  let chosen: Assistant[];
  if (o.assistant === undefined) {
    chosen = await foundAssistants(o.env, platform);
  } else {
    for (const value of o.assistant) if (!isAssistant(value)) return failed("assistant", C63E(value), 2);
    const set = new Set(o.assistant as Assistant[]);
    chosen = ASSISTANTS.filter((a) => set.has(a));
  }
  if (chosen.length === 0) {
    const folders = ASSISTANTS.map((a) => configFolder(a, o.env)).join(", ");
    const binaries = joinWithAnd(ASSISTANTS.map((a) => BINARY[a]));
    return failed("assistant", C77(folders, binaries), 1);
  }

  // 4. A chosen assistant whose command is not on PATH stops the run before any change. GH-1003: OpenCode needs no
  // binary, because nothing it installs ever runs an `opencode` command.
  for (const id of chosen) {
    if (id === "opencode") continue;
    if (!(await binaryOnPath(id, o.env, platform))) return failed("binary", C78(ASSISTANT_NAME[id], configFolder(id, o.env), BINARY[id]), 1);
  }

  const withHooks = !o.yes && !o.noHooks;
  plan = { assistants: chosen.map((id) => ({ id, scope, hooks: withHooks })) };
  human.progress(C73(chosen.map((id) => ASSISTANT_NAME[id]).join(" and "), scope, withHooks));

  let reader: QuestionReader | null = null;
  try {
    if (!o.yes) {
      if (!(isTty(o.stdin) && isTty(o.stdout))) return failed("terminal", C73_NO_TTY, 1);
      reader = questionReader(o.stdin);
      if (!(await reader.ask(C73_QUESTION, o.stderr))) return failed("declined", C73_DECLINED, 1);
    }

    // 4. GH-1005 items 3, 5 and 8: a CLI running from its built dist (npx or an installed copy) puts its own copy
    // under the config folder and writes the launcher, so every hook below names that copy and never `npx`. Under
    // --json or --yes the shell profile is never edited; the PATH line is offered only in a terminal.
    let cliPath = o.cliPath;
    if (basename(dirname(fileURLToPath(import.meta.url))) === "dist") {
      try {
        const self = await import("./self.mjs");
        const before = await self.readCliState(config);
        const own = await self.installSelf({ env: o.env, platform, version: o.cliVersion, nodePath: o.nodePath, state: before });
        cliPath = own.state.shim;
        human.progress(C94(o.cliVersion, own.state.dir));
        const newer = await self.refreshUpdateCheck({ env: o.env, platform, cliVersion: o.cliVersion, now });
        if (newer) human.progress(C92(newer));
        const profile = self.shellProfilePath(o.env, platform);
        const bin = self.binDir(config);
        if (!profile) {
          // GH-1005 D5: Windows has no shell profile to edit, so setup only prints the line to add by hand.
          human.progress(C93(bin));
        } else {
          const line = self.pathLineFor(config);
          if (!(await readFile(profile, "utf8").catch(() => "")).split(/\r?\n/).includes(line)) {
            human.progress(C93(bin));
            if (!o.yes && !o.json && isTty(o.stdin) && isTty(o.stderr)) {
              reader ??= questionReader(o.stdin);
              if (await reader.ask(C95(bin, profile), o.stderr)) {
                await self.addPathLine(profile, line);
                const now = await self.readCliState(config);
                if (now) await self.writeCliState(config, { ...now, path: { file: profile, line } });
                human.progress(C96(bin, profile));
              }
            }
          }
        }
      } catch (error) {
        return failed("cli", error instanceof Error ? error.message : String(error), 1);
      }
    }

    // 5. Install the skill and the connection for each chosen assistant.
    const installed = await installPlan({ env: o.env, cwd: o.cwd, root, cliVersion: o.cliVersion, deployment, cliPath, nodePath: o.nodePath, plan, human, platform, clientTimeoutMs: o.clientTimeoutMs });
    files.push(...installed.files);
    commands.push(...installed.commands);
    if (installed.exit !== 0) {
      // installPlan already named the failure on stderr; the log carries its step.
      await log.line("failed", installed.error?.code ?? "install");
      emitJson(false, deployment, installed.bundleVersion, installed.error);
      return installed.exit;
    }
    const record = installed.record!;

    // 6. The project steps, when .precedent.json names a workspace.
    let summary: { workspaceName: string; decisions: number } | null = null;
    if (project) {
      const key = profileKey(deployment, project.workspaceId.toLowerCase());
      let profile = await liveProfile(config, key, platform);
      if (!profile) {
        const code = await signIn({ ...o.signIn, deployment, env: o.env, stdout: o.json ? o.stderr : o.stdout, stderr: o.stderr, cliVersion: o.cliVersion, now, platform });
        if (code !== 0) return failed("sign_in", "", code);
        profile = await liveProfile(config, key, platform);
        if (!profile) return failed("sign_in", C14(deployment), 3);
      }
      const live = profile;
      const own = project.version === 3 ? project.repositoryId.toLowerCase() : null;
      const synced = await syncAndLog(live, { ...o.sync, env: o.env, stdout: o.json ? o.stderr : o.stdout, stderr: o.stderr, cliVersion: o.cliVersion, now, platform }, () => syncRepositoryIds(cache, live, own));
      if (synced.exit !== 0) return failed("sync", "", synced.exit);
      const copy = await readCopySummary(profileDir(cache, live.deployment, live.workspaceId));
      if (!copy) return failed("sync", C62(logPath(cache)), 1);
      summary = { workspaceName: live.workspaceName, decisions: copy.decisions };
    }

    // 7. Offer hooks once per chosen assistant, after the project steps and after the install; the run offers them
    // whether or not there is a project file (settled ruling 3). Every hook line and prompt goes to stderr.
    let hooksFailed = false;
    if (withHooks) {
      for (const id of chosen) {
        const result = await runHooksOn({
          env: o.env, stdin: o.stdin, stdout: o.stderr, stderr: o.stderr, cwd: o.cwd, cliVersion: o.cliVersion,
          cliPath, nodePath: o.nodePath, now, platform, assistant: id, reader: reader ?? undefined, beforeRename: o.beforeRename,
        });
        if (result.fileFailed) hooksFailed = true;
      }
    }
    // GH-1003: `hooks on` for OpenCode writes the hook plugin and updates the record itself (settled 6), so the
    // record is read back before this final write, or the plugin entry it just recorded would be lost.
    const current = await readInstallation(config, o.env);
    const final = current.state === "ok" ? current.record : record;
    const states = (await hookStates(o.env, final)).filter((h) => h.on);
    // GH-1003 finding M1: OpenCode's hook state comes from the plugin's marker alone, so its record must name the
    // plugin too, or `parseInstallation` rejects a record that says hooks are installed with no plugin. An unreadable
    // plugin leaves `installed` false rather than writing a record the parser would reject.
    for (const state of states) {
      const entry = final.assistants[state.assistant];
      if (!entry) continue;
      if (state.assistant !== "opencode") { entry.hooks.installed = true; continue; }
      const bytes = await readFile(state.file).catch(() => null);
      if (!bytes) continue;
      entry.hooks.installed = true;
      entry.plugins = { ...entry.plugins!, hook: { path: state.file, sha256: sha256(bytes) } };
    }
    const on = states.map((h) => h.assistant);
    if (summary) {
      human.outcome(on.length > 0 ? C41(summary.workspaceName, summary.decisions, on.map((id) => ASSISTANT_NAME[id]).join(", ")) : C41_OFF(summary.workspaceName, summary.decisions));
    } else if (installed.installed.length > 0) {
      // C-15 with no .precedent.json, only when this run installed something.
      human.outcome(C15_NO_FILE);
    }
    if (hooksFailed) return failed("hooks", "", 1);

    await writeInstallation(config, final);
    await log.line("finished");
    emitJson(true, deployment, installed.bundleVersion, null);
    return 0;
  } finally {
    reader?.close();
  }
}
