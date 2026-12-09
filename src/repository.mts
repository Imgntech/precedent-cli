// From a working folder to the repository's Areas (A7, with GH-854 settled details 14, 31 and 38): find .precedent.json
// walking up, validate it, find the profile it names, open that profile's local copy and work out the Areas. The state
// of the working folder is worked out here once, and hooks, status, search, show and sync all use it.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { profileKey, type Profile } from "./credentials.mjs";
import { compileGlob, type GlobMatcher } from "./glob.mjs";
import { PROJECT_FILE_MAX_BYTES } from "./limits.mjs";
import { openLocalCopy, repositoryRecord, type LocalCopy } from "./local-copy.mjs";
import { profileDir } from "./paths.mjs";
import { parseProjectFile, type ProjectFile } from "./project-file.mjs";

export const PROJECT_FILE = ".precedent.json";

export type RepositoryState = "none" | "invalid" | "no_profile" | "refused" | "no_copy" | "pending" | "not_found" | "bound_elsewhere" | "ok";

/** A folder the repository follows: its glob, compiled, and its Area, which is in the local copy. */
export type Folder = { glob: string; areaId: string; areaName: string; position: number; match: GlobMatcher };

export type Repository = {
  state: RepositoryState;
  /** The real path of the folder that holds .precedent.json, or null for `none`. */
  root: string | null;
  version: 2 | 3 | null;
  /** For `invalid`: the first field that is wrong. */
  invalidPath: string | null;
  file: ProjectFile | null;
  /** The profile the file names, when this computer has one, refused or not. */
  profile: Profile | null;
  profileDir: string | null;
  /** A version 3 file's repository id, lower-cased. */
  repositoryId: string | null;
  /** The profile's open local copy, in every state from `pending` on. The caller closes it. */
  copy: LocalCopy | null;
  /** Areas followed for all files that are in the copy, in name order (settled detail 38). Lower-cased ids. */
  areasForAllFiles: { id: string; name: string }[];
  /** Folders whose Area is in the copy: a version 2 file's paths in file order, a version 3 record's by position. */
  folders: Folder[];
  /** Distinct Areas the file or the record names that are not in the copy. */
  droppedAreas: number;
  /** The repository Areas: the Areas for all files, then the folders' Areas, without duplicates. */
  areaIds: string[];
};

const EMPTY: Omit<Repository, "state"> = {
  root: null, version: null, invalidPath: null, file: null, profile: null, profileDir: null, repositoryId: null, copy: null,
  areasForAllFiles: [], folders: [], droppedAreas: 0, areaIds: [],
};

/**
 * The real path of `path` (settled detail 31): for a path that does not exist yet, the real path of its nearest
 * existing parent with the rest joined back on, so `/var` and `/private/var` on macOS compare equal.
 */
export async function realPath(path: string): Promise<string> {
  let dir = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(dir), ...rest);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return join(dir, ...rest);
      rest.unshift(basename(dir));
      dir = parent;
    }
  }
}

type Found = { kind: "none" } | { kind: "file"; root: string; text: string } | { kind: "invalid"; root: string };

// O_NOFOLLOW and O_NONBLOCK are POSIX only; on Windows they are undefined and the open follows the usual rules.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Reads `<dir>/.precedent.json` without following a link and without blocking on a FIFO, then checks on the open handle
 * that it is a regular file of at most PROJECT_FILE_MAX_BYTES (settled details 31 and 38). Null when there is none.
 */
async function readProjectFile(dir: string): Promise<Found | null> {
  let handle;
  try {
    handle = await open(join(dir, PROJECT_FILE), OPEN_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // ELOOP is a link; anything else that exists but cannot be read is not a file Precedent can use either.
    return { kind: "invalid", root: dir };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > PROJECT_FILE_MAX_BYTES) return { kind: "invalid", root: dir };
    const buffer = Buffer.alloc(PROJECT_FILE_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > PROJECT_FILE_MAX_BYTES) return { kind: "invalid", root: dir };
    return { kind: "file", root: dir, text: buffer.subarray(0, bytesRead).toString("utf8") };
  } catch {
    return { kind: "invalid", root: dir };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * A7.1: walking up from `cwd`, the first folder with .precedent.json. A folder holding `.git` and no .precedent.json
 * ends the walk with none, so a file above a repository is never used.
 */
export async function findProjectFile(cwd: string): Promise<Found> {
  let dir = await realPath(cwd);
  for (;;) {
    const found = await readProjectFile(dir);
    if (found) return found;
    if (await lstat(join(dir, ".git")).then(() => true, () => false)) return { kind: "none" };
    const parent = dirname(dir);
    if (parent === dir) return { kind: "none" };
    dir = parent;
  }
}

const execFileAsync = promisify(execFile);

/**
 * GH-1015 item 2: the repository root a project-scope install goes to. The folder holding the `.precedent.json` that
 * `findProjectFile` finds, when there is one; otherwise `git rev-parse --show-toplevel` run in `cwd` (`execFile`, no
 * shell, a 2-second timeout, `git` from PATH); otherwise null, which also covers git missing or failing. The git output
 * is used only as a folder path, checked to exist and be a directory before it is returned.
 */
export async function projectRoot(cwd: string): Promise<string | null> {
  const found = await findProjectFile(cwd);
  if (found.kind === "file") return found.root;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 2_000, windowsHide: true });
    const root = stdout.trim();
    if (!root) return null;
    if (!(await stat(root).then((info) => info.isDirectory(), () => false))) return null;
    return await realPath(root);
  } catch {
    return null;
  }
}

