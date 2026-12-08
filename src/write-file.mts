// GH-1002: the one writer for files Precedent owns, used for the skill it installs. The private helpers in
// `hooks-install.mts` follow symlinks (they resolve a realpath and rename onto the resolved target), so they cannot
// refuse one; this writer never follows the target's final link, and refuses anything that is not a plain file.
//
// It is deliberately narrow: it writes one complete file, or it writes nothing. A caller that already has a recorded
// hash passes it, so a file edited since Precedent wrote it is refused rather than overwritten.
import { createHash, randomBytes } from "node:crypto";
import { lstat, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { TEMP_NAME_TRIES } from "./limits.mjs";

export const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

export type WriteRefusal = "symlink" | "directory" | "other" | "parent" | "changed";
export type WriteResult = { ok: true; sha256: string } | { ok: false; refusal: WriteRefusal };

export type WriteOptions = {
  /**
   * When the target exists, its current bytes must hash to this, or the write is refused (`changed`). Without it, an
   * existing target that differs from `bytes` is refused too, so a raced-in file is never overwritten silently.
   */
  expectedHash?: string;
};

/** A new, complete file at `<path>.<pid>.<8 hex>.tmp`, mode 0o600, fsynced. A name that is taken is replaced by another. */
async function writeTemporary(path: string, data: Buffer): Promise<string> {
  for (let tries = 1; ; tries += 1) {
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const handle = await open(tmp, "wx", 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      return tmp;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || tries >= TEMP_NAME_TRIES) throw err;
    }
  }
}

/**
 * Writes `bytes` over `path`, or writes nothing. The target's final component must not be a link or a folder, but a
 * symlinked parent folder is allowed and written through (settled detail: a linked `~/.claude` is ordinary). Resolves
 * with the SHA-256 hex of the bytes written.
 */
export async function writeFileAtomic(path: string, bytes: Buffer | string, options: WriteOptions = {}): Promise<WriteResult> {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "utf8");
  const parent = await stat(dirname(path)).catch(() => null);
  if (!parent || !parent.isDirectory()) return { ok: false, refusal: "parent" };

  let info = null;
  try {
    info = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (info) {
    if (info.isSymbolicLink()) return { ok: false, refusal: "symlink" };
    if (info.isDirectory()) return { ok: false, refusal: "directory" };
    if (!info.isFile()) return { ok: false, refusal: "other" };
    const current = sha256(await readFile(path));
    if (options.expectedHash !== undefined) {
      if (current !== options.expectedHash) return { ok: false, refusal: "changed" };
    } else if (current !== sha256(data)) {
      return { ok: false, refusal: "changed" };
    }
  }

  const tmp = await writeTemporary(path, data);
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  return { ok: true, sha256: sha256(data) };
}
