/**
 * GH-858: the pages `GET /api/cli/index` sends (A2.5 of the GH-851 design), and the validator the CLI runs on each
 * one before it writes anything to the local copy. No dependencies beyond node:crypto: the server imports only the
 * types, and the CLI's build must not reach outside its package. `src/lib/cli-index-etag.ts` holds the server's copy of
 * the constants and of GH-912's hashes (S8.3); `tests/cli-index-format.test.ts` keeps them equal.
 */
import { createHash } from "node:crypto";

export const INDEX_FORMAT = 1;
export const PAGE_SIZE = 1000;
/** The server cuts a summary and a rationale to these lengths, in UTF-16 code units, and sends at most this many link refs. */
export const SUMMARY_LIMIT = 1000;
export const RATIONALE_LIMIT = 500;
export const LINK_LIMIT = 50;
/** GH-912 (S8.3, S8.5). Parity: CLI_DELTA_MAX_ROWS, CLI_BUCKETS_MIN, CLI_BUCKETS_MAX, CLI_ROWS_PER_BUCKET in src/lib/cli-index-etag.ts. */
export const DELTA_MAX_ROWS = 1000;
export const BUCKETS_MIN = 64;
export const BUCKETS_MAX = 4096;
export const ROWS_PER_BUCKET = 8;
/**
 * GH-915 (S3.2): a decided row's search hints are at most SEARCH_HINTS_ITEMS items whose lengths, in UTF-16 code units,
 * sum to at most SEARCH_HINTS_CHARS, each 1 to SEARCH_HINT_LENGTH characters matching SEARCH_HINT_PATTERN. Parity:
 * CLI_INDEX_SEARCH_HINTS_ITEMS, CLI_INDEX_SEARCH_HINTS_CHARS, CLI_INDEX_SEARCH_HINT_LENGTH and
 * CLI_INDEX_SEARCH_HINT_PATTERN in src/lib/cli-index-etag.ts.
 */
export const SEARCH_HINTS_ITEMS = 37;
export const SEARCH_HINTS_CHARS = 800;
export const SEARCH_HINT_LENGTH = 100;
export const SEARCH_HINT_PATTERN = /^[a-z0-9 ._/'?,-]+$/;
/**
 * GH-1139: how many Tags a decided row may carry, how long each may be, and what each looks like. Parity:
 * CLI_INDEX_TAGS_MAX, CLI_INDEX_TAG_MAX_LENGTH and CLI_INDEX_TAG_PATTERN in src/lib/cli-index-etag.ts, which are the
 * service's DECISION_TAGS_MAX, DECISION_TAG_MAX_LENGTH and DECISION_TAG_PATTERN (src/lib/tags.ts).
 */
export const TAGS_MAX = 10;
export const TAG_MAX_LENGTH = 40;
export const TAG_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,38}[a-z0-9])?$/;

/**
 * The decision Types a page may carry. The union is derived from this list, so the validator and the types cannot
 * drift; the server assigns its own Type column to it, so tsc refuses a server Type missing here, and
 * tests/cli-index-format.test.ts checks the list against DECISION_TYPE_KEYS in src/lib/decision-types.ts.
 */
export const DECISION_TYPE_KEYS = ["choice", "rule", "exception", "how_to", "fact", "lesson", "term"] as const;
export type DecisionTypeKey = (typeof DECISION_TYPE_KEYS)[number];

export type CliIndexPage = {
  format: 1;
  /** 43 base64url characters, the ETag header without its quotes. */
  etag: string;
  /** ISO 8601. Not covered by the etag. */
  generatedAt: string;
  workspace: { id: string; slug: string; name: string; refPrefix: string };
  connection: { boundAreaId: string | null };
  /** `next` is the cursor for the following page. */
  page: { offset: number; limit: 1000; total: number; next: string | null };
  /** GH-912: cliBucketCount(page.total). An older deployment sends none, and then no row has a rowHash. */
  bucketCount?: number;
  /** First page only, null on later pages. */
  areas: CliArea[] | null;
  /** First page only, null on later pages. */
  repositories: CliRepository[] | null;
  /** Rows offset to offset + limit - 1 of the snapshot, ordered by id. */
  decisions: CliDecision[];
};

export type CliArea = { id: string; name: string; restricted: boolean };

