// precedent setup (A12.1, as GH-1002 makes it the installer): resolve the deployment and this folder's
// .precedent.json, detect the assistants, install the skill and the connection for each, then sign in and sync when the
// file names a workspace, and offer hooks. It calls the commands' own functions, not child processes, and in user scope
// it writes nothing into this folder. GH-1015: in a terminal it draws the whole flow with @clack/prompts (intro, the
// scope and assistant questions, the plan note, the one confirmation, the sync spinner and the outro), through
// `./vendor.mjs`; --scope, --assistant, --yes and --json keep the plain flow.
import { ASSISTANTS, ASSISTANT_NAME, BINARY, binaryOnPath, configFolder, foundAssistants, hookSettingsPath, isAssistant, isScope, mcpUrl, needsBinary, type Assistant, type Scope } from "./assistants.mjs";
import {
  C14, C14_OTHER, C15, C15_NO_FILE, C41, C41_OFF, C62, C63C, C63E, C63H, C73, C73_DECLINED, C73_NO_TTY, C73_QUESTION, C75, C77, C78, C92, C93, C94, C95, C96,
  C102, C102_USER, C102_USER_HINT, C102_PROJECT, C102_PROJECT_NONE, C103, C103_NOT_FOUND, C103_NO_BINARY, C103_CODEX_PROJECT, C104_TITLE, C104_LINE,
  C104_LINE_CODEX_PROJECT, C104_REPLACING, C104_REPLACING_UNKNOWN, C104_ACCOUNT, C104_REPOSITORY, C104_HOOKS, C105_QUESTION, C105_REPLACING,
  C105_REPLACING_UNKNOWN, C106_INTRO, C106_INSTALLING, C106_SYNCING, C106_OUTRO, C107, C109, joinWithAnd,
} from "./copy.mjs";
import { profileKey, readCredentials, type Profile } from "./credentials.mjs";
import { hookStates, runHooksOn, type HooksOnOptions } from "./hooks-install.mjs";
import { bufferOutput, humanFor, installPlan, readAntigravityMcp, readInstallation, readMcpEntry, replacementOf, writeInstallation, type Human, type McpRead, type PlanAssistant } from "./installation.mjs";
import { readCopySummary } from "./local-copy.mjs";
import { commandLog, errorCode, type CommandLog } from "./log.mjs";
import { cacheDir, configDir, logPath, profileDir, type Env } from "./paths.mjs";
import { parseProjectFile } from "./project-file.mjs";
import { findProjectFile, originOf, projectRoot } from "./repository.mjs";
import { DEFAULT_DEPLOYMENT, parseDeployment, signIn, type SignInOptions } from "./sign-in.mjs";
import { colourOn, line, paint } from "./style.mjs";
import { syncAndLog, syncRepositoryIds, type SyncOptions } from "./sync.mjs";
import { asWritable, ask, isTty, type Output } from "./terminal.mjs";
import { sha256 } from "./write-file.mjs";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { Readable } from "node:stream";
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
  /** --no-hooks: leave hooks off. */
  noHooks?: boolean;
  /** --yes: accept the plan without asking. */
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
  const log = commandLog(cache, "setup", o.cliVersion, o.now ?? (() => new Date()), o.env);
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

/**
 * GH-1015 item 7: the interactive flow's human lines. Outcomes take clack's success symbol, progress lines its info
 * symbol and errors its error symbol, all on stderr, with the role colours of `style.mts` applied to the text.
 */
function clackHuman(o: SetupOptions, clack: typeof import("./vendor.mjs")): Human {
  const out = asWritable(o.stderr);
  const on = colourOn(o.stderr, o.env);
  return {
    json: false,
    stdout: o.stderr,
    stderr: o.stderr,
    progress: (text) => clack.log.info(line("progress", text, on), { output: out }),
    outcome: (text) => clack.log.success(line("outcome", text, on), { output: out }),
    err: (text) => clack.log.error(line("error", text, on), { output: out }),
  };
}

