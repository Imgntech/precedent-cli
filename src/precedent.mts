#!/usr/bin/env node
import module from "node:module";
module.enableCompileCache?.();
// GH-860 settled detail 35: node:sqlite makes Node 22 and 24 print an ExperimentalWarning on the real stderr, which a
// hook's stderr must never carry. Only that type is dropped; every other warning is passed on unchanged.
const emitWarning = process.emitWarning;
process.emitWarning = function (this: unknown, warning: string | Error, ...rest: unknown[]) {
  const [options] = rest;
  const type = typeof options === "string" ? options : (options as { type?: unknown } | undefined)?.type;
  if (type === "ExperimentalWarning" || (warning instanceof Error && warning.name === "ExperimentalWarning")) return;
  return (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
} as typeof process.emitWarning;

// The precedent command (A1.5): argument parsing and dispatch. Commands are loaded lazily, after the compile cache
// is on, so each run compiles only what it uses.
import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HOOK_DEADLINE_MS, PROMPT_HOOK_DEADLINE_MS } from "./limits.mjs";
import { SHIM_MARKER, type Env } from "./paths.mjs";
import { colourOn, labelLine, line } from "./style.mjs";
import type { Output } from "./terminal.mjs";

/**
 * The one source of truth for the version (GH-1005 item 1): this package's own package.json, read where the CLI runs.
 * `dist/precedent.mjs` sits beside it in the published tarball and in this checkout, so `precedent --version` and the
 * published version cannot disagree. `tests/cli-build.test.ts` writes the package.json beside a temporary build.
 */
export const CLI_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/**
 * `cwd` and `stdin` default to the process's own (GH-854 settled detail 37, GH-855 settled details 4 and 14); tests pass
 * a temporary folder and test streams, so they never read this repository's .precedent.json or this computer's terminal.
 */
export type MainIo = { env: Env; stdout: Output; stderr: Output; nodeVersion?: string; cwd?: string; stdin?: NodeJS.ReadableStream | string };

type Command = "sign-in" | "sign-out" | "status" | "sync" | "search" | "show" | "check" | "setup" | "upgrade" | "uninstall" | "hooks on" | "hooks off" | "prompt-search";
const COMMANDS: Record<string, Command> = {
  "sign-in": "sign-in", login: "sign-in", "sign-out": "sign-out", logout: "sign-out", status: "status", sync: "sync", search: "search", show: "show", check: "check", setup: "setup",
  upgrade: "upgrade", uninstall: "uninstall", "prompt-search": "prompt-search",
};
/** `strings` is a repeatable string option (GH-1002): every occurrence is kept, in order. */
type OptionType = "string" | "boolean" | "strings";
const OPTIONS: Record<Command, Record<string, OptionType>> = {
  "sign-in": { deployment: "string" },
  "sign-out": { workspace: "string" },
  status: { json: "boolean", verify: "boolean" },
  sync: { full: "boolean" },
  search: { all: "boolean", json: "boolean", tag: "strings" },
  show: { json: "boolean" },
  check: { staged: "boolean", base: "string", json: "boolean" },
  setup: { assistant: "strings", scope: "string", deployment: "string", "no-hooks": "boolean", yes: "boolean", json: "boolean" },
  upgrade: { deployment: "string", yes: "boolean", json: "boolean", cli: "boolean" },
  uninstall: { yes: "boolean", json: "boolean" },
  "hooks on": { assistant: "string" },
  "hooks off": { assistant: "string" },
  "prompt-search": {},
};
/** The commands whose words are not options: `search <words>`, `show <ref>` and `prompt-search [on|off]`. */
const TAKES_WORDS: readonly Command[] = ["search", "show", "prompt-search"];

