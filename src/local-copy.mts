// The local copy, <profileDir>/index.db (A6.1): its schema, the writer that builds a new copy beside the old one and
// swaps it in with one rename, and the summary `status` and `sync` read. node:sqlite is loaded inside the functions
// that open a database (GH-860 settled detail 3), so commands that never open one never load it.
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, open, readdir, rename as fsRename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { privateDir } from "./credentials.mjs";
import { bucketHashing, bucketOf, headEtag, type CliDecision, type CliDeltaPage, type CliIndexPage } from "./index-format.mjs";
import { RENAME_RETRIES, RENAME_RETRY_MS } from "./limits.mjs";
import { indexWords } from "./text.mjs";

export const COPY_FILE = "index.db";
/**
 * `user_version` of a local copy this CLI reads. A copy with another value counts as missing, so the next sync
 * downloads in full. 2 added `vocabulary` (GH-911); 3 added each row's `row_hash` and `bucket`, and the meta keys
 * `bucket_count`, `full_synced_at` and `head` a changes-only sync reads (GH-912); 4 added each decided row's search hints:
 * `decision_hints.search_hints`, `decision_text.hint_terms`, and their words in `vocabulary` as known only (GH-916);
 * 5 added `decisions.always_in_context` for session-start Rule delivery (GH-1102); 6 added each decided row's Tags:
 * `decision_tags`, `decision_text.tag_terms`, and their words in `vocabulary` as own text (GH-1139).
 */
export const COPY_VERSION = 6;

/**
 * The full-text table of A6.1, with GH-916's `hint_terms` and GH-1139's `tag_terms`: the stems of a decided row's search
 * hints, which no output reads, and the stems of its Tags, which are own text. `fts5Available` creates it in memory to
 * learn whether this Node's SQLite has FTS5.
 */
const DECISION_TEXT = `create virtual table decision_text using fts5 (
  title_terms, summary_terms, rationale_terms, tag_terms, hint_terms,
  tokenize = 'unicode61 remove_diacritics 2'
)`;

/**
 * A6.1, with `temp_store = memory` first so SQLite writes no temporary file outside the profile folder (settled
 * detail 21). Its rollback journal is kept in memory, so no journal file is written beside the copy (GH-912 settled
 * detail 18): node:sqlite's defensive flag refuses `journal_mode = off` without an error, which left a journal of the
 * old pages, removed text included, wherever a crash stopped a write.
 */
export const DDL = `pragma temp_store = memory;
pragma journal_mode = memory;
pragma user_version = ${COPY_VERSION};

create table meta (key text primary key, value text not null);

create table areas (id text primary key, name text not null, restricted integer not null check (restricted in (0,1)));

create table decisions (
  rowid integer primary key,
  id text not null unique,
  ref text not null unique,
  ref_no integer not null,
  type text not null check (type in ('choice','rule','exception','how_to','fact','lesson','term')),
  status text not null check (status in ('decided','superseded','reversed','archived')),
  title text not null,
  summary text, summary_truncated integer not null default 0,
  rationale text, rationale_truncated integer not null default 0,
  effective_date text, review_at text,
  review_open integer not null default 0,
  revision_no integer,
  superseded_by_ref text,
  always_in_context integer not null default 0,
  row_hash text,
  bucket integer
);
create index decisions_status_type on decisions (status, type);
create index decisions_bucket on decisions (bucket);

-- GH-916: a decided row's search hints as received, the items one per line, keyed by its decisions rowid; no row for a
-- decision without hints. Only applyDelta reads them, to count a replaced row's words out. They are kept out of
-- decisions so that every scan of decisions, which every hook makes, reads no more pages than before (settled detail 28).
create table decision_hints (rowid integer primary key, search_hints text not null);

create table decision_areas (decision_id text not null, area_id text not null, primary key (decision_id, area_id)) without rowid;
create index decision_areas_area on decision_areas (area_id);

-- GH-1139: a decided row's Tags, as received, sorted. The tag index answers a --tag filter without reading decisions.
create table decision_tags (decision_id text not null, tag text not null, primary key (decision_id, tag)) without rowid;
create index decision_tags_tag on decision_tags (tag);

create table decision_links (from_id text not null, kind text not null check (kind in ('depends_on','departs_from')), to_ref text not null,
  primary key (from_id, kind, to_ref)) without rowid;

create table repositories (id text primary key, status text not null check (status in ('ok','not_found','bound_elsewhere')));
create table repository_areas (repository_id text not null, area_id text not null, glob text, position integer not null);

${DECISION_TEXT};

create table vocabulary (
  word text primary key,
  stem text not null,
  own_rows integer not null,
  known_rows integer not null
) without rowid;
create index vocabulary_stem on vocabulary (stem);
create index vocabulary_band on vocabulary (substr(word, 1, 1), length(word));
`;