export type CliDecided = {
  id: string;
  ref: string;
  type: DecisionTypeKey;
  status: "decided";
  title: string;
  summary: string;
  summaryTruncated: boolean;
  rationale: string | null;
  rationaleTruncated: boolean;
  /** Visible active Areas only, sorted. */
  areaIds: string[];
  effectiveDate: string | null;
  reviewAt: string | null;
  reviewOpen: boolean;
  revisionNo: number;
  /** Refs, sorted with the ref comparator, at most 50. */
  dependsOn: string[];
  /** Refs, sorted with the ref comparator, at most 50. */
  departsFrom: string[];
  /**
   * GH-915: the search hints of the current revision, in stored order, before rowHash. An older deployment sends none;
   * read a missing key as []. Never shown or printed (S1.5.1).
   */
  searchHints?: string[];
  /**
   * GH-1102: Rules only. When true, the CLI session hook loads this Rule automatically at session start. An older
   * deployment sends none; read a missing key as false.
   */
  alwaysInContext?: boolean;
  /**
   * GH-1139: the decision's Tags, sorted and distinct, at most TAGS_MAX of at most TAG_MAX_LENGTH matching TAG_PATTERN.
   * Sent before rowHash, so a Tag edit on the server changes the row's hash and a delta sync ships it. An older
   * deployment sends none; read a missing key as [].
   */
  tags?: string[];
  /** GH-912: rowHash of the row, its last key. An older deployment sends none. */
  rowHash?: string;
};

export type CliGone = {
  id: string;
  ref: string;
  type: DecisionTypeKey;
  status: "superseded" | "reversed" | "archived";
  title: string;
  supersededByRef: string | null;
  /** GH-912: rowHash of the row, its last key. An older deployment sends none. */
  rowHash?: string;
};

export type CliDecision = CliDecided | CliGone;

/** GH-912 (S8.5): the rows of the buckets that differ, answered to `POST /api/cli/index`. */
export type CliDeltaPage = {
  kind: "delta";
  format: 1;
  etag: string;
  generatedAt: string;
  workspace: CliIndexPage["workspace"];
  connection: CliIndexPage["connection"];
  bucketCount: number;
  /** Always in full: small, and Area renames live here. */
  areas: CliArea[];
  repositories: CliRepository[];
  /** Ascending, each below bucketCount. */
  changedBuckets: number[];
  /** Every row of those buckets, ordered by id, each with its rowHash. */
  decisions: (CliDecision & { rowHash: string })[];
};

/** GH-912 (S8.5): the copy must be downloaded in full. */
export type CliDeltaFull = { kind: "full"; format: 1; etag: string; reason: "bucket_count" | "too_many" };

export type CliRepository = {
  id: string;
  status: "ok" | "not_found" | "bound_elsewhere";
  areaIds: string[];
  folders: { glob: string; areaId: string; position: number }[];
};

/** A field of a page is missing or wrong. `path` names it, for example `decisions[3].title`. */
export class ValidationError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`Invalid ${path}`);
    this.name = "ValidationError";
    this.path = path;
  }
}

/** The page is in a format this CLI does not read. `format` is the value found. */
export class FormatError extends Error {
  readonly format: unknown;
  constructor(format: unknown) {
    super(`Unsupported local copy format ${String(format)}`);
    this.name = "FormatError";
    this.format = format;
  }
}

/** The server's uuid (Zod's), as SERVER_UUID in actions/check-decisions/index.mjs. */
const SERVER_UUID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const ETAG = /^[A-Za-z0-9_-]{43}$/;
/** Settled detail 39: 22 characters. */
const ROW_HASH = /^[A-Za-z0-9_-]{22}$/;
const FULL_REASONS: readonly string[] = ["bucket_count", "too_many"];
/** A2.2: the etag, then a positive multiple of 1,000. */
const CURSOR = /^[A-Za-z0-9_-]{43}:[1-9][0-9]{0,6}000$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const GONE: readonly string[] = ["superseded", "reversed", "archived"];
const REPOSITORY_STATUSES: readonly string[] = ["ok", "not_found", "bound_elsewhere"];

type Obj = Record<string, unknown>;

function fail(path: string): never {
  throw new ValidationError(path);
}

function object(value: unknown, path: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path);
  return value as Obj;
}

function array(value: unknown, path: string, max = Infinity): unknown[] {
  if (!Array.isArray(value) || value.length > max) fail(path);
  return value;
}

function string(value: unknown, path: string, { min = 0, max = Infinity } = {}): string {
  if (typeof value !== "string" || value.length < min || value.length > max) fail(path);
  return value;
}

function nullableString(value: unknown, path: string, max: number) {
  if (value !== null) string(value, path, { max });
}

function boolean(value: unknown, path: string) {
  if (typeof value !== "boolean") fail(path);
}

