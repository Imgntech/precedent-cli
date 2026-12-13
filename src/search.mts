// Keyword search over a local copy (A8.2 to A8.5), with its relevance floor, and the `search` and `show` commands
// (A12.3, A12.4, GH-854 settled detail 16). Nothing leaves the machine.
import {
  C13_NONE, C14, C15, C23_NO_COPY, C23_REFUSED, C24_BOUND_ELSEWHERE, C24_NOT_FOUND, C27, C27_FTS5, C29, C29_HEADER, C29_NO_AREAS, C29_TAGS, C30,
  C30_NO_WORDS, C30_TAGS, C31, C31_ONE, C32_AREAS, C32_EFFECTIVE, C32_EXPIRES, C32_FIELD, C32_HEAD, C32_REVIEW, C32_STATUS, C32_SUMMARY,
  C32_SUPERSEDED_BY, C32_TAGS, C32_TYPE, C32_WHY, C33, C34, C69, C70, C71, C71_ITEM, HELP_SHOW, STATUS_NAME, TYPE_NAME, cleanLines, joinWithAnd,
} from "./copy.mjs";
import { readCredentials, type Profile } from "./credentials.mjs";
import { dateInWords } from "./dates.mjs";
import * as LIMITS from "./limits.mjs";
import type { Limits } from "./limits.mjs";
import {
  DECISION_COLUMNS, END_DATE_TYPES, IN_FORCE_SQL, areaNamesOf, compareRefs, decisionByRef, fts5Available, openLocalCopy, tagsOf, toDecision,
  type CopyDecision, type LocalCopy,
} from "./local-copy.mjs";
import { commandLog, errorCode } from "./log.mjs";
import { cacheDir, configDir, credentialsPath, deploymentHost, profileDir, type Env } from "./paths.mjs";
import { originOf, resolveRepository } from "./repository.mjs";
import { correctQuery, type Correction } from "./spelling.mjs";
import { refPattern } from "./text.mjs";
import type { Output } from "./terminal.mjs";


/** Which in-force decisions are searched: those tagged with any of the Areas, or every one. */
export type Scope = { areaIds: string[] } | "all";

/** The UTC date (settled detail 35). */
export const todayOf = (now: Date) => now.toISOString().slice(0, 10);

/** The in-force rows in scope, as a common table expression named `scope` with one `rowid` column. */
function scopeCte(scope: Scope, tags: readonly string[] = []): string {
  const tagged = scope === "all" ? "" : " and exists (select 1 from decision_areas a where a.decision_id = d.id and lower(a.area_id) in (select lower(value) from json_each(:areas)))";
  // GH-1139: every Tag asked for, so `--tag ci --tag database` narrows to the decisions carrying both: no requested Tag
  // that the decision does not carry.
  const carrying = tags.length ? " and not exists (select 1 from json_each(:tags) t where not exists (select 1 from decision_tags dt where dt.decision_id = d.id and dt.tag = t.value))" : "";
  return `with scope as (select d.rowid as rowid from decisions d where ${IN_FORCE_SQL}${tagged}${carrying})`;
}

// Terms are [a-z0-9]+ (A8.1), so quoting them is enough to keep FTS5 syntax out.
const quoted = (t: string) => `"${t}"`;
const anyOf = (terms: string[]) => terms.map(quoted).join(" OR ");
/**
 * GH-916/GH-1139: FTS5 column filters, so a statement matches a decision's own text only, or its search hints only. A
 * decision's Tags are own text: a word a Tag holds is a match like any other, ahead of a hint-only one.
 */
const ownText = (q: string) => `{title_terms summary_terms rationale_terms tag_terms} : (${q})`;
const hintText = (q: string) => `{hint_terms} : (${q})`;
/** bm25 over the five columns, with the hints' weight bound as `:hw` (GH-916 settled detail 7; GH-1139: Tags 2.5). */
const BM25 = "bm25(decision_text, 3.0, 2.0, 1.0, 2.5, :hw)";

type Candidate = { decision: CopyDecision; ref: string; score: number; own: Set<string>; via: Set<string>; titleStems: Set<string>; tagStems: Set<string> };