async function run(o: SetupOptions, log: CommandLog, platform: NodeJS.Platform): Promise<number> {
  const now = o.now ?? (() => new Date());
  // GH-1015 item 7: the interactive flow replaces this with a clack-backed one below, once vendor is loaded.
  let human = humanFor(o);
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
  if (found.kind === "file") {
    const check = parseProjectFile(found.text);
    if (!check.ok) return failed("repository", C15(check.path), 4);
    project = check.file;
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

  // 2. GH-1015: the repository root a project-scope install goes to, read once. GH-1015 item 1: the flow is interactive
  // when both streams are terminals and neither --yes nor --json was given.
  const projectRootPath = await projectRoot(o.cwd);
  const root = projectRootPath ?? o.cwd;
  const interactive = isTty(o.stdin) && isTty(o.stderr) && !o.yes && !o.json;

  // 3. The scope. --scope fixes it; the interactive flow asks; the plain flow keeps today's default.
  let scope: Scope = "user";
  if (o.scope !== undefined) {
    if (!isScope(o.scope)) return failed("scope", C63H(o.scope), 2);
    scope = o.scope;
  }
  // GH-1015 item 2: a project-scope run outside a repository stops with C-107 and changes nothing.
  if (scope === "project" && projectRootPath === null) return failed("scope", C107, 2);

  // The assistants: detected once, for the checklist's default set and for --assistant's, and each one's command read
  // once, so the checklist can say why an option is disabled.
  const foundAssistantsList = await foundAssistants(o.env, platform);
  const onPath = new Map<Assistant, boolean>();
  const selectable: Assistant[] = [];
  for (const id of ASSISTANTS) {
    // GH-1003 / GH-1087: OpenCode and Antigravity need no binary, because setup never runs an `opencode` or `agy` command.
    const on = !needsBinary(id) ? true : Boolean(await binaryOnPath(id, o.env, platform));
    onPath.set(id, on);
    if (foundAssistantsList.includes(id) && on) selectable.push(id);
  }
  const folders = ASSISTANTS.map((a) => configFolder(a, o.env)).join(", ");
  const binaries = joinWithAnd(ASSISTANTS.map((a) => BINARY[a]));

  let chosen: Assistant[];
  if (o.assistant !== undefined) {
    for (const value of o.assistant) if (!isAssistant(value)) return failed("assistant", C63E(value), 2);
    const set = new Set(o.assistant as Assistant[]);
    chosen = ASSISTANTS.filter((a) => set.has(a));
    if (chosen.length === 0) return failed("assistant", C77(folders, binaries), 1);
  } else if (interactive) {
    // GH-1015 item 4: with nothing selectable, stop before any prompt with today's C-77.
    if (selectable.length === 0) return failed("assistant", C77(folders, binaries), 1);
    chosen = [];
  } else {
    chosen = foundAssistantsList;
    if (chosen.length === 0) return failed("assistant", C77(folders, binaries), 1);
  }

  // GH-1105 D4: re-running setup turns hooks on for the chosen assistants, whatever an earlier `hooks off` did, unless
  // --no-hooks is given. Confirming the plan (or --yes) is the consent for them (D3).
  const withHooks = !o.noHooks;
  const ourUrl = mcpUrl(deployment);

  // GH-1015 items 3, 4 and 7: the interactive flow opens, asks the scope and the assistants, and prints the plan with
  // clack. The `--scope` and `--assistant` options each skip their question.
  let clack: typeof import("./vendor.mjs") | null = null;
  if (interactive) {
    clack = await import("./vendor.mjs");
    const out = asWritable(o.stderr);
    const coloured = colourOn(o.stderr, o.env);
    human = clackHuman(o, clack);
    clack.intro(`${C106_INTRO}  ${paint("muted", o.cliVersion, coloured)}`, { output: out });
    clack.log.info(C106_INSTALLING(new URL(deployment).host), { output: out });
    if (o.scope === undefined) {
      const answer = await clack.select({
        message: C102,
        options: [
          { value: "user", label: C102_USER, hint: C102_USER_HINT },
          { value: "project", label: C102_PROJECT, hint: projectRootPath ?? C102_PROJECT_NONE, disabled: projectRootPath === null },
        ],
        initialValue: "user",
        input: o.stdin as unknown as Readable,
        output: out,
      });
      if (clack.isCancel(answer)) return failed("declined", C73_DECLINED, 1);
      scope = answer as Scope;
    }
    if (o.assistant === undefined) {
      const answer = await clack.multiselect({
        message: C103,
        options: ASSISTANTS.map((id) => ({
          value: id,
          label: ASSISTANT_NAME[id],
          hint: !foundAssistantsList.includes(id) ? C103_NOT_FOUND : !onPath.get(id) ? C103_NO_BINARY(BINARY[id]) : id === "codex" && scope === "project" ? C103_CODEX_PROJECT : undefined,
          disabled: !selectable.includes(id),
        })),
        initialValues: selectable,
        required: true,
        input: o.stdin as unknown as Readable,
        output: out,
      });
      if (clack.isCancel(answer)) return failed("declined", C73_DECLINED, 1);
      const set = new Set(answer as Assistant[]);
      chosen = ASSISTANTS.filter((a) => set.has(a));
    }
  }

  // 4. A chosen assistant whose command is not on PATH stops the run before any change (non-interactive, or --assistant).
  for (const id of chosen) {
    if (!needsBinary(id)) continue;
    if (!(await binaryOnPath(id, o.env, platform))) return failed("binary", C78(ASSISTANT_NAME[id], configFolder(id, o.env), BINARY[id]), 1);
  }

  // GH-1015 item 5: read each chosen assistant's live connection once, so the plan and the replacement agree and no
  // second `mcp get` runs inside the installer. GH-1087: Antigravity reads mcp_config.json directly.
  const liveMcp = new Map<Assistant, McpRead>();
  for (const id of chosen) {
    if (id === "opencode") continue;
    const mcp = id === "antigravity"
      ? await readAntigravityMcp(o.env, resolve(root), scope)
      : await readMcpEntry(id, o.env, o.cwd, platform, o.clientTimeoutMs);
    if (mcp.kind === "error") return failed("mcp", id === "antigravity" ? mcp.message : C75(ASSISTANT_NAME[id], mcp.message), 1);
    liveMcp.set(id, mcp);
  }
  plan = {
    assistants: chosen.map((id) => {
      const mcp = liveMcp.get(id);
      const replaces = mcp ? replacementOf(mcp, ourUrl) : undefined;
      return { id, scope, hooks: withHooks, ...(replaces !== undefined ? { replaces } : {}) };
    }),
  };

  // GH-1049: when an existing record has this assistant's hooks installed in a file this scope or root move leaves
  // behind, the plan names it with C-109 directly after the assistant's line. The installer removes the handlers below;
  // this only reads the record.
  const existing = await readInstallation(config, o.env);
  const previousHooksFile = (id: Assistant): string | null => {
    if (id === "opencode" || existing.state !== "ok") return null;
    const previous = existing.record.assistants[id];
    if (!previous?.hooks.installed || previous.hooks.file === undefined) return null;
    return previous.hooks.file === hookSettingsPath(id, o.env, resolve(root), scope) ? null : previous.hooks.file;
  };

  if (interactive && clack) {
    // GH-1015 item 6: the plan, then the one confirmation. A No or a cancel changes nothing.
    const lines = plan.assistants.flatMap((entry) => {
      const name = ASSISTANT_NAME[entry.id];
      let text = entry.id === "codex" && scope === "project" ? C104_LINE_CODEX_PROJECT(name) : C104_LINE(name);
      if (entry.replaces !== undefined) text += entry.replaces === null ? C104_REPLACING_UNKNOWN : C104_REPLACING(entry.replaces);
      const moving = previousHooksFile(entry.id);
      return moving === null ? [text] : [text, C109(name, moving)];
    });
    // The `chosen` role marks the place the install will go, indigo's "place and choice" (DESIGN.md).
    lines.push(paint("chosen", scope === "user" ? C104_ACCOUNT : C104_REPOSITORY(root), colourOn(o.stderr, o.env)));
    if (withHooks) lines.push(C104_HOOKS);
    clack.note(lines.join("\n"), C104_TITLE, { output: asWritable(o.stderr) });
    // GH-1015 criterion 1 and the mockup: Yes is the drawn default, so Return accepts the plan.
    if (!(await ask(C105_QUESTION, { stdin: o.stdin, output: o.stderr, initialValue: true }))) return failed("declined", C73_DECLINED, 1);
  } else {
    human.progress(C73(chosen.map((id) => ASSISTANT_NAME[id]).join(" and "), scope, withHooks));
    // GH-1015 item 5: the plain flow prints the replacement line as progress.
    for (const entry of plan.assistants) {
      if (entry.replaces !== undefined) human.progress(entry.replaces === null ? C105_REPLACING_UNKNOWN : C105_REPLACING(entry.replaces));
      // GH-1049: the plain flow names a moved hooks file too, so --yes shows the same line as the drawn plan.
      const moving = previousHooksFile(entry.id);
      if (moving !== null) human.progress(C109(ASSISTANT_NAME[entry.id], moving));
    }
    if (!o.yes) {
      // GH-1014: the question is drawn on stderr, so stderr, not stdout, must be a terminal.
      if (!(isTty(o.stdin) && isTty(o.stderr))) return failed("terminal", C73_NO_TTY, 1);
      if (!(await ask(C73_QUESTION, { stdin: o.stdin, output: o.stderr }))) return failed("declined", C73_DECLINED, 1);
    }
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
            if (await ask(C95(bin, profile), { stdin: o.stdin, output: o.stderr })) {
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
  const installed = await installPlan({ env: o.env, cwd: o.cwd, root, cliVersion: o.cliVersion, deployment, cliPath, nodePath: o.nodePath, plan, live: liveMcp, human, platform, clientTimeoutMs: o.clientTimeoutMs });
  files.push(...installed.files);
  commands.push(...installed.commands);
  if (installed.exit !== 0) {
    // installPlan already named the failure on stderr; the log carries its step.
    await log.line("failed", installed.error?.code ?? "install");
    emitJson(false, deployment, installed.bundleVersion, installed.error);
    return installed.exit;
  }
  const record = installed.record!;

  // 6. The project steps, when .precedent.json names a workspace. GH-1049: a failure here is recorded, not returned,
  // so step 7 and the record write still run, and the hooks offer does not depend on the sign-in or the sync succeeding.
  let projectFailure: { code: string; message: string; exit: number } | null = null;
  let summary: { workspaceName: string; decisions: number } | null = null;
  if (project) {
    // A ref object: the callback assigns after `signIn`, which TypeScript's control flow cannot track on a plain let.
    const signedIn: { current: { id: string; name: string } | null } = { current: null };
    project: {
      const key = profileKey(deployment, project.workspaceId.toLowerCase());
      let profile = await liveProfile(config, key, platform);
      if (!profile) {
        const code = await signIn({
          ...o.signIn, onSignedIn: (workspace) => { signedIn.current = workspace; }, workspaceHint: project.workspaceId, deployment, env: o.env,
          stdout: o.json ? o.stderr : o.stdout, stderr: o.stderr, cliVersion: o.cliVersion, now, platform,
        });
        // signIn printed its own message; setup names only the step.
        if (code !== 0) { projectFailure = { code: "sign_in", message: "", exit: code }; break project; }
        profile = await liveProfile(config, key, platform);
        if (!profile) {
          // GH-1049: when the person just signed in to another workspace, C-14 names it rather than reading as if
          // no sign-in happened.
          const other = signedIn.current;
          const message = other && other.id !== project.workspaceId.toLowerCase() ? C14_OTHER(other.name, deployment) : C14(deployment);
          projectFailure = { code: "sign_in", message, exit: 3 };
          break project;
        }
      }
      const own = project.version === 3 ? project.repositoryId.toLowerCase() : null;
      // GH-1015 item 7: in the interactive flow the sync runs inside a clack spinner, and its own result line replaces
      // the spinner; elsewhere its lines go straight to their stream, as today.
      const syncOut = bufferOutput(o.json ? o.stderr : o.stdout);
      const syncErr = bufferOutput(o.stderr);
      const spin = interactive && clack ? clack.spinner({ output: asWritable(o.stderr) }) : null;
      spin?.start(C106_SYNCING);
      const synced = await syncAndLog(profile, { ...o.sync, env: o.env, stdout: syncOut, stderr: syncErr, cliVersion: o.cliVersion, now, platform }, () => syncRepositoryIds(cache, profile, own));
      if (spin) {
        // The result line on success, or the failure line, replaces the spinner; when the result showed, the failure
        // text (if any) follows it, so nothing is dropped.
        spin.stop((syncOut.text || syncErr.text).replace(/\n+$/, ""));
        if (syncOut.text) o.stderr.write(syncErr.text);
      } else {
        (o.json ? o.stderr : o.stdout).write(syncOut.text);
        o.stderr.write(syncErr.text);
      }
      if (synced.exit !== 0) { projectFailure = { code: "sync", message: "", exit: synced.exit }; break project; }
      const copy = await readCopySummary(profileDir(cache, profile.deployment, profile.workspaceId));
      if (!copy) { projectFailure = { code: "sync", message: C62(logPath(cache)), exit: 1 }; break project; }
      summary = { workspaceName: profile.workspaceName, decisions: copy.decisions };
    }
  }

  // 7. Turn hooks on for each chosen assistant, after the project steps and after the install; the run turns them on
  // whether or not there is a project file (settled ruling 3). Every hook line goes to stderr.
  let hooksFailed = false;
  if (withHooks) {
    for (const id of chosen) {
      // GH-1049: the record installPlan returned names the file this assistant's hooks go in, which is the project
      // file for a project install. OpenCode's hook is a plugin, so its file is left to `hooks on` itself.
      const result = await runHooksOn({
        env: o.env, stdin: o.stdin, stdout: o.stderr, stderr: o.stderr, cwd: o.cwd, cliVersion: o.cliVersion,
        cliPath, nodePath: o.nodePath, now, platform, assistant: id, beforeRename: o.beforeRename,
        file: id === "opencode" ? undefined : record.assistants[id]?.hooks.file,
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
    // GH-1015 item 7: an outcome line, printed through clack's success symbol in the interactive flow.
    human.outcome(on.length > 0 ? C41(summary.workspaceName, summary.decisions, on.map((id) => ASSISTANT_NAME[id]).join(", ")) : C41_OFF(summary.workspaceName, summary.decisions));
  } else if (projectFailure === null && installed.installed.length > 0) {
    // C-15 with no .precedent.json, only when this run installed something and no project step failed.
    human.outcome(C15_NO_FILE);
  }
  // GH-1049: the record is written before any failure is returned, so the assistant stays installed and the hooks
  // offer survives a failed sign-in or sync.
  await writeInstallation(config, final);
  if (hooksFailed) {
    // The hooks failure decides the exit code; a project failure's own message is still printed before it.
    if (projectFailure?.message) human.err(projectFailure.message);
    return failed("hooks", "", 1);
  }
  if (projectFailure) return failed(projectFailure.code, projectFailure.message, projectFailure.exit);
  if (interactive && clack) clack.outro(C106_OUTRO, { output: asWritable(o.stderr) });
  await log.line("finished");
  emitJson(true, deployment, installed.bundleVersion, null);
  return 0;
}