/**
 * `fullSyncedAt` is `meta.full_synced_at`, `syncedAt` when not given (GH-912 settled detail 34). `unicodeVersion` is
 * `meta.unicode_version`, this Node's `process.versions.unicode` when not given (settled detail 42).
 */
export type CopyMeta = { deployment: string; cliVersion: string; syncedAt: string; fullSyncedAt?: string; unicodeVersion?: string };

/**
 * GH-912 (S8.7 step 5): after a delta was applied, the copy's ETag recomputed from its rows is not the server's. The
 * temporary file is removed and the old copy kept; the caller downloads in full.
 */
export class DeltaMismatch extends Error {
  constructor() {
    super("The local copy does not match Precedent after applying the changes");
    this.name = "DeltaMismatch";
  }
}

/**
 * The copy could not be written or swapped in (settled detail 17). `code` is `copy_failed`, followed by `:` and the
 * cause's own code when that is made only of capital letters, digits and `_`, for example `copy_failed:ENOSPC`.
 */
export class CopyError extends Error {
  readonly code: string;
  constructor(cause: unknown) {
    super("The local copy could not be written", { cause });
    this.name = "CopyError";
    const own = (cause as { code?: unknown } | null)?.code;
    this.code = typeof own === "string" && /^[A-Z0-9_]+$/.test(own) ? `copy_failed:${own}` : "copy_failed";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const flag = (value: boolean) => (value ? 1 : 0);

/** The number after the last `-` of a ref, or null when the ref does not end in `-` and digits only (settled detail 18). */
export function refNo(ref: string): number | null {
  const m = /-([0-9]+)$/.exec(ref);
  return m ? Number(m[1]) : null;
}

/**
 * Removes every `index.*.db.tmp` in the profile folder, with any journal, WAL or shared-memory file beside one, which
 * an older CLI could leave (GH-912 settled detail 18). Run under the sync lock, where only a crashed run can have left one.
 */
export async function removeTemporaryCopies(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.filter((n) => /^index\..+\.db\.tmp(-journal|-wal|-shm)?$/.test(n)).map((n) => rm(join(dir, n), { force: true })));
}

/** Removes a temporary copy and the journal SQLite could keep beside it, ignoring files that are not there. */
const removeTemporary = (tmp: string) => Promise.all([tmp, `${tmp}-journal`].map((f) => rm(f, { force: true }).catch(() => undefined)));

/** Settled detail 18: the connection keeps its journal in memory, or the write stops before it changes anything. */
function requireMemoryJournal(db: Db) {
  const mode = (db.prepare("pragma journal_mode").get() as { journal_mode: string }).journal_mode;
  if (mode !== "memory") throw new Error(`journal_mode is ${mode}`);
}

type Db = import("node:sqlite").DatabaseSync;

type Words = { word: string; stem: string }[];

/**
 * GH-911 S6.3: every distinct word of a row's own text once per row. own_rows counts decided rows (title, summary,
 * rationale and Tags), the only targets of a correction; known_rows counts every row, a row that is not decided by its title.
 * `knownOnly` (GH-916 settled detail 6) holds a decided row's search hints, counted after `fields` in the same set, so a
 * word only in hints adds to known_rows alone and is never a target, and a word in both counts the row once.
 * `by` is 1 to count a row in and -1 to count it out (GH-912 settled detail 18), so a delta changes the counts exactly
 * as a full write of the same rows would have.
 */
function countWords(vocabulary: Map<string, { stem: string; own: number; known: number }>, fields: Words[], own: boolean, by: 1 | -1, knownOnly: Words[] = []) {
  const seen = new Set<string>();
  const add = (words: Words[], asOwn: boolean) => {
    for (const field of words) {
      for (const { word, stem } of field) {
        if (seen.has(word)) continue;
        seen.add(word);
        const row = vocabulary.get(word) ?? { stem, own: 0, known: 0 };
        row.known += by;
        if (asOwn) row.own += by;
        vocabulary.set(word, row);
      }
    }
  };
  add(fields, own);
  add(knownOnly, false);
}

const stems = (words: { stem: string }[]) => words.map((w) => w.stem).join(" ");

/** The fields a row's words are counted from: a decided row's title, summary, rationale and Tags, any other row's title. */
const rowFields = (decided: boolean, title: string, summary: string | null, rationale: string | null, tags: readonly string[] = []): Words[] =>
  decided ? [indexWords(title), indexWords(summary ?? ""), indexWords(rationale ?? ""), indexWords(tags.join(" "))] : [indexWords(title)];

/**
 * GH-916 settled details 5 and 6: a decided row's search hints as stored, the items joined by a line break or null for
 * none, and their words. A missing list, from an older deployment, is none.
 */
const storedHints = (hints: readonly string[] | undefined): string | null => (hints?.length ? hints.join("\n") : null);
const hintWords = (stored: string | null): Words => indexWords(stored === null ? "" : stored.split("\n").join(" "));

/**
 * Inserts rows as a full write does, from `rowid` + 1, and counts their words into `vocabulary`. `bucketCount` is the
 * pages' (GH-912); without one (an older deployment) a row has no hash and no bucket. Resolves with the last rowid.
 */
function insertRows(db: Db, rows: Iterable<CliDecision>, rowid: number, bucketCount: number | undefined, vocabulary: Map<string, { stem: string; own: number; known: number }>): number {
  const decision = db.prepare(`insert into decisions (rowid, id, ref, ref_no, type, status, title, summary, summary_truncated, rationale,
    rationale_truncated, effective_date, review_at, review_open, revision_no, superseded_by_ref, always_in_context, row_hash, bucket) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const storeHints = db.prepare("insert into decision_hints (rowid, search_hints) values (?, ?)");
  const area = db.prepare("insert into decision_areas (decision_id, area_id) values (?, ?)");
  const link = db.prepare("insert into decision_links (from_id, kind, to_ref) values (?, ?, ?)");
  const decisionTag = db.prepare("insert into decision_tags (decision_id, tag) values (?, ?)");
  const text = db.prepare("insert into decision_text (rowid, title_terms, summary_terms, rationale_terms, tag_terms, hint_terms) values (?, ?, ?, ?, ?, ?)");
  for (const d of rows) {
    rowid += 1;
    const hash = d.rowHash ?? null;
    const bucket = bucketCount === undefined ? null : bucketOf(d.id, bucketCount);
    if (d.status === "decided") {
      const hints = storedHints(d.searchHints);
      // GH-1139: an older deployment sends no Tags, which is an empty list.
      const tags = d.tags ?? [];
      decision.run(rowid, d.id, d.ref, refNo(d.ref), d.type, d.status, d.title, d.summary, flag(d.summaryTruncated), d.rationale, flag(d.rationaleTruncated), d.effectiveDate, d.reviewAt, flag(d.reviewOpen), d.revisionNo, null, flag(Boolean(d.alwaysInContext)), hash, bucket);
      if (hints !== null) storeHints.run(rowid, hints);
      for (const a of d.areaIds) area.run(d.id, a);
      for (const t of tags) decisionTag.run(d.id, t);
      for (const ref of d.dependsOn) link.run(d.id, "depends_on", ref);
      for (const ref of d.departsFrom) link.run(d.id, "departs_from", ref);
      // GH-1139: a Tag's words are own text, in the FTS5 column and in the vocabulary's own_rows alike.
      const fields = rowFields(true, d.title, d.summary, d.rationale, tags);
      const hinted = hintWords(hints);
      text.run(rowid, stems(fields[0]), stems(fields[1]), stems(fields[2]), stems(fields[3]), stems(hinted));
      countWords(vocabulary, fields, true, 1, [hinted]);
    } else {
      decision.run(rowid, d.id, d.ref, refNo(d.ref), d.type, d.status, d.title, null, 0, null, 0, null, null, 0, null, d.supersededByRef, 0, hash, bucket);
      countWords(vocabulary, rowFields(false, d.title, null, null), false, 1);
    }
  }
  return rowid;
}

/** Writes `areas`, `repositories` and `repository_areas` as a full write does. */
function insertAreas(db: Db, areas: CliIndexPage["areas"], repositories: CliIndexPage["repositories"]) {
  const area = db.prepare("insert into areas (id, name, restricted) values (?, ?, ?)");
  for (const a of areas ?? []) area.run(a.id, a.name, flag(a.restricted));
  const repository = db.prepare("insert into repositories (id, status) values (?, ?)");
  const followed = db.prepare("insert into repository_areas (repository_id, area_id, glob, position) values (?, ?, ?, ?)");
  for (const r of repositories ?? []) {
    repository.run(r.id, r.status);
    // An Area followed for all files has a null glob and its index in areaIds as its position (settled detail 21).
    r.areaIds.forEach((a, i) => followed.run(r.id, a, null, i));
    for (const f of r.folders) followed.run(r.id, f.areaId, f.glob, f.position);
  }
}

/** S8.7: what a sync compares the workspace and the Areas with, as last received. */
const headOf = (p: Pick<CliIndexPage, "workspace" | "connection" | "areas" | "repositories">) => JSON.stringify([p.workspace, p.connection, p.areas, p.repositories]);

/** The meta values a full write and a delta both set. */
function headMeta(p: Pick<CliIndexPage, "etag" | "workspace" | "connection" | "areas" | "repositories">, syncedAt: string, cliVersion: string): Record<string, string> {
  return {
    etag: p.etag,
    synced_at: syncedAt,
    workspace_id: p.workspace.id,
    workspace_slug: p.workspace.slug,
    workspace_name: p.workspace.name,
    ref_prefix: p.workspace.refPrefix,
    bound_area_id: p.connection.boundAreaId ?? "",
    cli_version: cliVersion,
    head: headOf(p),
  };
}

function fill(db: Db, pages: CliIndexPage[], meta: CopyMeta): number {
  const [first] = pages;
  db.exec(DDL);
  requireMemoryJournal(db);
  db.exec("begin");
  const vocabulary = new Map<string, { stem: string; own: number; known: number }>();
  const rowid = insertRows(db, pages.flatMap((p) => p.decisions), 0, first.bucketCount, vocabulary);
  const word = db.prepare("insert into vocabulary (word, stem, own_rows, known_rows) values (?, ?, ?, ?)");
  for (const [w, r] of vocabulary) word.run(w, r.stem, r.own, r.known);
  insertAreas(db, first.areas, first.repositories);
  // meta last (A5.5): a copy that has it was written to the end. bucket_count only from a deployment that sends it, so a
  // copy from an older one never gets a changes-only sync (GH-912 settled detail 11).
  const m = db.prepare("insert into meta (key, value) values (?, ?)");
  const values: Record<string, string> = {
    format: "1",
    deployment: meta.deployment,
    ...headMeta(first, meta.syncedAt, meta.cliVersion),
    full_synced_at: meta.fullSyncedAt ?? meta.syncedAt,
    // Settled detail 42: indexWords depends on this Node's Unicode tables, so a copy counted under others is replaced.
    unicode_version: meta.unicodeVersion ?? process.versions.unicode ?? "",
    ...(first.bucketCount === undefined ? {} : { bucket_count: String(first.bucketCount) }),
  };
  for (const [k, v] of Object.entries(values)) m.run(k, v);
  db.exec("commit");
  return rowid;
}

/** Renames, retrying EPERM and EBUSY (a reader holding the file on Windows): one try and RENAME_RETRIES retries. */
async function swap(from: string, to: string, rename: typeof fsRename): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_RETRIES || (code !== "EPERM" && code !== "EBUSY")) throw err;
      await sleep(RENAME_RETRY_MS);
    }
  }
}

/**
 * Builds a new copy from validated pages in `index.<8 hex>.db.tmp`, created 0600 in the 0700 profile folder, then
 * renames it over index.db. A reader that has the old file open keeps reading it (POSIX). Any failure removes the
 * temporary file, leaves the old copy as it was and throws CopyError. Resolves with the number of decisions written.
 */
export async function writeLocalCopy(dir: string, pages: CliIndexPage[], meta: CopyMeta, o: { rename?: typeof fsRename; platform?: NodeJS.Platform } = {}): Promise<number> {
  const tmp = join(dir, `index.${randomBytes(4).toString("hex")}.db.tmp`);
  try {
    await privateDir(dir, o.platform);
    // node:sqlite cannot set a file mode, so the file is made first with the mode it keeps.
    await (await open(tmp, "wx", 0o600)).close();
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(tmp);
    let count: number;
    try {
      count = fill(db, pages, meta);
    } finally {
      db.close();
    }
    await swap(tmp, join(dir, COPY_FILE), o.rename ?? fsRename);
    return count;
  } catch (err) {
    await removeTemporary(tmp);
    throw new CopyError(err);
  }
}

/** What applyDelta changed, counted as GH-912 settled detail 15 says, and the rows of `decisions` after it. */
export type DeltaCounts = { added: number; updated: number; removed: number; areasChanged: boolean; total: number };

type OldRow = { rowid: number; id: string; row_hash: string | null; status: string; title: string; summary: string | null; rationale: string | null; search_hints: string | null };

/**
 * GH-912 (S8.7, settled details 15, 18 and 34): applies a validated delta to a copy of index.db and swaps it in. The
 * copy is `index.<8 hex>.db.tmp` in the profile folder, 0600, written with its journal in memory; the old file is never
 * touched, so a reader keeps reading it until the rename. The rows of each changed bucket are replaced by the delta's, the
 * vocabulary counted out and in, and the Areas, repositories and meta replaced. Then every bucket's hash and the ETag
 * are recomputed from the rows and must equal the delta's ETag, or DeltaMismatch is thrown. Then the full-text index
 * is rebuilt and the file vacuumed, so no byte of a deleted row is left in it (settled detail 44). Any other failure
 * throws CopyError. On every failure the temporary file is removed and the old copy stays as it was.
 */
export async function applyDelta(dir: string, page: CliDeltaPage, meta: Pick<CopyMeta, "cliVersion" | "syncedAt">, o: { rename?: typeof fsRename; platform?: NodeJS.Platform } = {}): Promise<DeltaCounts> {
  const tmp = join(dir, `index.${randomBytes(4).toString("hex")}.db.tmp`);
  try {
    await copyFile(join(dir, COPY_FILE), tmp, fsConstants.COPYFILE_EXCL);
    if ((o.platform ?? process.platform) !== "win32") await chmod(tmp, 0o600);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(tmp);
    let counts: DeltaCounts;
    try {
      counts = applyRows(db, page, meta);
      scrub(db);
    } finally {
      db.close();
    }
    await swap(tmp, join(dir, COPY_FILE), o.rename ?? fsRename);
    return counts;
  } catch (err) {
    await removeTemporary(tmp);
    if (err instanceof DeltaMismatch) throw err;
    throw new CopyError(err);
  }
}

/**
 * Settled detail 44: SQLite keeps a deleted row's bytes in free pages and in the unused space of pages, and FTS5 keeps
 * the keys of a deleted row's terms in its segments, even after `optimize` merges them into one. `rebuild` re-indexes
 * decision_text from the text it stores, which holds only live rows, and VACUUM then rebuilds the file from its live
 * pages, so text the person no longer may read, or that was revised out, is gone from the copy that is swapped in,
 * search hints included (GH-916 settled detail 26).
 * Both run in memory (`temp_store = memory`, the journal in memory) and write only this file.
 */
function scrub(db: Db) {
  db.exec("insert into decision_text (decision_text) values ('rebuild')");
  db.exec("vacuum");
}

function applyRows(db: Db, page: CliDeltaPage, meta: Pick<CopyMeta, "cliVersion" | "syncedAt">): DeltaCounts {
  db.exec("pragma temp_store = memory; pragma journal_mode = memory;");
  requireMemoryJournal(db);
  const buckets = JSON.stringify(page.changedBuckets);
  const metaValue = (key: string) => (db.prepare("select value from meta where key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  const storedHead = metaValue("head");
  db.exec("begin");
  const old = db.prepare("select d.rowid, d.id, d.row_hash, d.status, d.title, d.summary, d.rationale, h.search_hints from decisions d left join decision_hints h on h.rowid = d.rowid where d.bucket in (select value from json_each(?))").all(buckets) as OldRow[];
  const vocabulary = new Map<string, { stem: string; own: number; known: number }>();
  const oldTagRows = db.prepare("select tag from decision_tags where decision_id = ? order by tag");
  const dropDecisionTags = db.prepare("delete from decision_tags where decision_id = ?");
  const dropText = db.prepare("delete from decision_text where rowid = ?");
  const dropHints = db.prepare("delete from decision_hints where rowid = ?");
  const dropAreas = db.prepare("delete from decision_areas where decision_id = ?");
  const dropLinks = db.prepare("delete from decision_links where from_id = ?");
  const dropRow = db.prepare("delete from decisions where id = ?");
  for (const r of old) {
    // GH-1139: a replaced row's Tags are read before they are dropped, so their words leave the vocabulary with the rest.
    const oldTags = (oldTagRows.all(r.id) as { tag: string }[]).map((t) => t.tag);
    countWords(vocabulary, rowFields(r.status === "decided", r.title, r.summary, r.rationale, oldTags), r.status === "decided", -1, [hintWords(r.search_hints)]);
    dropText.run(r.rowid);
    dropHints.run(r.rowid);
    dropDecisionTags.run(r.id);
    dropAreas.run(r.id);
    dropLinks.run(r.id);
    dropRow.run(r.id);
  }
  const top = Number((db.prepare("select coalesce(max(rowid), 0) as n from decisions").get() as { n: number }).n);
  insertRows(db, page.decisions, top, page.bucketCount, vocabulary);
  const word = db.prepare(`insert into vocabulary (word, stem, own_rows, known_rows) values (?, ?, ?, ?)
    on conflict (word) do update set own_rows = own_rows + excluded.own_rows, known_rows = known_rows + excluded.known_rows`);
  for (const [w, r] of vocabulary) if (r.own !== 0 || r.known !== 0) word.run(w, r.stem, r.own, r.known);
  db.exec("delete from vocabulary where known_rows <= 0");
  db.exec("delete from areas; delete from repositories; delete from repository_areas;");
  insertAreas(db, page.areas, page.repositories);
  const setMeta = db.prepare("insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value");
  for (const [k, v] of Object.entries(headMeta(page, meta.syncedAt, meta.cliVersion))) setMeta.run(k, v);

  // Step 5: the whole copy against the server's ETag, from the stored rows' full hashes (settled detail 39).
  const stored = storedRows(db, page.bucketCount);
  if (stored === null || headEtag(page.workspace, page.connection, page.areas, page.repositories, page.bucketCount, stored.rows) !== page.etag) throw new DeltaMismatch();
  const total = Number((db.prepare("select count(*) as n from decisions").get() as { n: number }).n);
  db.exec("commit");

  // Settled detail 15: present means in the copy and not archived; a row archived before and after is not counted.
  const before = new Map(old.filter((r) => r.status !== "archived").map((r) => [r.id, r.row_hash]));
  const after = new Map(page.decisions.filter((d) => d.status !== "archived").map((d) => [d.id, d.rowHash]));
  let added = 0, updated = 0, removed = 0;
  for (const [id, hash] of after) {
    if (!before.has(id)) added += 1;
    else if (before.get(id) !== hash) updated += 1;
  }
  for (const id of before.keys()) if (!after.has(id)) removed += 1;
  const areasOf = (head: string | null) => {
    try {
      const parts = JSON.parse(head ?? "null") as unknown[] | null;
      return JSON.stringify([parts?.[2] ?? null, parts?.[3] ?? null]);
    } catch {
      return null;
    }
  };
  const areasChanged = areasOf(storedHead) !== JSON.stringify([page.areas, page.repositories]);
  return { added, updated, removed, areasChanged, total };
}

/**
 * The stored rows' hashes and every bucket's hash in index order, from `decisions(id, row_hash, bucket)` as stored (S8.7
 * step 5), or null when a row has no hash or a bucket outside the count, which no copy written from a delta-capable
 * deployment has.
 */
function storedRows(db: Db, count: number): { rows: { id: string; rowHash: string }[]; hashes: string[] } | null {
  const rows: { id: string; rowHash: string }[] = [];
  const buckets: { id: string; rowHash: string }[][] = Array.from({ length: count }, () => []);
  for (const r of db.prepare("select id, row_hash, bucket from decisions").iterate() as Iterable<{ id: string; row_hash: string | null; bucket: number | null }>) {
    if (r.row_hash === null || r.bucket === null || !Number.isInteger(Number(r.bucket)) || Number(r.bucket) < 0 || Number(r.bucket) >= count) return null;
    const row = { id: r.id, rowHash: r.row_hash };
    rows.push(row);
    buckets[Number(r.bucket)].push(row);
  }
  return { rows, hashes: buckets.map((b) => bucketHashing.hash(b)) };
}

export type CopySummary = {
  /** Rows in `decisions`, whatever their status (settled detail 23). */
  decisions: number;
  areas: number;
  /** null when `meta.bound_area_id` is empty. */
  boundAreaId: string | null;
  /** The bound Area's name when it is in `areas`. */
  boundAreaName: string | null;
  /** The size of index.db alone. */
  bytes: number;
  syncedAt: string | null;
  etag: string | null;
  /** GH-912: `meta.bucket_count`, null for a copy written from a deployment that sends none. */
  bucketCount: number | null;
  /** GH-912: `meta.full_synced_at`. */
  fullSyncedAt: string | null;
  /** GH-912: `meta.head`, the workspace, connection, Areas and repositories as last received. */
  head: string | null;
  /** GH-912 settled detail 40: `meta.cli_version`, the CLI that last wrote the copy. */
  cliVersion: string | null;
  /** GH-912 settled detail 42: `meta.unicode_version`, the Unicode version of the Node of the last full download. */
  unicodeVersion: string | null;
};

/** What `status` and `sync` read from a copy, or null when there is no copy: index.db missing, unreadable or of another user_version. */
export async function readCopySummary(dir: string): Promise<CopySummary | null> {
  const file = join(dir, COPY_FILE);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return null;
  const { DatabaseSync } = await import("node:sqlite");
  let db: Db | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const version = (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
    if (version !== COPY_VERSION) return null;
    const count = (table: string) => Number((db!.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n);
    const meta = new Map((db.prepare("select key, value from meta").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    const bound = meta.get("bound_area_id") || null;
    const name = bound ? (db.prepare("select name from areas where id = ?").get(bound) as { name: string } | undefined)?.name ?? null : null;
    const buckets = Number(meta.get("bucket_count"));
    return {
      decisions: count("decisions"), areas: count("areas"), boundAreaId: bound, boundAreaName: name, bytes: info.size, syncedAt: meta.get("synced_at") ?? null, etag: meta.get("etag") ?? null,
      bucketCount: Number.isInteger(buckets) && buckets > 0 ? buckets : null, fullSyncedAt: meta.get("full_synced_at") ?? null, head: meta.get("head") ?? null,
      cliVersion: meta.get("cli_version") ?? null, unicodeVersion: meta.get("unicode_version") ?? null,
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** True when this Node's SQLite can create A6.1's full-text table (A1.5). `ddl` is for the test of the false case. */
export async function fts5Available(ddl: string = DECISION_TEXT): Promise<boolean> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(ddl);
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

// ---- The reader (GH-854): search, show and hooks -------------------------------------------------------

/** One row of `decisions` as the reader returns it. Text columns are null for a row that is not decided. Never its search hints. */
export type CopyDecision = {
  rowid: number;
  id: string;
  ref: string;
  type: string;
  status: string;
  title: string;
  summary: string | null;
  summaryTruncated: boolean;
  rationale: string | null;
  rationaleTruncated: boolean;
  effectiveDate: string | null;
  reviewAt: string | null;
  reviewOpen: boolean;
  /** 0 for a row that is not decided (settled detail 21). */
  revisionNo: number;
  supersededByRef: string | null;
  /** GH-1102: Rules only. True when the Rule is set to load Every session. */
  alwaysInContext: boolean;
};

/** An open local copy, read-only. The caller closes it. */
export type LocalCopy = {
  db: Db;
  workspaceId: string;
  workspaceName: string;
  refPrefix: string;
  syncedAt: string | null;
  /** Area names by lower-cased id. */
  areas: Map<string, string>;
  close(): void;
};

/** The Types whose review date is an end date (`requiresReviewDate` in src/lib/decision-types.ts). */
export const END_DATE_TYPES: readonly string[] = ["exception", "how_to", "fact"];

/**
 * A9.1's in force, for the `decisions` row aliased `d`, with `:today` bound to the UTC date: decided, effective, and
 * not past the end date of a Type that has one.
 */
export const IN_FORCE_SQL = `(d.status = 'decided' and (d.effective_date is null or d.effective_date <= :today)
  and not (d.type in (${END_DATE_TYPES.map((t) => `'${t}'`).join(", ")}) and d.review_at is not null and d.review_at < :today))`;

/** A9.1 for one row, as IN_FORCE_SQL says. */
export function inForce(d: Pick<CopyDecision, "status" | "type" | "effectiveDate" | "reviewAt">, today: string): boolean {
  if (d.status !== "decided") return false;
  if (d.effectiveDate !== null && d.effectiveDate > today) return false;
  return !(END_DATE_TYPES.includes(d.type) && d.reviewAt !== null && d.reviewAt < today);
}

/** The ref comparator of A8.5: `rankWarnings`' with the locale fixed. */
export const compareRefs = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

/** Opens index.db read-only, or resolves null when there is no copy: missing, unreadable, or of another user_version. */
export async function openLocalCopy(dir: string): Promise<LocalCopy | null> {
  const file = join(dir, COPY_FILE);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return null;
  const { DatabaseSync } = await import("node:sqlite");
  let db: Db | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const version = (db.prepare("pragma user_version").get() as { user_version: number }).user_version;
    if (version !== COPY_VERSION) {
      db.close();
      return null;
    }
    const meta = new Map((db.prepare("select key, value from meta").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    const workspaceId = meta.get("workspace_id");
    if (!workspaceId) {
      // A copy without meta was never finished (A5.5).
      db.close();
      return null;
    }
    const areas = new Map((db.prepare("select id, name from areas").all() as { id: string; name: string }[]).map((r) => [r.id.toLowerCase(), r.name]));
    const open = db;
    return {
      db: open,
      workspaceId: workspaceId.toLowerCase(),
      workspaceName: meta.get("workspace_name") ?? "",
      refPrefix: meta.get("ref_prefix") ?? "",
      syncedAt: meta.get("synced_at") ?? null,
      areas,
      close: () => open.close(),
    };
  } catch {
    db?.close();
    return null;
  }
}

type RawDecision = {
  rowid: number; id: string; ref: string; type: string; status: string; title: string; summary: string | null; summary_truncated: number;
  rationale: string | null; rationale_truncated: number; effective_date: string | null; review_at: string | null; review_open: number;
  revision_no: number | null; superseded_by_ref: string | null; always_in_context: number;
};

/** Every column a reader may print. Search hints are in decision_hints, which no reader selects (GH-916, S1.5.1). */
export const DECISION_COLUMNS = `d.rowid as rowid, d.id, d.ref, d.type, d.status, d.title, d.summary, d.summary_truncated, d.rationale,
  d.rationale_truncated, d.effective_date, d.review_at, d.review_open, d.revision_no, d.superseded_by_ref, d.always_in_context`;

/** A `decisions` row selected with DECISION_COLUMNS, typed. */
export function toDecision(r: unknown): CopyDecision {
  const d = r as RawDecision;
  return {
    rowid: Number(d.rowid), id: d.id, ref: d.ref, type: d.type, status: d.status, title: d.title, summary: d.summary,
    summaryTruncated: d.summary_truncated === 1, rationale: d.rationale, rationaleTruncated: d.rationale_truncated === 1,
    effectiveDate: d.effective_date, reviewAt: d.review_at, reviewOpen: d.review_open === 1, revisionNo: d.revision_no ?? 0,
    supersededByRef: d.superseded_by_ref, alwaysInContext: d.always_in_context === 1,
  };
}

/** One row by ref, compared without case, whatever its status. */
export function decisionByRef(copy: LocalCopy, ref: string): CopyDecision | null {
  const row = copy.db.prepare(`select ${DECISION_COLUMNS} from decisions d where upper(d.ref) = upper(?)`).get(ref);
  return row ? toDecision(row) : null;
}

/** Rows by ref, compared without case, in one query. */
export function decisionsByRefs(copy: LocalCopy, refs: string[]): Map<string, CopyDecision> {
  if (refs.length === 0) return new Map();
  const rows = copy.db.prepare(`select ${DECISION_COLUMNS} from decisions d where upper(d.ref) in (select upper(value) from json_each(?))`).all(JSON.stringify(refs));
  return new Map(rows.map((r) => {
    const d = toDecision(r);
    return [d.ref.toUpperCase(), d];
  }));
}

/** The refs a decision's departs_from links name, in ref order (compareRefs). */
export function departsFromRefs(copy: LocalCopy, decisionId: string): string[] {
  const rows = copy.db.prepare("select to_ref from decision_links where from_id = ? and kind = 'departs_from'").all(decisionId) as { to_ref: string }[];
  return rows.map((r) => r.to_ref).sort(compareRefs);
}

/** GH-1139: one decision's Tags in the local copy, sorted. */
export function tagsOf(copy: LocalCopy, decisionId: string): string[] {
  return (copy.db.prepare("select tag from decision_tags where decision_id = ? order by tag").all(decisionId) as { tag: string }[]).map((r) => r.tag);
}

/** The names of a decision's Areas that are in the copy's `areas` table, in name order (settled detail 16). */
export function areaNamesOf(copy: LocalCopy, decisionId: string): string[] {
  const ids = (copy.db.prepare("select area_id from decision_areas where decision_id = ?").all(decisionId) as { area_id: string }[]).map((r) => r.area_id.toLowerCase());
  return areaNames(copy, ids);
}

/** The names of the Areas in `ids` that are in the copy, without duplicates, in name order. */
export function areaNames(copy: LocalCopy, ids: string[]): string[] {
  const names = [...new Set(ids.map((id) => id.toLowerCase()))].flatMap((id) => (copy.areas.has(id) ? [copy.areas.get(id)!] : []));
  return names.sort((a, b) => a.localeCompare(b, "en"));
}

/** GH-990: true when the decision is tagged with at least one of `areaIds` (compared lower-cased, as scopedDecisions does). */
export function decisionInAreas(copy: LocalCopy, decisionId: string, areaIds: string[]): boolean {
  if (areaIds.length === 0) return false;
  const row = copy.db.prepare("select 1 from decision_areas where decision_id = ? and lower(area_id) in (select lower(value) from json_each(?)) limit 1").get(decisionId, JSON.stringify(areaIds));
  return row !== undefined;
}

function rulesQuery(copy: LocalCopy, areaIds: string[], today: string, alwaysInContextOnly: boolean): CopyDecision[] {
  if (areaIds.length === 0) return [];
  const filter = alwaysInContextOnly ? " and d.always_in_context = 1" : "";
  const rows = copy.db.prepare(`select distinct ${DECISION_COLUMNS} from decisions d join decision_areas a on a.decision_id = d.id
    where d.type = 'rule'${filter} and ${IN_FORCE_SQL} and lower(a.area_id) in (select lower(value) from json_each(:areas))`).all({ today, areas: JSON.stringify(areaIds) });
  return rows.map(toDecision).sort((a, b) => compareRefs(a.ref, b.ref));
}

/** The in-force Rules tagged with any of `areaIds`, in ref order (folder-mapped Areas in file hook). */
export function rulesIn(copy: LocalCopy, areaIds: string[], today: string): CopyDecision[] {
  return rulesQuery(copy, areaIds, today, false);
}

/** GH-1102: in-force Rules set to load Every session tagged with any of `areaIds`, in ref order. */
export function sessionRulesIn(copy: LocalCopy, areaIds: string[], today: string): CopyDecision[] {
  return rulesQuery(copy, areaIds, today, true);
}

/** A repository's record in the copy: its status, and its Areas with their globs (null for all files), by position. */
export function repositoryRecord(copy: LocalCopy, id: string): { status: string; areas: { areaId: string; glob: string | null; position: number }[] } | null {
  const row = copy.db.prepare("select status from repositories where lower(id) = lower(?)").get(id) as { status: string } | undefined;
  if (!row) return null;
  const areas = copy.db.prepare("select area_id, glob, position from repository_areas where lower(repository_id) = lower(?) order by position, rowid").all(id) as { area_id: string; glob: string | null; position: number }[];
  return { status: row.status, areas: areas.map((a) => ({ areaId: a.area_id.toLowerCase(), glob: a.glob, position: Number(a.position) })) };
}

/**
 * GH-912 settled detail 34: the copy's own ETag and bucket hashes, from `meta.head` and its stored rows, or null when it
 * has no bucket count or head, or a row without a hash or bucket. A copy whose ETag differs from `meta.etag` is corrupt
 * and is downloaded in full; otherwise `buckets` is what a POST sends, every hash in index order, concatenated (S8.5).
 */
export async function copyHashes(dir: string): Promise<{ etag: string; buckets: string } | null> {
  const { DatabaseSync } = await import("node:sqlite");
  let db: Db | undefined;
  try {
    db = new DatabaseSync(join(dir, COPY_FILE), { readOnly: true });
    const meta = new Map((db.prepare("select key, value from meta where key in ('head', 'bucket_count')").all() as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    const count = Number(meta.get("bucket_count"));
    const head = JSON.parse(meta.get("head") ?? "null") as unknown;
    if (!Array.isArray(head) || head.length !== 4 || !Number.isInteger(count) || count <= 0) return null;
    const stored = storedRows(db, count);
    if (stored === null) return null;
    return { etag: headEtag(head[0], head[1], head[2], head[3], count, stored.rows), buckets: stored.hashes.join("") };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}