/** What searchCopyDetailed finds. `hintOnly` holds the ids of the decisions it found through search hints alone (GH-916). */
export type SearchResult = { decisions: CopyDecision[]; corrections: Correction[]; hintOnly: Set<string> };

/**
 * The decisions that qualify for `query`, best first (A8.3 to A8.5). `exclude` holds refs, upper-cased, left out of the
 * candidates but not of the scope the common terms are counted over. GH-1139: `tags` narrows the scope to the decisions
 * carrying all of them, before any candidate is ranked.
 */
export function searchCopy(copy: LocalCopy, query: string, scope: Scope, o: { today: string; exclude?: string[]; limits?: Limits; tags?: string[] }): CopyDecision[] {
  return searchCopyDetailed(copy, query, scope, o).decisions;
}

/**
 * searchCopy, with the words corrected first (GH-911): a word that no row of the copy has is searched as the closest
 * word one does have, and the rest runs exactly as if that word had been typed (#909 S1.5.6 rule 7). `corrections` is
 * computed before any early return, so it is there even when the scope is empty or nothing matches. `hintOnly` holds
 * every qualifying decision with no eligible term in its own text, before any cap a caller applies (GH-916 settled
 * detail 10).
 */
export function searchCopyDetailed(copy: LocalCopy, query: string, scope: Scope, o: { today: string; exclude?: string[]; limits?: Limits; tags?: string[] }): SearchResult {
  const limits = o.limits ?? LIMITS;
  const { words, corrections } = correctQuery(copy, query, limits);
  // As queryTerms does: distinct stems in order of first appearance, at most QUERY_MAX_TERMS.
  const terms = [...new Set(words.map((w) => w.stem))].slice(0, limits.QUERY_MAX_TERMS);
  return { ...rankCopy(copy, terms, scope, o, limits), corrections };
}

/**
 * GH-1139: the in-force decisions in scope carrying every one of `tags`, by reference. What `--tag` lists when no words
 * are given; the Tags themselves are never ranked or scored.
 */
export function listByTags(copy: LocalCopy, scope: Scope, tags: string[], o: { today: string }): CopyDecision[] {
  if (!tags.length) return [];
  if (scope !== "all" && scope.areaIds.length === 0) return [];
  const params: Record<string, string | number> = { today: o.today, tags: JSON.stringify(tags) };
  if (scope !== "all") params.areas = JSON.stringify(scope.areaIds);
  return (copy.db.prepare(`${scopeCte(scope, tags)}
    select ${DECISION_COLUMNS} from decisions d where d.rowid in (select rowid from scope) order by d.ref_no, d.ref`).all(params) as unknown[]).map(toDecision);
}

