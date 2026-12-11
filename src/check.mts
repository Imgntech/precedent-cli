// GH-1085: `precedent check [--staged] [--base <ref>] [--json]`.
// Checks changed git files locally against index.db: active warnings, folder-Area Rules, and path-token decision matches.
// Strictly local (PR-049): no network requests, no paths leave the machine.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  C13_NONE, C15, C23_NO_COPY, C23_REFUSED, C24_BOUND_ELSEWHERE, C24_NOT_FOUND, C27, C27_FTS5,
  C43, C48, C57, C69, C115, C116, C117, C118, C119, C120, C121, C122,
} from "./copy.mjs";
import { readCredentials, type Profile } from "./credentials.mjs";
import { HOOK_REF, decisionLine, detailOf, printableGlob, ruleLine, warningLine } from "./hook-output.mjs";
import * as LIMITS from "./limits.mjs";
import type { Limits } from "./limits.mjs";
import {
  decisionsByRefs, departsFromRefs, fts5Available, inForce, rulesIn, type CopyDecision, type LocalCopy,
} from "./local-copy.mjs";
import { commandLog, errorCode } from "./log.mjs";
import { cacheDir, configDir, credentialsPath, deploymentHost, type Env } from "./paths.mjs";
import { resolveRepository, type Repository } from "./repository.mjs";
import { noProfileMessage, rankRules, searchCopyDetailed, todayOf } from "./search.mjs";
import type { Output } from "./terminal.mjs";
import { pathSearchText, queryTerms } from "./text.mjs";
import { allLocalWarnings, rankLocalWarnings } from "./warnings.mjs";

const execFileAsync = promisify(execFile);

export type CheckMode = "working" | "staged" | "base";

/** Injectable git runner for tests; returns stdout as UTF-8. */
export type ExecGit = (args: string[], cwd: string, timeoutMs: number) => Promise<string>;

export type CheckOptions = {
  staged: boolean;
  base?: string;
  json: boolean;
  cwd: string;
  env: Env;
  stdout: Output;
  stderr: Output;
  cliVersion: string;
  now?: () => Date;
  platform?: NodeJS.Platform;
  limits?: Limits;
  execGit?: ExecGit;
};

class GitFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const MAX_BASE_REF_LEN = 256;

/** Rejects empty refs, leading hyphens (option injection), whitespace, control characters and overly long values. */
export function validateBaseRef(ref: string): boolean {
  if (!ref || ref.length > MAX_BASE_REF_LEN) return false;
  if (ref.startsWith("-")) return false;
  if (/[\u0000-\u0020\u007f]|\s/.test(ref)) return false;
  return true;
}

const defaultExecGit: ExecGit = async (args, cwd, timeoutMs) => {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 1_048_576,
    windowsHide: true,
    encoding: "utf8",
  });
  return stdout;
};

function classifyGitError(error: unknown, fallback: string): string {
  const err = error as { code?: string | number; killed?: boolean; signal?: string | null; stderr?: string };
  if (err.code === "ENOENT") return "git is not installed";
  if (err.killed || err.code === "ETIMEDOUT") return "git timed out";
  const stderr = typeof err.stderr === "string" ? err.stderr : "";
  if (/not a git repository/i.test(stderr)) return "this folder is not a git repository";
  return fallback;
}

