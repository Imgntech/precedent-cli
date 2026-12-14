// The .precedent.json validator (A7.2): accepts exactly what projectLinkSchema in src/lib/schemas.ts accepts, without
// zod, because the CLI has no dependencies. tests/cli-repository.test.ts runs both over a fixed table of files and
// requires the same answer for each.

export type ProjectFileV2 = {
  version: 2;
  deployment: string;
  workspaceId: string;
  recordAreaId: string;
  checkAreaIds: string[];
  paths?: { glob: string; areaId: string }[];
};
export type ProjectFileV3 = { version: 3; deployment: string; workspaceId: string; repositoryId: string };
export type ProjectFile = ProjectFileV2 | ProjectFileV3;

/** `path` names the first field that is wrong, as index-format.mts writes paths, for example `paths[3].glob`. */
export type ProjectFileCheck = { ok: true; file: ProjectFile } | { ok: false; path: string };

/** Zod's uuid: version digit 1 to 8, variant 8, 9, a or b, or the nil or max UUID (SERVER_UUID in the Action). */
const SERVER_UUID = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
/** PROJECT_CHECK_AREA_LIMIT in src/lib/schemas.ts. GH-1149: ten, up from three. */
const CHECK_AREA_LIMIT = 10;
const PATHS_LIMIT = 50;
const GLOB_LIMIT = 200;

const V2_KEYS = ["version", "deployment", "workspaceId", "recordAreaId", "checkAreaIds", "paths"];
const V3_KEYS = ["version", "deployment", "workspaceId", "repositoryId"];

class Invalid extends Error {
  constructor(readonly path: string) {
    super(path);
  }
}

const fail = (path: string): never => {
  throw new Invalid(path);
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function uuid(v: unknown, path: string): string {
  if (typeof v !== "string" || !SERVER_UUID.test(v)) fail(path);
  return v as string;
}

/** z.url(): a string that `URL.canParse` accepts once trimmed; the value kept is trimmed, without tabs and line breaks. */
function url(v: unknown, path: string): string {
  if (typeof v !== "string") fail(path);
  const trimmed = (v as string).trim();
  if (!URL.canParse(trimmed)) fail(path);
  return trimmed.replace(/[\t\n\r]/g, "");
}

/** Every key the schema names, the only extra keys C-15 may print. */
const SCHEMA_KEYS = new Set([...V2_KEYS, ...V3_KEYS, "glob", "areaId"]);
const PRINTABLE_KEY = /^[A-Za-z0-9_]{1,40}$/;

/**
 * z.object().strict(): any key outside `keys` is refused. The key is named only when it is one of the schema's own,
 * because the path reaches C-15: another key, from an untrusted file, is reported as its parent (`body` or `paths[i]`).
 */
function onlyKeys(v: Record<string, unknown>, keys: string[], at: string) {
  for (const k of Object.keys(v)) {
    if (keys.includes(k)) continue;
    if (SCHEMA_KEYS.has(k) && PRINTABLE_KEY.test(k)) fail(at ? `${at}.${k}` : k);
    fail(at || "body");
  }
}

function v2(v: Record<string, unknown>): ProjectFileV2 {
  const deployment = url(v.deployment, "deployment");
  const workspaceId = uuid(v.workspaceId, "workspaceId");
  const recordAreaId = uuid(v.recordAreaId, "recordAreaId");
  if (!Array.isArray(v.checkAreaIds)) fail("checkAreaIds");
  const ids = (v.checkAreaIds as unknown[]).map((id, i) => uuid(id, `checkAreaIds[${i}]`));
  if (ids.length < 1 || ids.length > CHECK_AREA_LIMIT) fail("checkAreaIds");
  if (new Set(ids.map((id) => id.toLowerCase())).size !== ids.length) fail("checkAreaIds");
  let paths: ProjectFileV2["paths"];
  if (v.paths !== undefined) {
    if (!Array.isArray(v.paths)) fail("paths");
    paths = (v.paths as unknown[]).map((p, i) => {
      const at = `paths[${i}]`;
      if (!isObject(p)) fail(at);
      const entry = p as Record<string, unknown>;
      if (typeof entry.glob !== "string") fail(`${at}.glob`);
      // z.string().trim().min(1).max(200): the limits apply to the trimmed glob, which is the one kept.
      const glob = (entry.glob as string).trim();
      if (glob.length < 1 || glob.length > GLOB_LIMIT) fail(`${at}.glob`);
      const areaId = uuid(entry.areaId, `${at}.areaId`);
      onlyKeys(entry, ["glob", "areaId"], at);
      return { glob, areaId };
    });
    if (paths!.length > PATHS_LIMIT) fail("paths");
  }
  onlyKeys(v, V2_KEYS, "");
  return { version: 2, deployment, workspaceId, recordAreaId, checkAreaIds: ids, ...(paths ? { paths } : {}) };
}

function v3(v: Record<string, unknown>): ProjectFileV3 {
  const deployment = url(v.deployment, "deployment");
  const workspaceId = uuid(v.workspaceId, "workspaceId");
  const repositoryId = uuid(v.repositoryId, "repositoryId");
  onlyKeys(v, V3_KEYS, "");
  return { version: 3, deployment, workspaceId, repositoryId };
}

/** Checks a parsed .precedent.json. `body` is the path for a value that is not an object. */
export function checkProjectFile(value: unknown): ProjectFileCheck {
  try {
    if (!isObject(value)) fail("body");
    const v = value as Record<string, unknown>;
    if (v.version === 2) return { ok: true, file: v2(v) };
    if (v.version === 3) return { ok: true, file: v3(v) };
    return fail("version");
  } catch (err) {
    if (err instanceof Invalid) return { ok: false, path: err.path };
    throw err;
  }
}

/** checkProjectFile for the file's text; text that is not JSON fails at `body`. */
export function parseProjectFile(text: string): ProjectFileCheck {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, path: "body" };
  }
  return checkProjectFile(value);
}