/** A8.3 to A8.5 for stems already made from the query, with GH-916's search hints (#909 S5.4, settled details 7 to 10). */
function rankCopy(copy: LocalCopy, terms: string[], scope: Scope, o: { today: string; exclude?: string[]; tags?: string[] }, limits: Limits): { decisions: CopyDecision[]; hintOnly: Set<string> } {
  const none = { decisions: [], hintOnly: new Set<string>() };
  if (terms.length === 0) return none;
  const tags = o.tags ?? [];
  if (scope !== "all" && scope.areaIds.length === 0) return none;
  const params: Record<string, string | number> = { today: o.today };
  if (scope !== "all") params.areas = JSON.stringify(scope.areaIds);
  if (tags.length) params.tags = JSON.stringify(tags);
  const cte = scopeCte(scope, tags);
  const q = anyOf(terms);

  // Step 1, settled detail 7: own-text candidates, then hint candidates that are not among them, each limited to
  // CANDIDATES, so matches through hints cannot push a decision matched by its own text out. The unary + on rowid keeps
  // the scope out of FTS5's own plan: passed to it, FTS5 ran the full-text query once per row in scope, 600 ms at 3,000 rows.
  const exclude = o.exclude?.length ? " and upper(d.ref) not in (select value from json_each(:exclude))" : "";
  const candidatesOf = (match: string, more = "", extra: Record<string, string> = {}) => (copy.db.prepare(`${cte}
    select t.rowid as rowid from decision_text t cross join decisions d on d.rowid = t.rowid
    where decision_text match :q and +t.rowid in (select rowid from scope)${exclude}${more}
    order by ${BM25}, d.ref_no, d.ref
    limit :limit`).all({ ...params, q: match, hw: limits.HINTS_WEIGHT, limit: limits.CANDIDATES, ...(exclude ? { exclude: JSON.stringify(o.exclude) } : {}), ...extra }) as { rowid: number }[]).map((r) => Number(r.rowid));
  const own = candidatesOf(ownText(q));
  const hinted = candidatesOf(hintText(q), " and +t.rowid not in (select value from json_each(:own))", { own: JSON.stringify(own) });
  if (own.length + hinted.length === 0) return none;
  // The scores, over all five columns. The rowids are already in scope and not excluded.
  const rows = copy.db.prepare(`select ${DECISION_COLUMNS}, t.title_terms, t.summary_terms, t.rationale_terms, t.tag_terms, t.hint_terms, ${BM25} as score
    from decision_text t cross join decisions d on d.rowid = t.rowid
    where decision_text match :q and +t.rowid in (select value from json_each(:ids))`).all({ q, hw: limits.HINTS_WEIGHT, ids: JSON.stringify([...own, ...hinted]) });
  const split = (s: string) => (s ? s.split(" ") : []);
  const candidates: Candidate[] = rows.map((r) => {
    const raw = r as { title_terms: string; summary_terms: string; rationale_terms: string; tag_terms: string; hint_terms: string; score: number };
    const decision = toDecision(r);
    const tagStems = new Set(split(raw.tag_terms));
    return {
      decision,
      ref: decision.ref,
      score: Number(raw.score),
      // GH-1139: a Tag's words are own text, so they count with the title's, the summary's and the rationale's.
      own: new Set([...split(raw.title_terms), ...split(raw.summary_terms), ...split(raw.rationale_terms), ...tagStems]),
      via: new Set(split(raw.hint_terms)),
      titleStems: new Set(split(raw.title_terms)),
      tagStems,
    };
  });

  // A8.4, step 3: a term in the own text of more than FLOOR_COMMON_SHARE of an in-scope set of FLOOR_COMMON_MIN_ROWS
  // or more does not count. Counted over own text only, so hints leave the eligible terms as they were.
  const inScope = Number((copy.db.prepare(`${cte} select count(*) as n from scope`).get(params) as { n: number }).n);
  let eligible = terms;
  const commonInHints = new Set<string>();
  if (inScope >= limits.FLOOR_COMMON_MIN_ROWS) {
    // Settled detail 28: a filtered count reads FTS5's position lists, so it runs only when a cheaper bound leaves the
    // answer open. The bounds never fall below the counts, so every term is decided exactly as the count would decide it.
    const count = copy.db.prepare(`${cte} select count(*) as n from decision_text where decision_text match :q and +rowid in (select rowid from scope)`);
    const rowsWith = (match: string) => Number((count.get({ ...params, q: match }) as { n: number }).n);
    const bound = vocabularyBound(copy);
    eligible = terms.filter((t) => {
      const b = bound?.(t);
      return (b !== undefined && b.ownRows / inScope <= limits.FLOOR_COMMON_SHARE) || rowsWith(ownText(quoted(t))) / inScope <= limits.FLOOR_COMMON_SHARE;
    });
    // Step 4, settled detail 8: an eligible term in the hints of more than FLOOR_HINTS_COMMON_SHARE of the scope does
    // not count through hints, though it still counts through own text. Only a term that some candidate holds in its
    // hints and not its own text can count through hints, so no other term needs the count (settled detail 28).
    const viaOnly = new Set(candidates.flatMap((c) => [...c.via].filter((t) => !c.own.has(t))));
    for (const t of eligible) {
      if (!viaOnly.has(t)) continue;
      const b = bound?.(t);
      if (b !== undefined && b.knownRows <= limits.FLOOR_HINTS_COMMON_SHARE * inScope) continue;
      if (rowsWith(hintText(quoted(t))) > limits.FLOOR_HINTS_COMMON_SHARE * inScope) commonInHints.add(t);
    }
  }
  if (eligible.length === 0) return none;
  // Step 5, settled detail 9. With one eligible term the title rule is unchanged, and hints never qualify it: GH-1139,
  // the decision's own Tags qualify it as its title's words do.
  const first: Candidate[] = [];
  const second: Candidate[] = [];
  for (const c of candidates) {
    const ownCovered = eligible.filter((t) => c.own.has(t)).length;
    const viaCovered = eligible.filter((t) => !c.own.has(t) && c.via.has(t) && !commonInHints.has(t)).length;
    if (eligible.length === 1) {
      if (c.titleStems.has(eligible[0]) || c.tagStems.has(eligible[0])) first.push(c);
    } else if (ownCovered >= 1) {
      if (ownCovered + viaCovered >= limits.FLOOR_MIN_TERMS) first.push(c);
    } else if (viaCovered >= limits.FLOOR_HINT_ONLY_MIN_TERMS) second.push(c);
  }
  // Step 6, direction 7.1: matches through own text first, then the hint-only matches, each by score, then ref.
  const byScore = (a: Candidate, b: Candidate) => a.score - b.score || compareRefs(a.ref, b.ref);
  first.sort(byScore);
  second.sort(byScore);
  return { decisions: [...first, ...second].map((c) => c.decision), hintOnly: new Set(second.map((c) => c.decision.id)) };
}