function integer(value: unknown, path: string, min = -Infinity): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) fail(path);
  return value;
}

function uuid(value: unknown, path: string) {
  if (typeof value !== "string" || !SERVER_UUID.test(value)) fail(path);
}

function uuids(value: unknown, path: string) {
  array(value, path).forEach((id, i) => uuid(id, `${path}[${i}]`));
}

function date(value: unknown, path: string) {
  if (value !== null && (typeof value !== "string" || !DATE.test(value))) fail(path);
}

function refs(value: unknown, path: string) {
  array(value, path, LINK_LIMIT).forEach((ref, i) => string(ref, `${path}[${i}]`, { min: 1 }));
}

/**
 * GH-915 (S3.2, settled details 4 and 12): an array of at most SEARCH_HINTS_ITEMS, then each item in order, then the sum
 * of their lengths. Only the value is checked; nothing is added to or copied from the row, whose rowHash covers it as
 * received (settled detail 5).
 */
function searchHints(value: unknown, path: string) {
  let sum = 0;
  array(value, path, SEARCH_HINTS_ITEMS).forEach((item, j) => {
    const hint = string(item, `${path}[${j}]`, { min: 1, max: SEARCH_HINT_LENGTH });
    if (!SEARCH_HINT_PATTERN.test(hint)) fail(`${path}[${j}]`);
    sum += hint.length;
  });
  if (sum > SEARCH_HINTS_CHARS) fail(path);
}

/**
 * GH-1139: a decided row's Tags: at most TAGS_MAX, each 1 to TAG_MAX_LENGTH matching TAG_PATTERN, distinct and in
 * ascending order as the server sends them. The local copy's primary key is (decision_id, tag), so a duplicate would
 * fail the write rather than the read; nothing is added to or copied from the row, whose rowHash covers it as received.
 */
function tags(value: unknown, path: string) {
  let previous: string | null = null;
  array(value, path, TAGS_MAX).forEach((item, j) => {
    const tag = string(item, `${path}[${j}]`, { min: 1, max: TAG_MAX_LENGTH });
    if (!TAG_PATTERN.test(tag) || (previous !== null && tag <= previous)) fail(`${path}[${j}]`);
    previous = tag;
  });
}

function area(value: unknown, path: string) {
  const a = object(value, path);
  uuid(a.id, `${path}.id`);
  string(a.name, `${path}.name`, { max: 120 });
  boolean(a.restricted, `${path}.restricted`);
}

function repository(value: unknown, path: string) {
  const r = object(value, path);
  uuid(r.id, `${path}.id`);
  if (typeof r.status !== "string" || !REPOSITORY_STATUSES.includes(r.status)) fail(`${path}.status`);
  uuids(r.areaIds, `${path}.areaIds`);
  array(r.folders, `${path}.folders`).forEach((f, i) => {
    const at = `${path}.folders[${i}]`;
    const folder = object(f, at);
    string(folder.glob, `${at}.glob`, { min: 1, max: 200 });
    uuid(folder.areaId, `${at}.areaId`);
    integer(folder.position, `${at}.position`, 0);
  });
}

/**
 * Settled details 8, 14 and 39: a row's rowHash, when it has one (`required` for a page with bucketCount and every
 * delta), must be 22 base64url characters and equal rowHash of the row as received.
 */
function hashOf(d: Obj, path: string, required: boolean) {
  if (d.rowHash === undefined && !required) return;
  if (typeof d.rowHash !== "string" || !ROW_HASH.test(d.rowHash) || rowHash(d) !== d.rowHash) fail(`${path}.rowHash`);
}