/** Node 22.13 or later: the first release with everything the CLI uses unflagged (settled detail 16). */
function nodeSupported(version: string): boolean {
  const [major, minor] = version.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

type Parsed = { help: boolean; bad?: string; values: Record<string, string | boolean | string[]>; words: string[] };

/** Reads a command's options. The first unknown option, stray word or option without a value is reported (settled detail 29). */
function parseOptions(args: string[], spec: Record<string, OptionType>, takesWords = false, allowDashValue: readonly string[] = []): Parsed {
  const options = Object.fromEntries([["help", { type: "boolean" as const, short: "h" }], ...Object.entries(spec).map(([name, type]) => [name, type === "strings" ? { type: "string" as const, multiple: true } : { type }])]);
  const { tokens } = parseArgs({ args, options, strict: false, allowPositionals: true, tokens: true });
  const parsed: Parsed = { help: false, values: {}, words: [] };
  const refuse = (word: string) => { parsed.bad ??= word; };
  const knownFlag = (v: string) => v === "-h" || v === "--help" || (v.startsWith("--") && Object.hasOwn(spec, v.slice(2).split("=")[0]));
  for (const t of tokens) {
    if (t.kind === "option-terminator") continue;
    if (t.kind === "positional") {
      if (takesWords) parsed.words.push(t.value);
      else refuse(t.value);
      continue;
    }
    const type = t.name === "help" ? "boolean" : spec[t.name];
    if (!type) { refuse(t.rawName); continue; }
    if (type === "boolean") {
      if (t.inlineValue) refuse(t.rawName);
      else if (t.name === "help") parsed.help = true;
      else parsed.values[t.name] = true;
      continue;
    }
    // `--deployment` at the end, `--deployment=` and `--deployment --json` all lack a value.
    // For options in `allowDashValue` (such as `check --base`), an unknown dash-prefixed token like `-flag` is passed
    // through so the command can print its own ref-validation error (GH-1085 AC 5).
    const dashRefused = !t.inlineValue && t.value?.startsWith("-") && (!allowDashValue.includes(t.name) || knownFlag(t.value));
    if (!t.value || dashRefused) { refuse(t.rawName); continue; }
    if (type === "strings") {
      // GH-1002: a repeatable option keeps every value, in the order it was given.
      parsed.values[t.name] = [...((parsed.values[t.name] as string[] | undefined) ?? []), t.value];
    } else {
      parsed.values[t.name] = t.value;
    }
  }
  return parsed;
}

export async function main(argv: string[], io: MainIo): Promise<number> {
  const copy = await import("./copy.mjs");
  // GH-1014: help and usage are human output; an error line is red, and every line's command runs are cyan.
  const print = (stream: Output, text: string) => stream.write(`${line(stream === io.stderr ? "error" : "progress", text, colourOn(stream, io.env))}\n`);
  const nodeVersion = io.nodeVersion ?? process.versions.node;
  // `hooks run` (GH-854) is the one command that skips the check: it must always exit 0.
  if (!(argv[0] === "hooks" && argv[1] === "run") && !nodeSupported(nodeVersion)) {
    print(io.stderr, copy.C63G(nodeVersion));
    return 1;
  }
  const [word, ...rest] = argv;
  // `hooks run` never prints and always exits 0 (settled detail 38), so it is routed before any other parsing. `hooks on`
  // and `hooks off` (GH-855) are parsed below.
  if (word === "hooks" && rest[0] === "run") {
    const { hooksRun } = await import("./hooks-run.mjs");
    return hooksRun({ args: rest.slice(1), stdin: io.stdin ?? process.stdin, env: io.env, stdout: io.stdout, cliVersion: CLI_VERSION });
  }
  const helpFor: Record<Command, string> = {
    "sign-in": copy.HELP_SIGN_IN, "sign-out": copy.HELP_SIGN_OUT, status: copy.HELP_STATUS, sync: copy.HELP_SYNC, search: copy.HELP_SEARCH, show: copy.HELP_SHOW, check: copy.HELP_CHECK,
    setup: copy.HELP_SETUP, upgrade: copy.HELP_UPGRADE, uninstall: copy.HELP_UNINSTALL, "hooks on": copy.HELP_HOOKS, "hooks off": copy.HELP_HOOKS,
    "prompt-search": copy.HELP_PROMPT_SEARCH,
  };
  if (word === undefined || word === "--help" || word === "-h" || (word === "help" && rest.length === 0)) {
    print(io.stdout, copy.HELP);
    return 0;
  }
  if (word === "--version") {
    print(io.stdout, CLI_VERSION);
    return 0;
  }
  const target = word === "help" ? rest[0] : word;
  if (target === "hooks") {
    // GH-855 settled details 1 and 35: `hooks` takes `run` (above), `on` or `off`; anything else is the hooks help on
    // stderr. Help asked for is printed on stdout.
    const sub = rest[0];
    if (word === "help" || sub === "--help" || sub === "-h") {
      print(io.stdout, copy.HELP_HOOKS);
      return 0;
    }
    if (sub !== "on" && sub !== "off") {
      print(io.stderr, copy.HELP_HOOKS);
      return 2;
    }
  }
  const command = target === "hooks" ? (rest[0] === "on" ? "hooks on" : "hooks off") : Object.hasOwn(COMMANDS, target) ? COMMANDS[target] : undefined;
  if (!command) {
    print(io.stderr, copy.C63A(target));
    return 2;
  }
  if (word === "help") {
    print(io.stdout, helpFor[command]);
    return 0;
  }
  const parsed = parseOptions(
    command.startsWith("hooks ") ? rest.slice(1) : rest,
    OPTIONS[command],
    TAKES_WORDS.includes(command),
    command === "check" ? ["base"] : [],
  );
  if (parsed.help) {
    print(io.stdout, helpFor[command]);
    return 0;
  }
  if (parsed.bad !== undefined) {
    // The canonical name, so the hidden aliases login and logout never appear in output (A12.5).
    print(io.stderr, copy.C63B(parsed.bad, command));
    return 2;
  }
  const common = { env: io.env, stdout: io.stdout, stderr: io.stderr, cliVersion: CLI_VERSION };
  const cwd = io.cwd ?? process.cwd();
  if (command === "hooks off") {
    const { hooksOff } = await import("./hooks-install.mjs");
    return hooksOff({ ...common, assistant: parsed.values.assistant as string | undefined });
  }
  if (command === "hooks on" || command === "setup" || command === "upgrade" || command === "uninstall") {
    // A string stdin (a test's) is never a terminal.
    const stdin = typeof io.stdin === "string" ? Readable.from([io.stdin]) : io.stdin ?? process.stdin;
    // Settled detail 29: the entries name the real paths of this file and of node; nothing typed can set them.
    // GH-1005 item 3: when `setup` installed a copy, every entry names that copy rather than this process's path.
    const self = await import("./self.mjs");
    const paths = {
      cliPath: await self.preferredEntry(io.env, process.platform, realpathSync(fileURLToPath(import.meta.url))),
      nodePath: realpathSync(process.execPath),
    };
    if (command === "setup") {
      const { setup } = await import("./setup.mjs");
      return setup({
        ...common, ...paths, stdin, cwd,
        assistant: parsed.values.assistant as string[] | undefined,
        scope: parsed.values.scope as string | undefined,
        deployment: parsed.values.deployment as string | undefined,
        noHooks: parsed.values["no-hooks"] === true,
        yes: parsed.values.yes === true,
        json: parsed.values.json === true,
      });
    }
    if (command === "upgrade" || command === "uninstall") {
      const { upgrade, uninstall } = await import("./installation.mjs");
      const options = { ...common, ...paths, stdin, cwd, json: parsed.values.json === true, yes: parsed.values.yes === true };
      return command === "upgrade" ? upgrade({ ...options, deployment: parsed.values.deployment as string | undefined, cli: parsed.values.cli === true }) : uninstall(options);
    }
    const { hooksOn } = await import("./hooks-install.mjs");
    return hooksOn({ ...common, ...paths, stdin, cwd, assistant: parsed.values.assistant as string | undefined });
  }
  if (command === "sign-in") {
    const { signIn } = await import("./sign-in.mjs");
    return signIn({ ...common, deployment: parsed.values.deployment as string | undefined, workspaceHint: await signInHint(cwd, parsed.values.deployment as string | undefined) });
  }
  if (command === "sign-out") {
    const { signOut } = await import("./sign-out.mjs");
    return signOut({ ...common, workspace: parsed.values.workspace as string | undefined });
  }
  if (command === "sync") {
    const { sync } = await import("./sync.mjs");
    return sync({ ...common, full: parsed.values.full === true, nodeVersion, cwd });
  }
  if (command === "search") {
    const { search } = await import("./search.mjs");
    return search({ ...common, words: parsed.words, all: parsed.values.all === true, json: parsed.values.json === true, tags: parsed.values.tag as string[] | undefined, cwd });
  }
  if (command === "show") {
    const { show } = await import("./search.mjs");
    return show({ ...common, words: parsed.words, json: parsed.values.json === true, cwd });
  }
  if (command === "check") {
    const { check } = await import("./check.mjs");
    return check({
      ...common,
      staged: parsed.values.staged === true,
      base: parsed.values.base as string | undefined,
      json: parsed.values.json === true,
      cwd,
    });
  }
  if (command === "prompt-search") {
    const { configDir } = await import("./paths.mjs");
    const { promptSearchStatusLine, readCliSettings, writePromptSearch } = await import("./settings.mjs");
    const config = configDir(io.env);
    const outOn = colourOn(io.stdout, io.env);
    if (parsed.words.length === 0) {
      const current = await readCliSettings(config);
      io.stdout.write(`${labelLine(promptSearchStatusLine(current, config), false, outOn)}\n`);
      return 0;
    }
    if (parsed.words.length === 1 && (parsed.words[0] === "on" || parsed.words[0] === "off")) {
      const value = parsed.words[0];
      await writePromptSearch(config, value);
      io.stdout.write(`${line("outcome", value === "on" ? copy.C_PROMPT_SEARCH_SET_ON : copy.C_PROMPT_SEARCH_SET_OFF, outOn)}\n`);
      return 0;
    }
    print(io.stderr, copy.HELP_PROMPT_SEARCH);
    return 2;
  }
  const { status } = await import("./status.mjs");
  // GH-1108: the same Node and CLI paths the hooks commands use, so status can say whether the hooks are current.
  const self = await import("./self.mjs");
  const hooks = {
    hookCliPath: await self.preferredEntry(io.env, process.platform, realpathSync(fileURLToPath(import.meta.url))),
    hookNodePath: realpathSync(process.execPath),
  };
  return status({ ...common, ...hooks, json: parsed.values.json === true, verify: parsed.values.verify === true, nodeVersion, cwd });
}

function isEntry(): boolean {
  try {
    const main = process.argv[1];
    if (!main) return false;
    if (realpathSync(main) === fileURLToPath(import.meta.url)) return true;
    // GH-1005 D1: `node <config>/bin/precedent.mjs` imports this file, so the shim runs it as the entry.
    return basename(main) === "precedent.mjs" && readFileSync(main, "utf8").startsWith(SHIM_MARKER);
  } catch {
    return false;
  }
}

/**
 * GH-1049: the working folder's `.precedent.json` workspace, so `precedent sign-in` starts the approval page's
 * Workspace select on it. The hint is sent only when the file is valid and its deployment is the one being signed in
 * to; a missing or invalid file, or a different deployment, sends none.
 */
export async function signInHint(cwd: string, deployment: string | undefined): Promise<string | undefined> {
  const { DEFAULT_DEPLOYMENT, parseDeployment } = await import("./sign-in.mjs");
  const target = parseDeployment(deployment ?? DEFAULT_DEPLOYMENT);
  if (target === null) return undefined;
  const { findProjectFile, originOf } = await import("./repository.mjs");
  const found = await findProjectFile(cwd);
  if (found.kind !== "file") return undefined;
  const { parseProjectFile } = await import("./project-file.mjs");
  const check = parseProjectFile(found.text);
  if (!check.ok) return undefined;
  const file = parseDeployment(originOf(check.file.deployment) ?? check.file.deployment);
  return file !== null && file === target ? check.file.workspaceId : undefined;
}

/** `main`, with an error that escapes every command printed as C-62 and logged by its code only (A13). */
export async function runCli(argv: string[], io: MainIo): Promise<number> {
  try {
    return await main(argv, io);
  } catch (err) {
    const { commandLog, errorCode } = await import("./log.mjs");
    const { cacheDir } = await import("./paths.mjs");
    await commandLog(cacheDir(io.env), "precedent", CLI_VERSION, () => new Date(), io.env).error(io.stderr, errorCode(err));
    return 1;
  }
}

/**
 * GH-990: the outer entry timer delay for `hooks run`. Returns PROMPT_HOOK_DEADLINE_MS (1,500 ms) when the first
 * moment word is `prompt`, otherwise HOOK_DEADLINE_MS (1,000 ms). For a malformed argument list, `readHookArgs` ends
 * the run with `usage` within milliseconds.
 */
export function entryDeadlineMs(args: string[]): number {
  const moment = args.find((a) => a === "session" || a === "prompt" || a === "file");
  return moment === "prompt" ? PROMPT_HOOK_DEADLINE_MS : HOOK_DEADLINE_MS;
}

/**
 * The entry for `hooks run` (A10.1, settled details 24, 37 and 38; GH-990 raises the prompt moment to
 * PROMPT_HOOK_DEADLINE_MS). The timer is set here, never in `main` or `hooksRun`, so a test that calls them in-process
 * cannot be ended by it. At the deadline it writes a `deadline` line with a synchronous append and exits 0. It is
 * cleared as soon as the output has been handed to stdout, and when hooksRun returns; the process then ends by
 * returning, so the JSON is never cut short. Nothing reaches stderr, and even a failed import ends with exit 0 and an
 * `error` line.
 */
async function hookEntry(args: string[]): Promise<void> {
  const started = performance.now();
  let writeDeadline: (() => void) | null = null;
  const timer = setTimeout(() => {
    writeDeadline?.();
    process.exit(0);
  }, entryDeadlineMs(args));
  timer.unref();
  process.exitCode = 0;
  let log: typeof import("./log.mjs") | null = null;
  let cache = "";
  let fields: { cmd: string; moment?: string; assistant: string } = { cmd: "hooks run", assistant: "unknown" };
  try {
    log = await import("./log.mjs");
    cache = (await import("./paths.mjs")).cacheDir(process.env);
    const { hooksRun, readHookArgs } = await import("./hooks-run.mjs");
    // The same reading of the arguments as hooksRun's, so the timer's line names the same moment and assistant.
    const read = readHookArgs(args);
    fields = { cmd: "hooks run", ...(read.moment ? { moment: read.moment } : {}), assistant: read.assistant ?? "unknown" };
    const loaded = log;
    writeDeadline = () => loaded.appendLogSync(cache, { t: new Date().toISOString(), ...fields, ms: Math.round(performance.now() - started), outcome: "deadline", cliVersion: CLI_VERSION });
    await hooksRun({ args, stdin: process.stdin, env: process.env, stdout: process.stdout, cliVersion: CLI_VERSION, onWritten: () => clearTimeout(timer) });
  } catch {
    if (log && cache) log.appendLogSync(cache, { t: new Date().toISOString(), ...fields, ms: Math.round(performance.now() - started), outcome: "error", code: "internal", cliVersion: CLI_VERSION });
  } finally {
    clearTimeout(timer);
    process.exitCode = 0;
  }
}

if (isEntry()) {
  const argv = process.argv.slice(2);
  if (argv[0] === "hooks" && argv[1] === "run") void hookEntry(argv.slice(2));
  else {
    void runCli(argv, { env: process.env, stdout: process.stdout, stderr: process.stderr }).then((code) => {
      process.exitCode = code;
    });
  }
}