/**
 * Settled detail 28: the vocabulary's upper bounds on how many rows hold a stem, from the words that have it. A decided
 * row whose own text holds the stem holds one of those words in its own text, so it is in that word's own_rows; a row
 * whose hints hold it is in that word's known_rows. Summed over the words, each bound is at least the number of such
 * rows in the whole copy, and so in any scope. null when the copy has no vocabulary table, which then counts every term.
 */
function vocabularyBound(copy: LocalCopy): ((stem: string) => { ownRows: number; knownRows: number }) | null {
  let statement: ReturnType<LocalCopy["db"]["prepare"]>;
  try {
    statement = copy.db.prepare("select coalesce(sum(own_rows), 0) as own, coalesce(sum(known_rows), 0) as known from vocabulary where stem = ?");
  } catch {
    return null;
  }
  return (stem) => {
    const r = statement.get(stem) as { own: number; known: number };
    return { ownRows: Number(r.own), knownRows: Number(r.known) };
  };
}

/**
 * The in-force Rules tagged with `areaId` that hold at least one of `terms`, best match first. Ids only (GH-889). It
 * only orders Rules the file moment prints anyway, so a weak match costs nothing: no relevance floor and no common-term
 * rule (A8.4) apply. GH-916 settled detail 11: the Rules that hold a term in their own text come first, then those that
 * hold one only in their search hints, each group by score, then ref.
 */
export function rankRules(copy: LocalCopy, terms: string[], areaId: string, o: { today: string; limits?: Limits }): string[] {
  if (terms.length === 0) return [];
  const limits = o.limits ?? LIMITS;
  // The unary + on rowid, as in searchCopy and for the same reason.
  const ranked = (match: string, more = "", own: string[] = []) => (copy.db.prepare(`with scope as (
      select d.rowid as rowid from decisions d
      where d.type = 'rule' and ${IN_FORCE_SQL}
        and exists (select 1 from decision_areas a where a.decision_id = d.id and lower(a.area_id) = lower(:area)))
    select d.id, d.ref, ${BM25} as score
    from decision_text t cross join decisions d on d.rowid = t.rowid
    where decision_text match :q and +t.rowid in (select rowid from scope)${more}
    order by score, d.ref_no, d.ref
    limit :limit`).all({ today: o.today, area: areaId, q: match, hw: limits.HINTS_WEIGHT, limit: limits.CANDIDATES, ...(more ? { own: JSON.stringify(own) } : {}) }) as { id: string; ref: string; score: number }[])
    .sort((a, b) => Number(a.score) - Number(b.score) || compareRefs(a.ref, b.ref)).map((r) => r.id);
  const q = anyOf(terms);
  const first = ranked(ownText(q));
  return [...first, ...ranked(hintText(q), " and d.id not in (select value from json_each(:own))", first)];
}

