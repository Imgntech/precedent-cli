// GH-1005 item 4: the smallest reader for an npm package tarball. The CLI has no dependencies, so it reads the gzip
// stream itself and unpacks the `package/` tree. Every entry must stay inside the destination: a name with a `..`
// segment or no `package/` prefix is refused, so a hostile tarball cannot write outside the CLI's own folder.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { CLI_TARBALL_MAX_UNCOMPRESSED_BYTES } from "./limits.mjs";

export class TarError extends Error {}

const BLOCK = 512;

/** One NUL-terminated string field of a tar header. */
function field(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? raw.length : end).toString("utf8");
}

/**
 * The path inside the destination for one entry, or null for the archive's own `package/` folder. Refused on every
 * platform (GH-1005 security 11): a backslash, a drive letter or a leading slash, a `..` or `.` segment, or a name
 * without the `package/` prefix, so a hostile tarball cannot write outside the destination even on Windows.
 */
function entryPath(name: string): string | null {
  const clean = name.replace(/^\.\//, "");
  if (clean.includes("\\")) throw new TarError(`unsafe path in tarball: ${name}`);
  if (clean.startsWith("/") || /^[a-zA-Z]:/.test(clean)) throw new TarError(`unsafe path in tarball: ${name}`);
  if (clean === "package" || clean === "package/") return null;
  if (!clean.startsWith("package/")) return null;
  const rel = clean.slice("package/".length);
  if (!rel) return null;
  if (rel.startsWith("/") || rel.startsWith("\\")) throw new TarError(`unsafe path in tarball: ${name}`);
  if (rel.split("/").some((segment) => segment === ".." || segment === ".")) throw new TarError(`unsafe path in tarball: ${name}`);
  return rel;
}

/** Unpacks `bytes` (a gzipped tar) under `dest`, returning the paths written, relative to `dest`. */
export async function unpackTarball(bytes: Buffer, dest: string, maxUncompressedBytes: number = CLI_TARBALL_MAX_UNCOMPRESSED_BYTES): Promise<string[]> {
  let tar: Buffer;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: maxUncompressedBytes });
  } catch {
    throw new TarError("the tarball is not a gzipped archive, or it expands beyond the size Precedent allows");
  }
  const written: string[] = [];
  for (let at = 0; at + BLOCK <= tar.length; ) {
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new TarError("bad entry size");
    const kind = String.fromCharCode(header[156] ?? 48);
    const prefix = field(header, 345, 155);
    const name = prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100);
    const rel = entryPath(name);
    const body = at + BLOCK;
    if (rel && (kind === "0" || kind === "\0" || kind === "")) {
      await mkdir(dirname(join(dest, rel)), { recursive: true, mode: 0o700 });
      await writeFile(join(dest, rel), tar.subarray(body, body + size));
      written.push(rel);
    } else if (rel && kind === "5") {
      await mkdir(join(dest, rel), { recursive: true, mode: 0o700 });
    }
    at = body + Math.ceil(size / BLOCK) * BLOCK;
  }
  if (written.length === 0) throw new TarError("the tarball held no files");
  return written;
}