/** The origin of a file's deployment address, or null when it has none (A3.2). The one origin helper for files. */
export function originOf(deployment: string): string | null {
  try {
    const origin = new URL(deployment).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * The working folder's state and Areas (settled detail 14). `cwd` null means none (settled detail 37: a hook's stdin
 * without an absolute cwd). `profiles` is every profile in credentials.json, refused ones included.
 */
export async function resolveRepository(cwd: string | null, profiles: Profile[], cache: string): Promise<Repository> {
  if (cwd === null || !isAbsolute(cwd)) return { ...EMPTY, state: "none" };
  const found = await findProjectFile(cwd);
  if (found.kind === "none") return { ...EMPTY, state: "none" };
  if (found.kind === "invalid") return { ...EMPTY, state: "invalid", root: found.root, invalidPath: "body" };
  const checked = parseProjectFile(found.text);
  if (!checked.ok) return { ...EMPTY, state: "invalid", root: found.root, invalidPath: checked.path };
  const file = checked.file;
  const base = { ...EMPTY, root: found.root, version: file.version, file, repositoryId: file.version === 3 ? file.repositoryId.toLowerCase() : null };

  // A file naming another deployment or workspace finds no profile, so a credential only ever serves its own (A15).
  const origin = originOf(file.deployment);
  const profile = origin ? profiles.find((p) => p.key === profileKey(origin, file.workspaceId)) : undefined;
  if (!profile) return { ...base, state: "no_profile" };
  const dir = profileDir(cache, profile.deployment, profile.workspaceId);
  const withProfile = { ...base, profile, profileDir: dir };
  if (profile.refusedAt !== null) return { ...withProfile, state: "refused" };

  const copy = await openLocalCopy(dir);
  if (!copy) return { ...withProfile, state: "no_copy" };
  if (copy.workspaceId !== file.workspaceId.toLowerCase()) {
    copy.close();
    return { ...withProfile, state: "no_copy" };
  }
  const opened = { ...withProfile, copy };

  let allFiles: string[];
  let folderRows: { glob: string; areaId: string; position: number }[];
  if (file.version === 3) {
    const record = repositoryRecord(copy, file.repositoryId);
    if (!record) return { ...opened, state: "pending" };
    if (record.status === "not_found" || record.status === "bound_elsewhere") return { ...opened, state: record.status };
    allFiles = record.areas.filter((a) => a.glob === null).map((a) => a.areaId);
    folderRows = record.areas.flatMap((a) => (a.glob === null ? [] : [{ glob: a.glob, areaId: a.areaId, position: a.position }]));
  } else {
    allFiles = file.checkAreaIds.map((id) => id.toLowerCase());
    folderRows = (file.paths ?? []).map((p, position) => ({ glob: p.glob, areaId: p.areaId.toLowerCase(), position }));
  }

  const dropped = new Set<string>();
  const known = (id: string) => {
    if (copy.areas.has(id)) return true;
    dropped.add(id);
    return false;
  };
  const areasForAllFiles = [...new Set(allFiles)].filter(known).map((id) => ({ id, name: copy.areas.get(id)! })).sort((a, b) => a.name.localeCompare(b.name, "en"));
  const folders = folderRows.filter((f) => known(f.areaId)).map((f) => ({ ...f, areaName: copy.areas.get(f.areaId)!, match: compileGlob(f.glob) }));
  const areaIds = [...new Set([...areasForAllFiles.map((a) => a.id), ...folders.map((f) => f.areaId)])];
  return { ...opened, state: "ok", areasForAllFiles, folders, droppedAreas: dropped.size, areaIds };
}

/**
 * `file` (absolute) as a path relative to the repository root with `/` separators, or null when it is outside the root.
 * Both are real paths (settled detail 31), so `root` must already be one.
 */
export async function relativeToRoot(root: string, file: string): Promise<string | null> {
  const rel = relative(root, await realPath(file));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return sep === "\\" ? rel.split(sep).join("/") : rel;
}