/**
 * Decision refs a prompt names, such as AR-041, for the workspace's ref prefix: upper-cased, unique, at most `limit`. A
 * copy of promptRefs in src/lib/agent-warnings.ts (A8.7), run on the whole prompt; tests/cli-search.test.ts keeps them equal.
 */
export function promptRefs(prompt: string, prefix: string, limit: number = LIMITS.PROMPT_REF_LIMIT): string[] {
  const found = prompt.match(refPattern(prefix)) ?? [];
  return [...new Set(found.map((r) => r.toUpperCase()))].slice(0, limit);
}

// ---- Which copy a terminal command reads (settled detail 16) ---------------------------------------

type Chosen = { ok: true; copy: LocalCopy; scope: Scope } | { ok: false; exit: number; message: string };

/**
 * The copy `search` (with `wide` for --all) or `show` (always wide) reads, or the message and exit code that stop it.
 * Checked in this order: the credentials file, then the state, then FTS5 (search only). A credentials file that cannot
 * be parsed throws, for the caller to report.
 */
async function chooseCopy(command: "search" | "show", wide: boolean, cwd: string, env: Env, platform: NodeJS.Platform): Promise<Chosen> {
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
  let chosen: Chosen;
  switch (repo.state) {
    case "ok":
      chosen = { ok: true, copy: repo.copy!, scope: wide ? "all" : { areaIds: repo.areaIds } };
      break;
    case "invalid":
      if (!wide) return stop(4, C15(repo.invalidPath ?? "body"));
      chosen = await outsideRepository(command, wide, profiles, cache, hostOf);
      break;
    case "none":
      chosen = await outsideRepository(command, wide, profiles, cache, hostOf);
      break;
    case "no_profile":
      return stop(3, noProfileMessage(repo.file!.deployment));
    case "refused":
      return stop(3, C23_REFUSED(repo.profile!.workspaceName, hostOf(repo.profile!)));
    case "no_copy":
      return stop(3, C23_NO_COPY(repo.profile!.workspaceName, hostOf(repo.profile!)));
    case "pending":
      if (!wide) return stop(4, C69);
      chosen = { ok: true, copy: repo.copy!, scope: "all" };
      break;
    case "not_found":
    case "bound_elsewhere":
      if (!wide) return stop(4, repo.state === "not_found" ? C24_NOT_FOUND : C24_BOUND_ELSEWHERE);
      chosen = { ok: true, copy: repo.copy!, scope: "all" };
      break;
  }
  if (chosen.ok && command === "search" && !(await fts5Available())) {
    chosen.copy.close();
    return { ok: false, exit: 3, message: C27_FTS5(process.versions.node) };
  }
  return chosen;
}

/**
 * C-14 for a file's deployment, or C-15's invalid form at `deployment` when it has no origin (review X3), so no text
 * from the file is printed. The state stays no_profile for the exit code, JSON, logs and hooks.
 */
export function noProfileMessage(deployment: string): string {
  const origin = originOf(deployment);
  return origin ? C14(origin) : C15("deployment");
}

/** Detail 16's rows for a folder outside any repository. `n` counts the profiles that are not refused. */
async function outsideRepository(command: "search" | "show", wide: boolean, profiles: Profile[], cache: string, hostOf: (p: Profile) => string): Promise<Chosen> {
  const active = profiles.filter((p) => p.refusedAt === null);
  if (active.length === 0) {
    const refused = profiles.find((p) => p.refusedAt !== null);
    return { ok: false, exit: 3, message: refused ? C23_REFUSED(refused.workspaceName, hostOf(refused)) : C13_NONE };
  }
  if (!wide) return { ok: false, exit: 2, message: active.length === 1 ? C31_ONE : C31(active.length) };
  if (active.length > 1) return { ok: false, exit: 2, message: command === "search" ? C31(active.length) : C70(active.length) };
  const [p] = active;
  const copy = await openLocalCopy(profileDir(cache, p.deployment, p.workspaceId));
  if (!copy) return { ok: false, exit: 3, message: C23_NO_COPY(p.workspaceName, hostOf(p)) };
  return { ok: true, copy, scope: "all" };
}

