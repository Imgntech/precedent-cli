#!/usr/bin/env node
// GH-1014: bundle `src/vendor.mts` (the one importer of @clack/prompts) into `dist/vendor.mjs`, overwriting what tsc
// emitted, so the published CLI keeps no runtime dependency and the bundled bytes are exactly what pnpm-lock.yaml
// pins. It also writes `dist/THIRD_PARTY_NOTICES.txt`: every bundled package, its version and its licence text.
//
// Both paths are resolved from this script's own folder, so the same script runs in this repository (where it is
// `packages/cli/scripts/`) and in the exported public repository (where `packages/cli` is the root and it is `scripts/`).
import { build } from "esbuild";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, "..");
const ENTRY = join(ROOT, "src", "vendor.mts");
const OUTFILE = join(ROOT, "dist", "vendor.mjs");
const NOTICES = join(ROOT, "dist", "THIRD_PARTY_NOTICES.txt");

/** The package a bundled input file belongs to: the segment after the last `node_modules/`. */
function packageFolderOf(file) {
  const marker = `${sep}node_modules${sep}`;
  const at = file.lastIndexOf(marker);
  if (at < 0) return null;
  const parts = file.slice(at + marker.length).split(sep);
  const name = parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  return { name, dir: file.slice(0, at + marker.length) + name };
}

/** The licence file in `dir`, whatever its case, or null. Read as data, never executed. */
async function licenceIn(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  // The four names the ticket names, ignoring case: `sisteransi` and the two fast-* packages ship `license`.
  const wanted = new Set(["LICENSE", "LICENSE.MD", "LICENCE", "LICENSE.TXT"]);
  const found = names.find((name) => wanted.has(name.toUpperCase()));
  return found ? join(dir, found) : null;
}

/** The bundled packages, in dependency order: a depth-first walk of the metafile's import graph from the entry. */
function packagesInOrder(metafile, entryKey) {
  const inputs = metafile.inputs;
  const known = new Map();
  for (const file of Object.keys(inputs)) {
    const pkg = packageFolderOf(resolve(ROOT, file));
    if (pkg) known.set(file, pkg);
  }
  const order = [];
  const seenPackages = new Set();
  const visited = new Set();
  const walk = (file) => {
    if (visited.has(file)) return;
    visited.add(file);
    const pkg = known.get(file);
    if (pkg && !seenPackages.has(pkg.name)) {
      seenPackages.add(pkg.name);
      order.push(pkg);
    }
    for (const dependency of inputs[file]?.imports ?? []) {
      if (!dependency.external && inputs[dependency.path]) walk(dependency.path);
    }
  };
  walk(entryKey);
  return order;
}

const result = await build({
  entryPoints: [ENTRY],
  outfile: OUTFILE,
  absWorkingDir: ROOT,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  minify: false,
  legalComments: "inline",
  metafile: true,
});

const entryKey = Object.keys(result.metafile.inputs).find((file) => resolve(ROOT, file) === ENTRY);
const packages = packagesInOrder(result.metafile, entryKey);

const parts = [];
for (const pkg of packages) {
  const manifest = JSON.parse(await readFile(join(pkg.dir, "package.json"), "utf8"));
  const licence = await licenceIn(pkg.dir);
  if (!licence) {
    process.stderr.write(`bundle-vendor: ${pkg.name} has no licence file in ${pkg.dir}\n`);
    process.exit(1);
  }
  const text = await readFile(licence, "utf8");
  parts.push(`${pkg.name} ${manifest.version}\n${"-".repeat(64)}\n${text.trimEnd()}\n`);
}

await mkdir(dirname(NOTICES), { recursive: true });
await writeFile(NOTICES, `${parts.join("\n")}\n`);