function decision(value: unknown, path: string, hashed: boolean) {
  const d = object(value, path);
  if (!hashed && d.rowHash !== undefined) fail(`${path}.rowHash`);
  uuid(d.id, `${path}.id`);
  string(d.ref, `${path}.ref`, { min: 1 });
  if (typeof d.type !== "string" || !(DECISION_TYPE_KEYS as readonly string[]).includes(d.type)) fail(`${path}.type`);
  if (d.status !== "decided" && (typeof d.status !== "string" || !GONE.includes(d.status))) fail(`${path}.status`);
  string(d.title, `${path}.title`, { max: 240 });
  if (d.status !== "decided") {
    nullableString(d.supersededByRef, `${path}.supersededByRef`, Infinity);
    if (hashed) hashOf(d, path, true);
    return;
  }
  string(d.summary, `${path}.summary`, { max: SUMMARY_LIMIT });
  boolean(d.summaryTruncated, `${path}.summaryTruncated`);
  nullableString(d.rationale, `${path}.rationale`, RATIONALE_LIMIT);
  boolean(d.rationaleTruncated, `${path}.rationaleTruncated`);
  uuids(d.areaIds, `${path}.areaIds`);
  date(d.effectiveDate, `${path}.effectiveDate`);
  date(d.reviewAt, `${path}.reviewAt`);
  boolean(d.reviewOpen, `${path}.reviewOpen`);
  integer(d.revisionNo, `${path}.revisionNo`);
  refs(d.dependsOn, `${path}.dependsOn`);
  refs(d.departsFrom, `${path}.departsFrom`);
  // Before hashOf, so a row with wrong hints fails here whether or not its rowHash matches (settled detail 5).
  if (d.searchHints !== undefined) searchHints(d.searchHints, `${path}.searchHints`);
  if (d.alwaysInContext !== undefined) boolean(d.alwaysInContext, `${path}.alwaysInContext`);
  // GH-1139: a row with a wrong Tag fails here too, whether or not its rowHash matches.
  if (d.tags !== undefined) tags(d.tags, `${path}.tags`);
  if (hashed) hashOf(d, path, true);
}

function head(p: Obj) {
  if (typeof p.etag !== "string" || !ETAG.test(p.etag)) fail("etag");
  if (typeof p.generatedAt !== "string" || Number.isNaN(Date.parse(p.generatedAt))) fail("generatedAt");

  const ws = object(p.workspace, "workspace");
  uuid(ws.id, "workspace.id");
  string(ws.slug, "workspace.slug", { min: 1 });
  string(ws.name, "workspace.name", { min: 1 });
  string(ws.refPrefix, "workspace.refPrefix", { min: 1 });

  const connection = object(p.connection, "connection");
  if (connection.boundAreaId !== null) uuid(connection.boundAreaId, "connection.boundAreaId");
}

/**
 * Throws ValidationError on the first field that is wrong, or FormatError for a page in another format. Keys it does
 * not know are ignored. Returns the value itself, typed.
 */
export function validateCliIndexPage(value: unknown): CliIndexPage {
  const p = object(value, "body");
  if (p.format !== INDEX_FORMAT) throw new FormatError(p.format);
  head(p);

  const pg = object(p.page, "page");
  const offset = integer(pg.offset, "page.offset", 0);
  if (offset % PAGE_SIZE !== 0) fail("page.offset");
  if (pg.limit !== PAGE_SIZE) fail("page.limit");
  const total = integer(pg.total, "page.total", 0);
  // Settled detail 14: a page from a deployment with GH-912 has a bucket count, and then every row a hash.
  const hashed = p.bucketCount !== undefined;

  const first = offset === 0;
  if (first) array(p.areas, "areas").forEach((a, i) => area(a, `areas[${i}]`));
  else if (p.areas !== null) fail("areas");
  if (first) array(p.repositories, "repositories").forEach((r, i) => repository(r, `repositories[${i}]`));
  else if (p.repositories !== null) fail("repositories");

  const decisions = array(p.decisions, "decisions", PAGE_SIZE);
  decisions.forEach((d, i) => decision(d, `decisions[${i}]`, hashed));

  const last = offset + decisions.length >= total;
  if (pg.next !== null && (typeof pg.next !== "string" || !CURSOR.test(pg.next))) fail("page.next");
  if ((pg.next === null) !== last) fail("page.next");
  if (hashed && p.bucketCount !== cliBucketCount(total)) fail("bucketCount");

  return value as CliIndexPage;
}

/**
 * GH-912 (S8.5, settled details 8, 26 and 34): an answer to `POST /api/cli/index`. Throws ValidationError on the first
 * field that is wrong, or FormatError for another format. A delta's fields are checked as a first page's, every row must
 * carry its own rowHash and belong to one of `changedBuckets`, which ascend strictly below a valid bucket count. Whether
 * the delta is for this profile, and whether its bucket count is the copy's, is for the caller.
 */
