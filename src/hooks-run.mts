// `precedent hooks run <session|prompt|file> --assistant <claude-code|codex|opencode>` (A10, GH-854 settled details 18
// to 25, 28, 32, 37 and 38; GH-990). It reads the hook's JSON from stdin, which is untrusted: it is parsed, never
// passed to a shell, and its paths are only matched against globs and split into `[a-z0-9]+` terms for a bound
// full-text query on the local copy (GH-889). The session and file moments read only the local copy; at the prompt
// moment it also sends the prompt to POST /api/cli/search for semantic matches and falls back to the local keyword
// search when the server does not answer in time (GH-990), and session/prompt moments may start a detached sync. It
// always exits 0, writes nothing to stderr, and writes to stdout only A10.8's JSON, once, or nothing.
import type { spawn as nodeSpawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { C111, C112, C51, C55, C55_HIDDEN, C56_ITEM, C59, C60, C61, TYPE_NAME } from "./copy.mjs";
import { CredentialsError, readCredentials } from "./credentials.mjs";
import { dateInWords } from "./dates.mjs";
import {
  HOOK_REF, detailOf, fileText, promptPart, rulesOnlyBlock, sessionBlock, sessionDetailOf, sessionHeader, type FileArea, type Line, type SessionBlock,
} from "./hook-output.mjs";
import * as LIMITS from "./limits.mjs";
import { compareRefs, decisionInAreas, decisionsByRefs, departsFromRefs, fts5Available, inForce, rulesIn, sessionRulesIn, type CopyDecision, type LocalCopy } from "./local-copy.mjs";
import { lockHeld } from "./lock.mjs";
import { appendLog, profileTag, type LogLine } from "./log.mjs";
import { cacheDir, configDir, syncLockPath, type Env } from "./paths.mjs";
import { promptSearch, slicePromptQuery, type PromptAnswer, type PromptSearchHandle } from "./prompt-search.mjs";
import { relativeToRoot, resolveRepository, type Repository, type RepositoryState } from "./repository.mjs";
import type { Limits } from "./limits.mjs";
import { promptRefs, rankRules, searchCopyDetailed, todayOf } from "./search.mjs";
import { SessionStore, sessionKey, wasShown, type Notice, type SessionChanges, type SessionView } from "./session.mjs";
import { readCliSettings } from "./settings.mjs";
import { readState, startBackgroundSync } from "./sync.mjs";
import type { Output } from "./terminal.mjs";
import { pathSearchText, queryTerms, refPattern } from "./text.mjs";
import { allLocalWarnings, rankLocalWarnings } from "./warnings.mjs";

export type Moment = "session" | "prompt" | "file";
export type Assistant = "claude-code" | "codex" | "opencode" | "antigravity";

/**
 * A10.3: the events each moment answers, per assistant. `hookEventName` is always one of these, never stdin's text.
 * GH-1003: OpenCode's plugin has only the prompt moment. GH-1087: Antigravity has SessionStart and PreInvocation
 * (camelCase protojson); its PreToolUse schema has no context-injection field, so file is rejected.
 */
const EVENTS: Record<Assistant, Record<Moment, readonly string[]>> = {
  "claude-code": { session: ["SessionStart"], prompt: ["UserPromptSubmit"], file: ["PreToolUse"] },
  codex: { session: ["SessionStart", "PostCompact"], prompt: ["UserPromptSubmit"], file: ["PreToolUse"] },
  opencode: { session: [], prompt: ["UserPromptSubmit"], file: [] },
  antigravity: { session: ["SessionStart"], prompt: ["PreInvocation"], file: [] },
};
const CLAUDE_FILE_TOOLS = ["Read", "Edit", "Write"];
/** The apply_patch file headers (codex-rs/apply-patch/src/parser.rs at rust-v0.165.0); Codex trims each line first. */
const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/;

export type HooksRunOptions = {
  /** The words after `hooks run`. */
  args: string[];
  /** The hook's stdin: a stream, or its text in tests. */
  stdin: NodeJS.ReadableStream | string;
  env: Env;
  stdout: Output;
  cliVersion: string;
  now?: () => Date;
  /** Milliseconds, for the deadline and the log's `ms`; tests advance it (settled detail 24). */
  clock?: () => number;
  platform?: NodeJS.Platform;
  spawn?: typeof nodeSpawn;
  /** GH-990: injectable fetch for the prompt hook's server search step. */
  fetch?: typeof fetch;
  /** GH-990: injectable timers for the prompt search race. */
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  /** Called as soon as the output has been handed to stdout, so the entry clears its timer (settled detail 37). */
  onWritten?: () => void;
  limits?: Limits;
};

type Outcome = "printed" | "empty" | "no_repository" | "not_signed_in" | "refused" | "no_copy" | "deadline" | "error";

/** Thrown to end a run with an `error` line whose code is a short machine word. */
class Stop extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Reads all of stdin, or null past HOOK_STDIN_MAX_BYTES (A10.1). */
async function readStdin(stdin: NodeJS.ReadableStream | string, max: number): Promise<string | null> {
  if (typeof stdin === "string") return Buffer.byteLength(stdin) > max ? null : stdin;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const b = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += b.length;
    if (size > max) return null;
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The words after `hooks run`, read once for both hooksRun and the entry's timer line (review S4). It never throws:
 * `usage` is set for anything it does not understand, and `assistant` is null for an assistant it does not know.
 */
export function readHookArgs(args: string[]): { moment: Moment | null; assistant: Assistant | null; usage: boolean } {
  let moment: Moment | null = null;
  let assistant: string | null = null;
  let usage = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--assistant" && i + 1 < args.length) assistant = args[++i];
    else if (a.startsWith("--assistant=")) assistant = a.slice("--assistant=".length);
    else if ((a === "session" || a === "prompt" || a === "file") && moment === null) moment = a;
    else usage = true;
  }
  if (moment === null) usage = true;
  return { moment, assistant: assistant === "claude-code" || assistant === "codex" || assistant === "opencode" || assistant === "antigravity" ? assistant : null, usage };
}

/** Thrown when the deadline passes during the work, not only before the write (review X2). */
class Late extends Error {}

/** The outcome a state logs when nothing else decides it (settled detail 37). */
const STATE_OUTCOME: Record<RepositoryState, Outcome> = {
  none: "no_repository", invalid: "no_repository", no_profile: "not_signed_in", refused: "refused", no_copy: "no_copy",
  pending: "empty", not_found: "empty", bound_elsewhere: "empty", ok: "empty",
};

/** The states in which the session and prompt moments start a sync (settled detail 38). */
const SYNC_STATES: readonly RepositoryState[] = ["no_copy", "pending", "not_found", "bound_elsewhere", "ok"];

/** GH-1094: short conversational confirmations that carry no decision topic and need not hit POST /api/cli/search. */
const TRIVIAL_ACK_PHRASES = new Set([
  "looks good",
  "sounds good",
  "all good",
  "lgtm",
  "thank you",
  "go ahead",
  "makes sense",
  "nice work",
  "good job",
  "carry on",
  "keep going",
  "ship it",
  "merge it",
  "do it",
]);

function isTrivialPrompt(trimmed: string, refPrefix: string | null, limits: Limits): boolean {
  if (!trimmed) return true;
  const topic = (refPrefix ? trimmed.replace(refPattern(refPrefix), " ") : trimmed).trim();
  if (!topic) return true;
  if (topic.length >= limits.PROMPT_SEARCH_SHORT_MAX_CHARS || !/^[\x00-\x7f]*$/.test(topic)) return false;
  const normalized = topic.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (TRIVIAL_ACK_PHRASES.has(normalized)) return true;
  return queryTerms(topic, limits.PROMPT_SEARCH_MIN_TERMS).length < limits.PROMPT_SEARCH_MIN_TERMS;
}

type Result = { text: string; changes: SessionChanges; items: number; usage?: string; rules?: number; rulesWaiting?: number };

export async function hooksRun(o: HooksRunOptions): Promise<0> {
  const clock = o.clock ?? (() => performance.now());
  const started = clock();
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const limits = o.limits ?? LIMITS;
  const cache = cacheDir(o.env, platform);
  const line: Partial<LogLine> = {};
  const finish = async (outcome: Outcome, extra: Partial<LogLine> = {}) => {
    await appendLog(cache, { t: now().toISOString(), cmd: "hooks run", ...line, ms: Math.round(clock() - started), outcome, cliVersion: o.cliVersion, ...extra });
    return 0 as const;
  };
  let repo: Repository | null = null;
  let store: SessionStore | null = null;
  let pendingSearch: { handle: PromptSearchHandle; stepElapsed: number } | null = null;
  let antigravityAccepted = false;
  try {
    const args = readHookArgs(o.args);
    if (args.moment) line.moment = args.moment;
    // GH-911: every prompt line counts the corrected words, and GH-916 the printed matches found only through search
    // hints; promptMoment sets both counts once its search has run.
    if (args.moment === "prompt") {
      line.corrected = 0;
      line.hintOnly = 0;
    }
    line.assistant = args.assistant ?? "unknown";
    if (args.usage) throw new Stop("usage");
    const moment = args.moment!;
    const assistant = args.assistant;
    if (!assistant) throw new Stop("assistant");

    const raw = await readStdin(o.stdin, limits.HOOK_STDIN_MAX_BYTES);
    let input: Record<string, unknown>;
    try {
      const parsed: unknown = raw === null ? null : JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
      input = parsed as Record<string, unknown>;
    } catch {
      throw new Stop("stdin");
    }
    const eventName = assistant === "antigravity" ? input.hookEventName : input.hook_event_name;
    const event = EVENTS[assistant][moment].find((e) => e === eventName);
    if (!event) throw new Stop("event");
    if (assistant === "antigravity") antigravityAccepted = true;
    // GH-1087: Antigravity expects valid protojson `{}` on stdout when nothing is injected, so it logs no parse error.
    const emptyReply = async (outcome: Outcome, extra: Partial<LogLine> = {}) => {
      if (assistant === "antigravity") {
        o.stdout.write("{}\n");
        o.onWritten?.();
      }
      return finish(outcome, extra);
    };
    // GH-1087: PreInvocation fires before every model call in a turn; only invocationNum === 0 is the user prompt turn.
    if (assistant === "antigravity" && event === "PreInvocation" && input.invocationNum !== 0) {
      return emptyReply("empty");
    }
    const postCompact = event === "PostCompact";
    // Settled detail 37: a cwd that is missing, not a string or not absolute means no repository.
    // GH-1087: Antigravity falls back to workspacePaths[0] when cwd is absent or empty.
    const cwd = typeof input.cwd === "string" && isAbsolute(input.cwd)
      ? input.cwd
      : assistant === "antigravity" && Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" && isAbsolute(input.workspacePaths[0])
        ? input.workspacePaths[0]
        : null;

    // A PreToolUse for another tool prints nothing and is not an error (settled detail 37).
    let paths: string[] = [];
    if (moment === "file") {
      const tool = input.tool_input as Record<string, unknown> | undefined;
      if (assistant === "claude-code") {
        if (typeof input.tool_name !== "string" || !CLAUDE_FILE_TOOLS.includes(input.tool_name)) return finish("empty");
        paths = typeof tool?.file_path === "string" ? [tool.file_path] : [];
      } else {
        if (input.tool_name !== "apply_patch") return finish("empty");
        paths = typeof tool?.command === "string" ? patchPaths(tool.command, limits.PATCH_MAX_PATHS) : [];
      }
    }

    const config = configDir(o.env, platform);
    let profiles;
    try {
      const read = await readCredentials(config, platform);
      if (read.state === "insecure") return emptyReply("not_signed_in");
      profiles = read.state === "ok" ? read.credentials.profiles : [];
    } catch (err) {
      if (err instanceof CredentialsError) throw new Stop("credentials");
      throw err;
    }
    repo = await resolveRepository(cwd, profiles, cache);
    const outcome = STATE_OUTCOME[repo.state];
    if (!repo.profile || !repo.profileDir) return emptyReply(outcome);
    line.profile = profileTag(repo.profile.key);
    const nowMs = now().getTime();
    const rawPrompt = assistant === "antigravity" ? input.lastUserInput : input.prompt;
    const promptText = moment === "prompt" && typeof rawPrompt === "string" ? rawPrompt : "";
    // GH-990 Approach steps 1–3; GH-991 checks the per-machine switch right after step 1; GH-1094 skips ref-only
    // prompts and trivial short ASCII confirmations while keeping local ref and keyword lookup intact.
    if (moment === "prompt") {
      const query = slicePromptQuery(promptText, limits.PROMPT_QUERY_MAX_CHARS);
      const trimmed = query.trim();
      const trivial = isTrivialPrompt(trimmed, repo.copy?.refPrefix ?? null, limits);
      if (repo.state !== "ok" || repo.areaIds.length < 1 || repo.areaIds.length > 64 || trivial) {
        line.server = "skipped_none";
      } else if ((await readCliSettings(config).catch(() => ({ promptSearch: "off" as const, source: "unreadable" as const }))).promptSearch === "off") {
        line.server = "skipped_off";
      } else if (!(Date.parse(repo.profile.accessExpiresAt) - nowMs > limits.PROMPT_SEARCH_TOKEN_MARGIN_MS)) {
        line.server = "skipped_token";
      } else {
        const stepStarted = clock();
        const stepElapsed = stepStarted - started;
        const budgetMs = Math.floor(limits.PROMPT_SEARCH_DEADLINE_MS - stepElapsed - 100);
        if (budgetMs < limits.PROMPT_SEARCH_MIN_BUDGET_MS) {
          line.server = "skipped_late";
        } else {
          const timeoutMs = Math.ceil(limits.PROMPT_SEARCH_DEADLINE_MS - stepElapsed + 100);
          pendingSearch = {
            stepElapsed,
            handle: promptSearch({
              deployment: repo.profile.deployment,
              accessToken: repo.profile.accessToken,
              cliVersion: o.cliVersion,
              query,
              areaIds: repo.areaIds,
              budgetMs,
              timeoutMs,
              now: clock,
              startedAt: stepStarted,
              fetch: o.fetch,
            }),
          };
        }
      }
    }
    if (!(await fts5Available())) throw new Stop("no_fts5");

    // Settled detail 39: for a refused profile startBackgroundSync starts nothing and deletes what is left of its copy,
    // which is the whole profile folder, sessions.db included. It is called only while something other than the
    // session store is left there, and before the store is opened, so the C-59 notice the store keeps survives and
    // later hooks in the session stay silent (criterion 13).
    if (repo.state === "refused" && moment !== "file" && !postCompact && (await copyLeftovers(repo.profileDir))) {
      await startBackgroundSync(repo.profile, { env: o.env, now, spawn: o.spawn, platform });
    }
    store = await SessionStore.open(repo.profileDir, platform).catch(() => null);
    const rawSessionId = assistant === "antigravity" ? input.conversationId : input.session_id;
    const key = sessionKey(assistant, typeof rawSessionId === "string" && rawSessionId ? rawSessionId : null, cwd ?? "", nowMs);
    // The one store write allowed before stdout, and before the sync it may start (settled detail 38).
    if (repo.repositoryId) {
      try {
        store?.recordRepository(repo.repositoryId, nowMs);
      } catch {
        // SQLITE_BUSY: the next hook records it.
      }
    }
    const source = typeof input.source === "string" ? input.source : null;
    const reset = postCompact || (moment === "session" && (source === "clear" || source === "compact"));
    const view = viewOf(store, key, reset);

    // Codex PostCompact only resets: it prints nothing and starts nothing, in every state (settled detail 38).
    if (postCompact) {
      record(store, key, { reset: true }, nowMs);
      return finish(outcome);
    }
    let syncStarted = false;
    // GH-911 settled detail 9: a copy this CLI cannot read, such as one written before a COPY_VERSION raise, is synced
    // without waiting out SYNC_INTERVAL_MS.
    if (moment !== "file" && SYNC_STATES.includes(repo.state)) syncStarted = await startBackgroundSync(repo.profile, { env: o.env, now, spawn: o.spawn, platform, copyMissing: repo.state === "no_copy" });

    let result: Result | null = null;
    if (repo.state === "refused" && moment !== "file" && !view.notices.has("refused")) {
      result = { text: C59, changes: { reset, notices: ["refused"] }, items: 0 };
    } else if (repo.state === "no_copy" && moment !== "file" && !view.notices.has("no_copy")) {
      // Settled detail 5: only while a sync is making the copy.
      const running = syncStarted || (await lockHeld(syncLockPath(cache, repo.profile.deployment, repo.profile.workspaceId), limits.SYNC_LOCK_STALE_MS));
      if (running) result = { text: C61, changes: { reset, notices: ["no_copy"] }, items: 0 };
    } else if (repo.state === "ok" && repo.areaIds.length > 0) {
      const late = () => clock() - started > limits.HOOK_DEADLINE_MS;
      const corrected = (count: number) => {
        line.corrected = count;
      };
      const hintOnly = (count: number) => {
        line.hintOnly = count;
      };
      const serverLog = (fields: Partial<LogLine>) => {
        Object.assign(line, fields);
      };
      const timers = o.timers ?? { setTimeout, clearTimeout };
      const ctx: Ctx = { repo, view, today: todayOf(now()), nowMs, limits, syncedOn: await syncedOn(repo, now()), late, started, clock, timers, serverLog, corrected, hintOnly };
      if (moment === "session") result = sessionMoment(ctx, assistant, source, reset);
      else if (moment === "prompt") result = await promptMoment(ctx, assistant, promptText, reset, pendingSearch);
      else result = await fileMoment(ctx, paths.map((p) => (isAbsolute(p) ? p : cwd ? resolve(cwd, p) : p)).filter((p) => isAbsolute(p)));
    }
    if (!result || !result.text) {
      if (result) record(store, key, result.changes, nowMs);
      return emptyReply(repo.state === "ok" ? "empty" : outcome);
    }
    // Settled detail 24; GH-990 gives the prompt moment PROMPT_HOOK_DEADLINE_MS.
    const writeDeadline = moment === "prompt" ? limits.PROMPT_HOOK_DEADLINE_MS : limits.HOOK_DEADLINE_MS;
    if (clock() - started > writeDeadline) return emptyReply("deadline");
    if (assistant === "antigravity") {
      // GH-1087: Antigravity expects strict protojson injectSteps with nested systemMessage and optional metadata.user_markdown.
      const inner: Record<string, unknown> = { systemMessage: result.text };
      if (result.usage) inner.metadata = { user_markdown: result.usage };
      o.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: inner }] })}\n`);
    } else {
      // GH-1071: a run that wrote a usage line carries it on its own too, for the assistant to show the person. The field
      // is left out otherwise, so the JSON is otherwise exactly what it was.
      const addition = { hookEventName: event, additionalContext: result.text };
      o.stdout.write(`${JSON.stringify(result.usage ? { systemMessage: result.usage, hookSpecificOutput: addition } : { hookSpecificOutput: addition })}\n`);
    }
    o.onWritten?.();
    record(store, key, result.changes, nowMs);
    return finish(repo.state === "ok" ? "printed" : outcome, {
      chars: result.text.length, items: result.items,
      ...(result.rules === undefined ? {} : { rules: result.rules, rulesWaiting: result.rulesWaiting }),
    });
  } catch (err) {
    if (err instanceof Late) {
      if (antigravityAccepted) {
        o.stdout.write("{}\n");
        o.onWritten?.();
      }
      return finish("deadline");
    }
    return finish("error", { code: err instanceof Stop ? err.code : "internal" });
  } finally {
    pendingSearch?.handle.abort();
    store?.close();
    repo?.copy?.close();
  }
}

/** The session store's own files; anything else in a refused profile's folder is what is left of its copy. */
const STORE_FILES = ["sessions.db", "sessions.db-wal", "sessions.db-shm", "sessions.db-journal"];

async function copyLeftovers(dir: string): Promise<boolean> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.some((n) => !STORE_FILES.includes(n));
}

/** The paths of a Codex apply_patch, at most `max`, in patch order (A10.2, settled detail 28). */
export function patchPaths(patch: string, max: number): string[] {
  const out: string[] = [];
  for (const raw of patch.split(/\r?\n/)) {
    const m = PATCH_HEADER.exec(raw.trim());
    if (m && m[1].trim() && !out.includes(m[1].trim())) out.push(m[1].trim());
    if (out.length >= max) break;
  }
  return out;
}

/** The session as stored, or a fresh one when the store could not be opened or `reset` is set. */
function viewOf(store: SessionStore | null, key: string, reset: boolean): SessionView {
  const fresh: SessionView = { key, exists: false, blockShown: false, notices: new Set(), shown: new Map(), areasSeen: new Set() };
  if (!store) return fresh;
  try {
    return store.view(key, reset);
  } catch {
    return fresh;
  }
}

/** Records after stdout; SQLITE_BUSY or a store that could not be opened records nothing (A6.3). */
function record(store: SessionStore | null, key: string, changes: SessionChanges, now: number) {
  try {
    store?.record(key, changes, now);
  } catch {
    // The worst case is one repeated line in a later hook.
  }
}

type Ctx = {
  repo: Repository; view: SessionView; today: string; nowMs: number; limits: Limits; syncedOn: string; late: () => boolean;
  started: number;
  clock: () => number;
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  serverLog: (fields: Partial<LogLine>) => void;
  /** Records on the log line how many words the prompt's search corrected (GH-911). */
  corrected: (count: number) => void;
  /** Records on the log line how many printed matches the prompt's search found only through search hints (GH-916). */
  hintOnly: (count: number) => void;
};

/** Settled detail 6: the last confirmed sync, or the copy's own date when state.json has none. */
async function syncedOn(repo: Repository, now: Date): Promise<string> {
  const state = await readState(repo.profileDir!);
  return state.lastSuccessAt ?? repo.copy!.syncedAt ?? now.toISOString();
}

const asLine = (d: CopyDecision): Line => ({ ref: d.ref, type: d.type, title: d.title });
const asDetailedLine = (d: CopyDecision, max: number): Line => ({ ref: d.ref, type: d.type, title: d.title, detail: detailOf(d, max) });
// GH-1118: a session-start Rule line carries the summary only, never the rationale.
const asSessionLine = (d: CopyDecision, max: number): Line => ({ ref: d.ref, type: d.type, title: d.title, detail: sessionDetailOf(d, max) });
const printable = (d: CopyDecision) => HOOK_REF.test(d.ref);

/** GH-1071: the character cap one assistant's context allows, under Claude Code's hook cap and Codex's token cap. */
export function contextMax(assistant: Assistant, limits: Limits): number {
  return assistant === "codex" ? limits.SESSION_MAX_CHARS_CODEX : limits.SESSION_MAX_CHARS;
}

/** What `block` builds: the text, what to record, and the counts C-111 and C-112 print (GH-1071). */
type Blocked = {
  block: SessionBlock;
  changes: SessionChanges;
  /** Every Rule for every file that is in force and printable, shown or not. */
  total: number;
  /** The Rules this run's part printed. */
  printed: number;
  /** The Rules of `total` the session holds after this run: shown before it, plus the ones it printed. */
  loaded: number;
};

/**
 * The full session block, or detail 20's Rules-only form once it was shown. Also the Rules part of a prompt: the
 * pending block, or, once the block was shown, the continuation of the Rules for every file not shown at their current
 * revision (GH-1071). `max` is the cap for the block alone, which the caller works out from its assistant and moment.
 */
function block(ctx: Ctx, max: number): Blocked {
  const { repo, view, today, limits } = ctx;
  const copy = repo.copy!;
  const header = sessionHeader(repo.areasForAllFiles.map((a) => a.name), repo.folders, ctx.syncedOn);
  // GH-1102: only Rules set to load "Every session" load at session start, with concise inline detail (GH-1118: the
  // summary only, never the rationale).
  const rules = sessionRulesIn(copy, repo.areasForAllFiles.map((a) => a.id), today).filter(printable);
  const unshown = rules.filter((d) => !wasShown(view, d.id, d.revisionNo));
  const byRef = new Map(unshown.map((d) => [d.ref, d]));
  const shownOf = (b: SessionBlock) => (b ? b.rules.map((l) => ({ id: byRef.get(l.ref)!.id, revisionNo: byRef.get(l.ref)!.revisionNo })) : []);
  const done = (b: SessionBlock, changes: SessionChanges): Blocked => {
    const printed = b?.rules.length ?? 0;
    const loaded = rules.length - unshown.length + printed;
    return { block: b, changes, total: rules.length, printed, loaded };
  };
  const detailed = unshown.map((d) => asSessionLine(d, limits.MATCH_DETAIL_MAX_CHARS));
  if (view.blockShown) {
    const b = rulesOnlyBlock({ header, closing: C51, max, unshown: detailed });
    return done(b, { shown: shownOf(b) });
  }
  const notices: { notice: Notice; text: string }[] = [];
  const staleMs = limits.STALE_AFTER_DAYS * 86_400_000;
  if (!view.notices.has("stale") && ctx.nowMs - Date.parse(ctx.syncedOn) > staleMs) notices.push({ notice: "stale", text: C60(dateInWords(ctx.syncedOn)) });
  const warnings = rankLocalWarnings(allLocalWarnings(copy, repo.areaIds, today, limits).filter((w) => HOOK_REF.test(w.ref)), limits);
  const b = sessionBlock({
    header, closing: C51, max,
    notices: notices.map((n) => n.text),
    warnings: warnings.warnings.length ? { list: warnings.warnings, omitted: warnings.omitted } : null,
    rules: { unshown: detailed, total: rules.length },
  });
  return done(b, { blockShown: Boolean(b), notices: b ? notices.slice(0, b.notices).map((n) => n.notice) : [], shown: shownOf(b) });
}

/**
 * GH-1071: the Figures `precedent status` prints for a new Claude Code session: the session block built from an empty
 * session view, its length, and the number of Rules for every file it holds and that exist. The caller must hold the
 * repository's copy open. It writes to no store and logs nothing.
 */
export async function sessionBlockFigures(repo: Repository, now: Date, limits: Limits = LIMITS): Promise<{ text: string; atStart: number; total: number } | null> {
  if (!repo.copy) return null;
  const view: SessionView = { key: "", exists: false, blockShown: false, notices: new Set(), shown: new Map(), areasSeen: new Set() };
  const ctx: Ctx = {
    repo, view, today: todayOf(now), nowMs: now.getTime(), limits, syncedOn: await syncedOn(repo, now), late: () => false,
    started: 0, clock: () => 0, timers: { setTimeout, clearTimeout }, serverLog: () => undefined, corrected: () => undefined, hintOnly: () => undefined,
  };
  const { block: b, total } = block(ctx, contextMax("claude-code", limits) - limits.USAGE_RESERVE_CHARS);
  return { text: b?.text ?? "", atStart: b?.rules.length ?? 0, total };
}

function sessionMoment(ctx: Ctx, assistant: Assistant, source: string | null, reset: boolean): Result {
  // A10.4: Claude Code resuming a session that has seen the block prints nothing.
  if (assistant === "claude-code" && source === "resume" && ctx.view.blockShown) return { text: "", changes: { expire: true }, items: 0 };
  const { block: b, changes, total, printed, loaded } = block(ctx, contextMax(assistant, ctx.limits) - ctx.limits.USAGE_RESERVE_CHARS);
  const text = b?.text ?? "";
  const waiting = total - loaded;
  const usage = printed > 0 ? C111(text.length, loaded, total, waiting) : null;
  return {
    text: usage ? `${text}\n\n${usage}` : text,
    changes: { ...changes, reset, expire: true },
    items: printed,
    ...(usage ? { usage, rules: printed, rulesWaiting: waiting } : {}),
  };
}

/**
 * What the prompt moment reads to list a decision (GH-981): the copy, today, the limits, `shown` (decision id to the
 * revision number shown in the session, the pending block's Rules included) and `inBlock` (the ids the pending block
 * prints). The index evaluation passes an empty `shown` and `inBlock`.
 */
export type PromptLookup = { copy: LocalCopy; today: string; limits: Limits; shown: ReadonlyMap<string, number>; inBlock: ReadonlySet<string> };

/**
 * A10.5 step 1, for the refs the prompt names in prompt order, each looked up in the whole copy: the in-force ones not
 * shown at their current revision, at most PROMPT_MAX_NAMED, and a C-55 line for each superseded one not shown.
 */
export function namedDecisions(lookup: PromptLookup, refs: string[]): { named: CopyDecision[]; superseded: { text: string; id: string }[] } {
  const { copy, limits, shown } = lookup;
  const isShown = (d: CopyDecision) => shown.get(d.id) === d.revisionNo;
  const rows = decisionsByRefs(copy, refs);
  const named: CopyDecision[] = [];
  const superseded: { text: string; id: string }[] = [];
  for (const ref of refs) {
    const d = rows.get(ref);
    if (!d || !printable(d)) continue;
    if (inForce(d, lookup.today)) {
      if (!isShown(d) && named.length < limits.PROMPT_MAX_NAMED) named.push(d);
    } else if (d.status === "superseded" && !shown.has(d.id)) {
      const successor = d.supersededByRef !== null && HOOK_REF.test(d.supersededByRef) ? d.supersededByRef : null;
      superseded.push({ text: successor ? C55(d.ref, successor) : C55_HIDDEN(d.ref), id: d.id });
    }
  }
  return { named, superseded };
}

/**
 * GH-894, for one Exception: the decisions it departs from that the prompt could print, in ref order: printable, in
 * force, not shown at their current revision and not in the pending block. The caller drops those already listed.
 */
export function departedDecisions(lookup: PromptLookup, exception: CopyDecision): CopyDecision[] {
  const { copy, shown, inBlock } = lookup;
  const isShown = (d: CopyDecision) => shown.get(d.id) === d.revisionNo;
  const departedRefs = departsFromRefs(copy, exception.id);
  const departedRows = decisionsByRefs(copy, departedRefs);
  return departedRefs.flatMap((ref) => {
    const r = departedRows.get(ref.toUpperCase());
    // isShown already covers a Rule in the pending block, which is in `shown` at its current revision; inBlock is
    // kept to mirror the search loop's checks.
    if (!r || !printable(r) || !inForce(r, lookup.today) || isShown(r) || inBlock.has(r.id)) return [];
    return [r];
  });
}

async function promptMoment(
  ctx: Ctx,
  assistant: Assistant,
  prompt: string,
  reset: boolean,
  pending: { handle: PromptSearchHandle; stepElapsed: number } | null,
): Promise<Result> {
  const { repo, limits } = ctx;
  const copy = repo.copy!;
  // Settled detail 19: the Rules part is printed whatever the prompt matches: the pending block before the session
  // block was shown, and the continuation of the Rules for every file not shown yet afterwards (GH-1071).
  const rules = block(ctx, contextMax(assistant, limits) - limits.PROMPT_MAX_CHARS - 2 - limits.USAGE_RESERVE_CHARS);
  // Review D1: what was shown before this run decides C-56. A Rule this run's Rules part prints is neither a new
  // match nor a C-56 item, so it is left out of the prompt's part entirely.
  const before = ctx.view.shown;
  const inBlock = new Set((rules.changes.shown ?? []).map((s) => s.id));
  const shown = new Map(before);
  for (const s of rules.changes.shown ?? []) shown.set(s.id, s.revisionNo);
  const isShown = (d: CopyDecision) => shown.get(d.id) === d.revisionNo;
  const lookup: PromptLookup = { copy, today: ctx.today, limits, shown, inBlock };

  // A10.5 step 1: refs the prompt names, looked up in the whole copy, in prompt order.
  const refs = copy.refPrefix ? promptRefs(prompt, copy.refPrefix, limits.PROMPT_REF_LIMIT) : [];
  const { named, superseded } = namedDecisions(lookup, refs);

  // Step 2: the keyword search over the repository's in-force decisions, without the named refs.
  // GH-911: a misspelt word is searched corrected, and only the count is logged; the hook prints nothing about it
  // (direction 5.4).
  const searched = searchCopyDetailed(copy, prompt, { areaIds: repo.areaIds }, { today: ctx.today, exclude: refs, limits });
  ctx.corrected(searched.corrections.length);

  // GH-990 step 4: wait on the server search after local work, bounded by PROMPT_SEARCH_DEADLINE_MS.
  let answer: PromptAnswer | null = null;
  if (pending) {
    const waitMs = limits.PROMPT_SEARCH_DEADLINE_MS - (ctx.clock() - ctx.started);
    let winner: PromptAnswer | "late" = "late";
    if (waitMs > 0) {
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const latePromise = new Promise<"late">((resolve) => {
        timerId = ctx.timers.setTimeout(() => resolve("late"), waitMs);
        if (timerId && typeof (timerId as { unref?: unknown }).unref === "function") (timerId as { unref: () => void }).unref();
      });
      winner = await Promise.race([pending.handle.answer, latePromise]);
      if (timerId !== undefined) ctx.timers.clearTimeout(timerId);
    }
    if (winner === "late") {
      ctx.serverLog({ server: "late", serverMs: Math.round(limits.PROMPT_SEARCH_DEADLINE_MS - pending.stepElapsed) });
    } else {
      answer = winner;
    }
  }

  // GH-990 step 5 & GH-1094: on server ok (format 2), fuse usable semantic candidates with local own-text keyword
  // matches by cosine + rank-decayed boost, keeping scores >= floor and within PROMPT_SEARCH_DROP of the top unshown
  // score (never blindly backfilling low-cosine keyword noise).
  let candidates: CopyDecision[];
  const semanticIds = new Set<string>();
  let semanticMissing = 0;
  let serverRows = 0;
  let topSimilarity: number | undefined;
  if (answer?.server === "ok") {
    const rawMatches = answer.matches;
    serverRows = rawMatches.length;
    if (rawMatches.length > 0) topSimilarity = Math.round(rawMatches[0].similarity * 1000) / 1000;
    const namedRefSet = new Set(refs.map((r) => r.toUpperCase()));
    const byUpperRef = decisionsByRefs(copy, rawMatches.map((m) => m.ref.toUpperCase()));
    const semanticKept: { decision: CopyDecision; similarity: number }[] = [];
    for (const m of rawMatches) {
      const d = byUpperRef.get(m.ref.toUpperCase());
      if (!d) {
        semanticMissing += 1;
        continue;
      }
      if (semanticIds.has(d.id)) continue;
      if (!printable(d) || !inForce(d, ctx.today)) continue;
      if (!decisionInAreas(copy, d.id, repo.areaIds)) continue;
      if (namedRefSet.has(d.ref.toUpperCase())) continue;
      semanticKept.push({ decision: d, similarity: m.similarity });
      semanticIds.add(d.id);
    }
    const ownRank = new Map<string, number>();
    let oi = 0;
    for (const d of searched.decisions) {
      if (!searched.hintOnly.has(d.id)) ownRank.set(d.id, oi++);
    }
    const r6 = (n: number) => Math.round(n * 1e6);
    const scored = semanticKept
      .filter(({ decision }) => !inBlock.has(decision.id))
      .map(({ decision, similarity }) => {
        const rank = ownRank.get(decision.id);
        const boost = rank !== undefined ? limits.PROMPT_SEARCH_KEYWORD_BOOST / (1 + rank * limits.PROMPT_SEARCH_KEYWORD_DECAY) : 0;
        return { decision, score: similarity + boost };
      });
    scored.sort((a, b) => r6(b.score) - r6(a.score) || compareRefs(a.decision.ref, b.decision.ref));
    // Anchor the relative drop to the highest-scoring unshown candidate so an already-shown Rule (e.g. from the
    // session block) cannot prune an unshown match; already-shown matches above the floor stay eligible for C-56.
    const topUnshown = scored.find((x) => !isShown(x.decision))?.score;
    const floor6 = r6(answer.floor);
    const drop6 = topUnshown !== undefined ? r6(topUnshown) - r6(limits.PROMPT_SEARCH_DROP) : floor6;
    candidates = scored
      .filter((x) => r6(x.score) >= floor6 && (isShown(x.decision) || r6(x.score) >= drop6))
      .map((x) => x.decision);
  } else {
    if (answer) {
      ctx.serverLog({
        server: answer.server,
        serverMs: answer.ms,
        ...(answer.server === "unavailable" ? { serverUnavailable: answer.unavailable } : {}),
      });
    }
    candidates = searched.decisions;
  }

  const matches: CopyDecision[] = [];
  const earlier: CopyDecision[] = [];
  let waiting: CopyDecision[] = [];
  for (const d of candidates) {
    if (matches.length >= limits.PROMPT_MAX_MATCHES) break;
    if (!printable(d) || inBlock.has(d.id)) continue;
    if (!isShown(d)) {
      matches.push(d);
      // A shown decision ranked before this new match goes on the C-56 line.
      earlier.push(...waiting);
      waiting = [];
    } else waiting.push(d);
  }

  // GH-894: straight after each Exception in the two lists, the decisions it departs from that the prompt could print,
  // in ref order. Only the decisions listed above are followed, one level. Both loops have finished, so an added
  // decision uses up no named or match place; promptPart's cap still counts it, and drops it before its Exception.
  const listed = new Set([...named, ...matches].map((d) => d.id));
  const withDeparted = (list: CopyDecision[]) => list.flatMap((d) => {
    if (d.type !== "exception") return [d];
    const added = departedDecisions(lookup, d).filter((r) => {
      if (listed.has(r.id)) return false;
      listed.add(r.id);
      return true;
    });
    return [d, ...added];
  });
  const namedWithDeparted = withDeparted(named);
  const matchesWithDeparted = withDeparted(matches);

  const part = promptPart({
    named: namedWithDeparted.map((d) => asDetailedLine(d, limits.MATCH_DETAIL_MAX_CHARS)),
    superseded,
    matches: matchesWithDeparted.map((d) => asDetailedLine(d, limits.MATCH_DETAIL_MAX_CHARS)),
    shownEarlier: earlier.slice(0, limits.PROMPT_MAX_SHOWN_REFS).map((d) => C56_ITEM(d.ref, TYPE_NAME(d.type))),
    max: limits.PROMPT_MAX_CHARS,
  });
  const byRef = new Map([...namedWithDeparted, ...matchesWithDeparted].map((d) => [d.ref, d]));
  // GH-916 settled detail 12: the matches promptPart kept that the search loop took and found only through hints. A
  // decision added after its Exception (GH-894) is not one, even when the search also found it through hints.
  const taken = new Set(matches.map((d) => d.id));
  if (answer?.server === "ok") {
    ctx.hintOnly(0);
    const semanticShown = part.matches.filter((l) => {
      const id = byRef.get(l.ref)!.id;
      return taken.has(id) && semanticIds.has(id);
    }).length;
    ctx.serverLog({
      server: "ok",
      serverMs: answer.ms,
      serverRows,
      semanticShown,
      semanticMissing,
      ...(topSimilarity === undefined ? {} : { topSimilarity }),
    });
  } else {
    ctx.hintOnly(part.matches.filter((l) => {
      const id = byRef.get(l.ref)!.id;
      return taken.has(id) && searched.hintOnly.has(id);
    }).length);
  }
  const own = [...part.named, ...part.matches].map((l) => ({ id: byRef.get(l.ref)!.id, revisionNo: byRef.get(l.ref)!.revisionNo }));
  const rulesText = rules.block?.text ?? "";
  const rulesWaiting = rules.total - rules.loaded;
  // GH-1071: the Rules part, then its usage line, then the prompt's own part, each piece left out when empty.
  const usage = rules.printed > 0 ? C112(rulesText.length, rules.printed, rules.loaded, rules.total, rulesWaiting) : null;
  const text = [rulesText, usage, part.text].filter(Boolean).join("\n\n");
  const changes: SessionChanges = {
    ...rules.changes,
    reset,
    shown: [...(rules.changes.shown ?? []), ...own, ...part.superseded.map((s) => ({ id: s.id, revisionNo: 0 }))],
  };
  return {
    text, changes,
    items: rules.printed + part.named.length + part.matches.length,
    ...(usage ? { usage, rules: rules.printed, rulesWaiting } : {}),
  };
}

async function fileMoment(ctx: Ctx, paths: string[]): Promise<Result> {
  const { repo, view, today, limits } = ctx;
  const copy = repo.copy!;
  const forAllFiles = new Set(repo.areasForAllFiles.map((a) => a.id));
  // Each new Area once, with the glob of its first matching folder, ordered by that folder's position (A10.6 step 4).
  const found = new Map<string, { glob: string; areaName: string; index: number }>();
  // The paths that resolved inside the repository, relative to its root, in the order they arrived.
  const inside: { rel: string; folders: string[] }[] = [];
  for (const path of paths) {
    // Review X2: matching is bounded by the path's length, so a hostile path is skipped, and the deadline is checked
    // between folders, because the entry's timer cannot fire during synchronous work.
    if (path.length > limits.HOOK_PATH_MAX_CHARS) continue;
    const rel = await relativeToRoot(repo.root!, path);
    if (rel === null || rel.length > limits.HOOK_PATH_MAX_CHARS) continue;
    const folders = rel.split("/");
    inside.push({ rel, folders });
    repo.folders.forEach((f, index) => {
      if (ctx.late()) throw new Late();
      const seen = found.get(f.areaId);
      if (forAllFiles.has(f.areaId) || view.areasSeen.has(f.areaId) || (seen && seen.index <= index)) return;
      if (f.match(rel, folders)) found.set(f.areaId, { glob: f.glob, areaName: f.areaName, index });
    });
  }
  const areas = new Map([...found].sort((a, b) => a[1].index - b[1].index));
  // GH-889: each new Area's paths, without repeats. The loop above stops trying folders early, so it cannot collect them.
  const pathsOf = new Map<string, string[]>();
  if (areas.size > 0) {
    for (const { rel, folders } of inside) {
      for (const f of repo.folders) {
        if (ctx.late()) throw new Late();
        if (!areas.has(f.areaId) || pathsOf.get(f.areaId)?.includes(rel) || !f.match(rel, folders)) continue;
        pathsOf.set(f.areaId, [...(pathsOf.get(f.areaId) ?? []), rel]);
      }
    }
  }
  const taken = new Set<string>();
  const sections: (FileArea & { rows: CopyDecision[] })[] = [];
  for (const [id, a] of areas) {
    let rows = rulesIn(copy, [id], today).filter((d) => printable(d) && !wasShown(view, d.id, d.revisionNo) && !taken.has(d.id));
    if (rows.length) {
      // The Rules that hold a word of the Area's paths go first, best match first; the rest keep their ref order.
      if (ctx.late()) throw new Late();
      const terms = queryTerms((pathsOf.get(id) ?? []).join(" "), limits.QUERY_MAX_TERMS);
      const byId = new Map(rows.map((d) => [d.id, d]));
      const first = rankRules(copy, terms, id, { today, limits }).flatMap((r) => (byId.has(r) ? [byId.get(r)!] : []));
      const ranked = new Set(first.map((d) => d.id));
      rows = [...first, ...rows.filter((d) => !ranked.has(d.id))];
    }
    rows.forEach((d) => taken.add(d.id));
    if (rows.length) sections.push({ ...a, unshown: rows.map(asLine), rows });
  }

  // GH-1082: local path-token search across all followed Areas (including single-Area repositories without folder globs).
  // Rules whose only followed Areas are already in `view.areasSeen` stay out, preserving A10.6's per-Area cap.
  const unseenAreas = view.areasSeen.size > 0 ? repo.areaIds.filter((id) => !view.areasSeen.has(id)) : repo.areaIds;
  const pathSelected: CopyDecision[] = [];
  if (inside.length > 0 && !ctx.late()) {
    const query = pathSearchText(inside.map((x) => x.rel));
    if (query) {
      if (ctx.late()) throw new Late();
      const searched = searchCopyDetailed(copy, query, { areaIds: repo.areaIds }, { today, limits });
      for (const d of searched.decisions) {
        if (pathSelected.length >= limits.FILE_PATH_MAX_MATCHES) break;
        if (!printable(d) || wasShown(view, d.id, d.revisionNo) || taken.has(d.id)) continue;
        if (d.type === "rule" && view.areasSeen.size > 0 && !decisionInAreas(copy, d.id, unseenAreas)) continue;
        pathSelected.push(d);
        taken.add(d.id);
      }
    }
  }
  const fileShown = new Map(view.shown);
  for (const s of sections) for (const d of s.rows) fileShown.set(d.id, d.revisionNo);
  const listedPath = new Set(pathSelected.map((d) => d.id));
  const pathLookup: PromptLookup = { copy, today, limits, shown: fileShown, inBlock: new Set() };
  const pathMatches: CopyDecision[] = pathSelected.flatMap((d) => {
    if (d.type !== "exception") return [d];
    const added = departedDecisions(pathLookup, d).filter((r) => {
      if (listedPath.has(r.id) || taken.has(r.id)) return false;
      listedPath.add(r.id);
      taken.add(r.id);
      return true;
    });
    return [d, ...added];
  });

  if (sections.length === 0 && pathMatches.length === 0) {
    return { text: "", changes: areas.size ? { areasSeen: [...areas.keys()] } : {}, items: 0 };
  }
  const { text, shown } = fileText(sections, limits.FILE_MAX_CHARS, pathMatches.map((d) => asDetailedLine(d, limits.MATCH_DETAIL_MAX_CHARS)));
  const byRef = new Map([...sections.flatMap((s) => s.rows), ...pathMatches].map((d) => [d.ref, d]));
  return {
    text,
    // Every new Area is seen, even one with no Rules; items the cap left out stay out of `shown` (A10.6 step 5).
    changes: {
      ...(areas.size ? { areasSeen: [...areas.keys()] } : {}),
      shown: shown.map((l) => ({ id: byRef.get(l.ref)!.id, revisionNo: byRef.get(l.ref)!.revisionNo })),
    },
    items: shown.length,
  };
}