// ---- precedent search ------------------------------------------------------------------------------

/** GH-1139: a `--tag` value as a Tag is stored: trimmed, lower-cased, each run of whitespace made one hyphen. */
const normaliseTagArg = (raw: string) => raw.trim().toLowerCase().replace(/\s+/g, "-");

export type SearchOptions = {
  words: string[];
  all: boolean;
  json: boolean;
  /** GH-1139: `--tag`, repeated; a decision must carry every one of them. */
  tags?: string[];
  cwd: string;
  env: Env;
  stdout: Output;
  stderr: Output;
  cliVersion: string;
  now?: () => Date;
  platform?: NodeJS.Platform;
  limits?: Limits;
};

/** `precedent search <words> [--all] [--json] [--tag <tag>]` (A12.3; GH-1139 adds --tag). */
export async function search(o: SearchOptions): Promise<number> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  // GH-1014: colour is per stream, and under --json nothing is styled. The module is loaded only when search prints
  // its own lines, so `hooks run`'s import graph never reaches style.mts.
  const { colourOn, line } = await import("./style.mjs");
  const outOn = colourOn(o.stdout, o.env);
  const errOn = colourOn(o.stderr, o.env);
  const out = (text: string) => o.stdout.write(`${o.json ? text : line("progress", text, outOn)}\n`);
  const err = (text: string) => o.stderr.write(`${line("error", text, errOn)}\n`);
  const query = o.words.join(" ").trim();
  // GH-1139: with --tag and no words the command lists the decisions carrying those Tags.
  const tags = [...new Set((o.tags ?? []).map(normaliseTagArg).filter(Boolean))];
  if (!query && tags.length === 0) {
    err(C30_NO_WORDS);
    return 2;
  }
  const log = commandLog(cacheDir(o.env, platform), "search", o.cliVersion, now, o.env);
  let chosen: Chosen;
  try {
    chosen = await chooseCopy("search", o.all, o.cwd, o.env, platform);
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 1;
  }
  if (!chosen.ok) {
    err(chosen.message);
    return chosen.exit;
  }
  const { copy } = chosen;
  try {
    const limits = o.limits ?? LIMITS;
    const today = todayOf(now());
    const { decisions, corrections } = query
      ? searchCopyDetailed(copy, query, chosen.scope, { today, limits, tags })
      : { decisions: listByTags(copy, chosen.scope, tags, { today }), corrections: [] as Correction[] };
    const capped = query ? decisions.slice(0, limits.SEARCH_MAX_RESULTS) : decisions;
    const results = capped.map((d) => ({ ref: d.ref, type: d.type, title: d.title, areaNames: areaNamesOf(copy, d.id), tags: tagsOf(copy, d.id) }));
    if (o.json) {
      out(JSON.stringify({ results, corrections }, null, 2));
      return 0;
    }
    // GH-911, direction 5.1 and 7.15: once, before C-29's header or C-30.
    if (corrections.length) out(C71(joinWithAnd(corrections.map((c) => C71_ITEM(c.searched, c.typed))), corrections.length));
    if (results.length === 0) {
      out(query ? C30 : C30_TAGS);
      return 0;
    }
    out(C29_HEADER(results.length));
    for (const r of results) {
      const row = r.areaNames.length ? C29(r.ref, TYPE_NAME(r.type), r.title, r.areaNames.join(", ")) : C29_NO_AREAS(r.ref, TYPE_NAME(r.type), r.title);
      out(r.tags.length ? `${row}  ${C29_TAGS(r.tags.join(", "))}` : row);
    }
    return 0;
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 1;
  } finally {
    copy.close();
  }
}

// ---- precedent show --------------------------------------------------------------------------------

export type ShowOptions = Omit<SearchOptions, "words" | "all" | "limits"> & { words: string[] };