function isUnbornHead(error: unknown): boolean {
  const err = error as { stderr?: string };
  const stderr = typeof err.stderr === "string" ? err.stderr : "";
  return /bad revision ['`]?HEAD|ambiguous argument ['`]?HEAD|unknown revision/i.test(stderr);
}

function splitNulPaths(raw: string): string[] {
  return raw.split("\0").filter(Boolean).map((p) => p.replace(/\\/g, "/"));
}

/** Lists deduplicated repo-relative changed file paths, capped at `limits.CHECK_MAX_FILES`. */
export async function changedFiles(
  root: string,
  mode: CheckMode,
  base: string | undefined,
  o: { limits?: Limits; execGit?: ExecGit } = {},
): Promise<string[]> {
  const limits = o.limits ?? LIMITS;
  const runGit = o.execGit ?? defaultExecGit;
  const timeout = limits.GIT_CHECK_TIMEOUT_MS;
  const collected: string[] = [];

  if (mode === "staged") {
    try {
      collected.push(...splitNulPaths(await runGit(["diff", "--cached", "--name-only", "-z"], root, timeout)));
    } catch (error) {
      throw new GitFailure(classifyGitError(error, "could not read staged files"));
    }
  } else if (mode === "base") {
    try {
      collected.push(...splitNulPaths(await runGit(["diff", "--name-only", "-z", `${base}...HEAD`, "--"], root, timeout)));
    } catch (error) {
      throw new GitFailure(classifyGitError(error, "could not read git diff for that base ref"));
    }
  } else {
    try {
      collected.push(...splitNulPaths(await runGit(["diff", "--name-only", "-z", "HEAD", "--"], root, timeout)));
    } catch (error) {
      if (isUnbornHead(error)) {
        try {
          collected.push(...splitNulPaths(await runGit(["diff", "--cached", "--name-only", "-z"], root, timeout)));
          collected.push(...splitNulPaths(await runGit(["diff", "--name-only", "-z"], root, timeout)));
        } catch (inner) {
          throw new GitFailure(classifyGitError(inner, "could not read working-tree changes"));
        }
      } else {
        throw new GitFailure(classifyGitError(error, "could not read working-tree changes"));
      }
    }
    try {
      collected.push(...splitNulPaths(await runGit(["ls-files", "--others", "--exclude-standard", "-z"], root, timeout)));
    } catch (error) {
      throw new GitFailure(classifyGitError(error, "could not list untracked files"));
    }
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of collected) {
    if (seen.has(file)) continue;
    seen.add(file);
    out.push(file);
    if (out.length >= limits.CHECK_MAX_FILES) break;
  }
  return out;
}

type Chosen = { ok: true; repo: Repository & { copy: LocalCopy; root: string } } | { ok: false; exit: number; message: string };

async function chooseRepo(cwd: string, env: Env, platform: NodeJS.Platform): Promise<Chosen> {
  const config = configDir(env, platform);
  const cache = cacheDir(env, platform);
  const read = await readCredentials(config, platform);
  if (read.state === "insecure") return { ok: false, exit: 3, message: C27(credentialsPath(config)) };
  const profiles = read.state === "ok" ? read.credentials.profiles : [];
  const repo = await resolveRepository(cwd, profiles, cache);
  const stop = (exit: number, message: string): Chosen => {
    repo.copy?.close();
    return { ok: false, exit, message };
  };
  const hostOf = (p: Profile) => deploymentHost(p.deployment);
  switch (repo.state) {
    case "ok":
      if (!(await fts5Available())) return stop(3, C27_FTS5(process.versions.node));
      return { ok: true, repo: repo as Repository & { copy: LocalCopy; root: string } };
    case "none": {
      const active = profiles.filter((p) => p.refusedAt === null);
      if (active.length === 0) {
        const refused = profiles.find((p) => p.refusedAt !== null);
        return stop(3, refused ? C23_REFUSED(refused.workspaceName, hostOf(refused)) : C13_NONE);
      }
      return stop(2, C117);
    }
    case "invalid":
      return stop(4, C15(repo.invalidPath ?? "body"));
    case "no_profile":
      return stop(3, noProfileMessage(repo.file!.deployment));
    case "refused":
      return stop(3, C23_REFUSED(repo.profile!.workspaceName, hostOf(repo.profile!)));
    case "no_copy":
      return stop(3, C23_NO_COPY(repo.profile!.workspaceName, hostOf(repo.profile!)));
    case "pending":
      return stop(4, C69);
    case "not_found":
      return stop(4, C24_NOT_FOUND);
    case "bound_elsewhere":
      return stop(4, C24_BOUND_ELSEWHERE);
  }
}

const printable = (d: CopyDecision) => HOOK_REF.test(d.ref);

/** `precedent check [--staged] [--base <ref>] [--json]` (GH-1085). */
export async function check(o: CheckOptions): Promise<number> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const limits = o.limits ?? LIMITS;
  const { colourOn, line } = await import("./style.mjs");
  const outOn = colourOn(o.stdout, o.env);
  const errOn = colourOn(o.stderr, o.env);
  const out = (text: string) => o.stdout.write(`${o.json ? text : line("progress", text, outOn)}\n`);
  const err = (text: string) => o.stderr.write(`${line("error", text, errOn)}\n`);

  if (o.staged && o.base !== undefined) {
    err(C115);
    return 2;
  }
  if (o.base !== undefined && !validateBaseRef(o.base)) {
    err(C116);
    return 2;
  }

  const mode: CheckMode = o.staged ? "staged" : o.base !== undefined ? "base" : "working";
  const base = o.base ?? null;
  const log = commandLog(cacheDir(o.env, platform), "check", o.cliVersion, now, o.env);

  let chosen: Chosen;
  try {
    chosen = await chooseRepo(o.cwd, o.env, platform);
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 1;
  }
  if (!chosen.ok) {
    err(chosen.message);
    return chosen.exit;
  }

  const { repo } = chosen;
  const { copy } = repo;
  try {
    let files: string[];
    try {
      files = await changedFiles(repo.root, mode, o.base, { limits, execGit: o.execGit });
    } catch (error) {
      if (error instanceof GitFailure) {
        err(C118(error.reason));
        return 1;
      }
      throw error;
    }

    const today = todayOf(now());
    const warningResult = rankLocalWarnings(
      allLocalWarnings(copy, repo.areaIds, today, limits).filter((w) => HOOK_REF.test(w.ref)),
      limits,
    );

    const jsonWarnings = warningResult.warnings.map((w) => ({
      kind: w.kind,
      ref: w.ref,
      title: w.title,
      date: "date" in w ? w.date : null,
    }));

    if (files.length === 0) {
      if (o.json) {
        out(JSON.stringify({
          repositoryRoot: repo.root,
          mode,
          base,
          files: [],
          warnings: jsonWarnings,
          omittedWarnings: warningResult.omitted,
          folderRules: [],
          matches: [],
        }, null, 2));
        return 0;
      }
      const blocks = [C119];
      if (warningResult.warnings.length > 0) {
        const wLines = [C43, ...warningResult.warnings.map(warningLine)];
        if (warningResult.omitted > 0) wLines.push(C48(warningResult.omitted));
        blocks.push(wLines.join("\n"));
      }
      out(blocks.join("\n\n"));
      return 0;
    }

    // Folder-Area Rules (excluding all-files Areas, ordered by first folder position).
    const forAllFiles = new Set(repo.areasForAllFiles.map((a) => a.id));
    const foundAreas = new Map<string, { glob: string; areaName: string; index: number }>();
    const pathsOf = new Map<string, string[]>();
    for (const rel of files) {
      if (rel.length > limits.HOOK_PATH_MAX_CHARS) continue;
      const folders = rel.split("/");
      repo.folders.forEach((f, index) => {
        if (forAllFiles.has(f.areaId)) return;
        if (!f.match(rel, folders)) return;
        const existing = foundAreas.get(f.areaId);
        if (!existing || index < existing.index) {
          foundAreas.set(f.areaId, { glob: printableGlob(f.glob), areaName: f.areaName, index });
        }
        const list = pathsOf.get(f.areaId) ?? [];
        if (!list.includes(rel)) {
          list.push(rel);
          pathsOf.set(f.areaId, list);
        }
      });
    }
    const orderedAreas = [...foundAreas.entries()].sort((a, b) => a[1].index - b[1].index);
    const taken = new Set<string>();
    const folderRules: { area: string; glob: string; rules: { ref: string; title: string }[] }[] = [];
    for (const [areaId, meta] of orderedAreas) {
      let rows = rulesIn(copy, [areaId], today).filter((d) => printable(d) && !taken.has(d.id));
      if (rows.length > 0) {
        const terms = queryTerms((pathsOf.get(areaId) ?? []).join(" "), limits.QUERY_MAX_TERMS);
        const byId = new Map(rows.map((d) => [d.id, d]));
        const first = rankRules(copy, terms, areaId, { today, limits }).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
        const ranked = new Set(first.map((d) => d.id));
        rows = [...first, ...rows.filter((d) => !ranked.has(d.id))];
        for (const d of rows) taken.add(d.id);
        folderRules.push({
          area: meta.areaName,
          glob: meta.glob,
          rules: rows.map((d) => ({ ref: d.ref, title: d.title })),
        });
      }
    }

    // Path-token matches across all repository Areas, plus one-level departed Rules for matched Exceptions.
    const selected: CopyDecision[] = [];
    const query = pathSearchText(files);
    if (query) {
      const searched = searchCopyDetailed(copy, query, { areaIds: repo.areaIds }, { today, limits });
      for (const d of searched.decisions) {
        if (selected.length >= limits.CHECK_MAX_MATCHES) break;
        if (!printable(d) || taken.has(d.id)) continue;
        selected.push(d);
        taken.add(d.id);
      }
    }
    const matches: CopyDecision[] = [];
    for (const d of selected) {
      matches.push(d);
      if (d.type === "exception") {
        const refs = departsFromRefs(copy, d.id);
        if (refs.length > 0) {
          const byRef = decisionsByRefs(copy, refs);
          for (const ref of refs) {
            const dep = byRef.get(ref.toUpperCase());
            if (!dep || !inForce(dep, today) || !printable(dep) || taken.has(dep.id)) continue;
            taken.add(dep.id);
            matches.push(dep);
          }
        }
      }
    }

    const matchItems = matches.map((d) => ({
      ref: d.ref,
      type: d.type,
      title: d.title,
      detail: detailOf(d, limits.MATCH_DETAIL_MAX_CHARS),
    }));

    if (o.json) {
      out(JSON.stringify({
        repositoryRoot: repo.root,
        mode,
        base,
        files,
        warnings: jsonWarnings,
        omittedWarnings: warningResult.omitted,
        folderRules,
        matches: matchItems,
      }, null, 2));
      return 0;
    }

    if (warningResult.warnings.length === 0 && folderRules.length === 0 && matchItems.length === 0) {
      out(`${C120(files.length)}\n${C122}`);
      return 0;
    }

    const blocks: string[] = [C120(files.length)];
    if (warningResult.warnings.length > 0) {
      const wLines = [C43, ...warningResult.warnings.map(warningLine)];
      if (warningResult.omitted > 0) wLines.push(C48(warningResult.omitted));
      blocks.push(wLines.join("\n"));
    }
    for (const section of folderRules) {
      blocks.push([C57(section.glob, section.area), ...section.rules.map((r) => ruleLine({ ref: r.ref, type: "rule", title: r.title }))].join("\n"));
    }
    if (matchItems.length > 0) {
      blocks.push([C121, ...matchItems.map((m) => decisionLine(m))].join("\n"));
    }
    out(blocks.join("\n\n"));
    return 0;
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 1;
  } finally {
    copy.close();
  }
}