export function validateCliDeltaPage(value: unknown): CliDeltaPage | CliDeltaFull {
  const p = object(value, "body");
  if (p.format !== INDEX_FORMAT) throw new FormatError(p.format);
  if (p.kind === "full") {
    if (typeof p.etag !== "string" || !ETAG.test(p.etag)) fail("etag");
    if (typeof p.reason !== "string" || !FULL_REASONS.includes(p.reason)) fail("reason");
    return value as CliDeltaFull;
  }
  if (p.kind !== "delta") fail("kind");
  head(p);
  const count = integer(p.bucketCount, "bucketCount", BUCKETS_MIN);
  if (count > BUCKETS_MAX || (count & (count - 1)) !== 0) fail("bucketCount");
  array(p.areas, "areas").forEach((a, i) => area(a, `areas[${i}]`));
  array(p.repositories, "repositories").forEach((r, i) => repository(r, `repositories[${i}]`));
  const changed = new Set<number>();
  const ids = new Set<string>();
  let previous = -1;
  array(p.changedBuckets, "changedBuckets").forEach((b, i) => {
    const at = `changedBuckets[${i}]`;
    const bucket = integer(b, at, 0);
    if (bucket <= previous || bucket >= count) fail(at);
    previous = bucket;
    changed.add(bucket);
  });
  array(p.decisions, "decisions", DELTA_MAX_ROWS).forEach((d, i) => {
    decision(d, `decisions[${i}]`, true);
    const id = (d as { id: string }).id.toLowerCase();
    // Settled detail 41: one row once, or the copy's unique id would fail the write.
    if (ids.has(id) || !changed.has(bucketOf(id, count))) fail(`decisions[${i}].id`);
    ids.add(id);
  });
  return value as CliDeltaPage;
}

// ---- GH-912 (S8.3): the hashes, identical to the server's in src/lib/cli-index-etag.ts --------------------

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest();
const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The first 22 base64url characters of the SHA-256 of the row's JSON without its `rowHash` key, as received (settled details 24 and 39). */
export function rowHash(row: object): string {
  const rest: Record<string, unknown> = { ...row };
  delete rest.rowHash;
  return sha256(JSON.stringify(rest)).toString("base64url").slice(0, 22);
}

/** The power of two that gives about ROWS_PER_BUCKET rows a bucket, from BUCKETS_MIN to BUCKETS_MAX. */
export function cliBucketCount(total: number): number {
  const needed = Math.max(1, Math.ceil(total / ROWS_PER_BUCKET));
  let count = 1;
  while (count < needed) count *= 2;
  return Math.min(BUCKETS_MAX, Math.max(BUCKETS_MIN, count));
}

/** The first two bytes of the SHA-256 of the lower-cased id, big-endian, masked to `count`. */
export function bucketOf(id: string, count: number): number {
  return sha256(id.toLowerCase()).readUInt16BE(0) & (count - 1);
}

/** `${id}:${rowHash}\n` for each row in id order, joined. */
const rowLines = (rows: readonly { id: string; rowHash: string }[]) => [...rows].sort((a, b) => byString(a.id, b.id)).map((r) => `${r.id}:${r.rowHash}\n`).join("");

/** The 11-character hash of one bucket's row lines; an empty bucket hashes the empty string. */
export function bucketHash(rows: readonly { id: string; rowHash: string }[]): string {
  return sha256(rowLines(rows)).toString("base64url").slice(0, 11);
}

/**
 * Every bucket hash, here and in the delta builder, is taken through this object, so a test can force two buckets to
 * collide (settled detail 39) and see that the ETag, which hashes the rows themselves, still tells them apart.
 */
export const bucketHashing = { hash: bucketHash };

/** Every bucket's hash, in index order. */
export function bucketHashes(rows: readonly { id: string; rowHash: string }[], count: number): string[] {
  const buckets: { id: string; rowHash: string }[][] = Array.from({ length: count }, () => []);
  for (const r of rows) buckets[bucketOf(r.id, count)].push(r);
  return buckets.map((b) => bucketHashing.hash(b));
}

/** The ETag from a snapshot's parts, as parsed, and every row's full hash (settled detail 39): 43 base64url characters. */
export function headEtag(workspace: unknown, connection: unknown, areas: unknown, repositories: unknown, count: number, rows: readonly { id: string; rowHash: string }[]): string {
  return sha256(JSON.stringify([INDEX_FORMAT, workspace, connection, areas, repositories, count, rowLines(rows)])).toString("base64url");
}

/**
 * Settled detail 26: the ETag of a whole download, from the first page's parts and every row's rowHash, or null when the
 * pages carry no bucketCount (an older deployment, whose ETag the CLI cannot recompute).
 */
export function pagesEtag(pages: readonly CliIndexPage[]): string | null {
  const [first] = pages;
  if (first.bucketCount === undefined) return null;
  const rows = pages.flatMap((p) => p.decisions) as { id: string; rowHash: string }[];
  return headEtag(first.workspace, first.connection, first.areas, first.repositories, first.bucketCount, rows);
}