/** A row as A2.5 lists it, plus its Area names, for `show --json`. */
function showJson(copy: LocalCopy, d: CopyDecision) {
  const areaNames = areaNamesOf(copy, d.id);
  if (d.status !== "decided") return { id: d.id, ref: d.ref, type: d.type, status: d.status, title: d.title, supersededByRef: d.supersededByRef, areaNames };
  const areaIds = (copy.db.prepare("select area_id from decision_areas where decision_id = ? order by area_id").all(d.id) as { area_id: string }[]).map((r) => r.area_id);
  const links = (kind: string) => (copy.db.prepare("select to_ref from decision_links where from_id = ? and kind = ?").all(d.id, kind) as { to_ref: string }[]).map((r) => r.to_ref).sort(compareRefs);
  return {
    id: d.id, ref: d.ref, type: d.type, status: d.status, title: d.title,
    summary: d.summary ?? "", summaryTruncated: d.summaryTruncated, rationale: d.rationale, rationaleTruncated: d.rationaleTruncated,
    areaIds, effectiveDate: d.effectiveDate, reviewAt: d.reviewAt, reviewOpen: d.reviewOpen, revisionNo: d.revisionNo,
    // GH-1139: the decision's Tags, sorted.
    tags: tagsOf(copy, d.id),
    dependsOn: links("depends_on"), departsFrom: links("departs_from"), areaNames,
  };
}

/** C-32, then C-33 when text was cut. */
function showText(copy: LocalCopy, d: CopyDecision): string[] {
  const areas = areaNamesOf(copy, d.id);
  const tags = tagsOf(copy, d.id);
  const fields: [string, string | null][] = [
    [C32_TYPE, TYPE_NAME(d.type)],
    [C32_STATUS, STATUS_NAME(d.status)],
    [C32_AREAS, areas.length ? areas.join(", ") : null],
    // GH-1139: a decision's Tags, on their own line, only when it holds any.
    [C32_TAGS, tags.length ? tags.join(", ") : null],
    [C32_EFFECTIVE, d.effectiveDate ? dateInWords(d.effectiveDate) : null],
    [END_DATE_TYPES.includes(d.type) ? C32_EXPIRES : C32_REVIEW, d.reviewAt ? dateInWords(d.reviewAt) : null],
    [C32_SUPERSEDED_BY, d.supersededByRef],
  ];
  const lines = [C32_HEAD(d.ref, d.title), "", ...fields.flatMap(([label, value]) => (value ? [C32_FIELD(label, value)] : []))];
  if (d.summary) lines.push("", C32_SUMMARY, cleanLines(d.summary));
  if (d.rationale) lines.push("", C32_WHY, cleanLines(d.rationale));
  if (d.summaryTruncated || d.rationaleTruncated) lines.push("", C33);
  return lines;
}

/** `precedent show <ref> [--json]` (A12.4). */
export async function show(o: ShowOptions): Promise<number> {
  const now = o.now ?? (() => new Date());
  const platform = o.platform ?? process.platform;
  const { colourOn, line } = await import("./style.mjs");
  const outOn = colourOn(o.stdout, o.env);
  const errOn = colourOn(o.stderr, o.env);
  const out = (text: string) => o.stdout.write(`${o.json ? text : line("progress", text, outOn)}\n`);
  const err = (text: string) => o.stderr.write(`${line("error", text, errOn)}\n`);
  if (o.words.length !== 1 || !o.words[0].trim()) {
    err(HELP_SHOW);
    return 2;
  }
  const ref = o.words[0].trim().toUpperCase();
  const log = commandLog(cacheDir(o.env, platform), "show", o.cliVersion, now, o.env);
  let chosen: Chosen;
  try {
    chosen = await chooseCopy("show", true, o.cwd, o.env, platform);
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 1;
  }
  if (!chosen.ok) {
    err(chosen.message);
    return chosen.exit;
  }
  const { copy } = chosen;
  try {
    const d = decisionByRef(copy, ref);
    if (!d) {
      err(C34(ref));
      return 5;
    }
    out(o.json ? JSON.stringify(showJson(copy, d), null, 2) : showText(copy, d).join("\n"));
    return 0;
  } catch (error) {
    await log.error(o.stderr, errorCode(error));
    return 1;
  } finally {
    copy.close();
  }
}

