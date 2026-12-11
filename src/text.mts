// The tokeniser (A8.1), one function for the stems the local copy stores and for the terms a query searches, so both
// sides always agree. Nothing here leaves the machine.
import { QUERY_MAX_CHARS, QUERY_MAX_TERMS } from "./limits.mjs";

/**
 * The 30 words of STOP in src/lib/embeddings.ts, in its order, then A8.1's fixed list (GH-860 settled detail 4).
 * tests/cli-local-copy.test.ts reads the server's file and fails when the first 30 differ.
 */
export const STOP_WORDS: readonly string[] = [
  ..."a an and are as at be by for from has have in is it its of on or that the this to was were will with we our not".split(" "),
  ..."i me my you your he she they them their there here what which who whom when where why how do does did done doing can could should would may might must shall into onto over under about than then also just only very more most some any all each every no yes if so but such use using used make makes made need needs want wants please let lets get gets got add adds added change changes changed new file files code thing things way like".split(" "),
];

const STOP = new Set(STOP_WORDS);

/** The suffix rule of `stem` in src/lib/embeddings.ts: one trailing suffix is removed. */
export const STEM_SUFFIX = /(ing|ed|es|s|ly|tion|ment)$/;

/** Steps 4 to 6 of A8.1 for one `[a-z0-9]+` word: its stem, or null when the word is dropped. */
function stemOf(word: string): string | null {
  if (word.length < 2 || /^[0-9]{7,}$/.test(word) || STOP.has(word)) return null;
  return word.replace(STEM_SUFFIX, "") || null;
}

/**
 * Steps 2 to 6 of A8.1, in order, with every repeat kept: each token's word (normalised, before stemming) and stem.
 * The whole text is normalised at once; queryWords gives the same tokens with their places in the text.
 */
export function indexWords(text: string): { word: string; stem: string }[] {
  const out: { word: string; stem: string }[] = [];
  for (const word of text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/[^a-z0-9]+/)) {
    const stem = stemOf(word);
    if (stem) out.push({ word, stem });
  }
  return out;
}

/** Steps 2 to 6 of A8.1, in order, with every repeat kept. A token whose stem is empty is dropped. */
export function tokens(text: string): string[] {
  return indexWords(text).map((w) => w.stem);
}

export type QueryWord = { word: string; stem: string; start: number; end: number };

const MARK = /^\p{M}$/u;

/**
 * A8.1 steps 2 to 6 as `tokens` runs them, keeping for each token its word, its stem, and where it came from in `text`
 * (GH-911 settled details 5 and 17): `start` and `end` are UTF-16 indexes, `end` exclusive, found by normalising one code
 * point at a time, which gives the same tokens as normalising the whole text because NFKD decomposes each code point on
 * its own and every mark it could reorder is removed. `end` also covers the combining marks that directly follow the
 * token, so the span keeps a decomposed accent. An ASCII code point normalises to itself, lower-cased.
 */
export function queryWords(text: string): QueryWord[] {
  const out: QueryWord[] = [];
  let word = "";
  let start = 0;
  let end = 0;
  const flush = () => {
    const stem = word ? stemOf(word) : null;
    if (stem) out.push({ word, stem, start, end });
    word = "";
  };
  for (let i = 0; i < text.length;) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      const c = code >= 65 && code <= 90 ? code + 32 : code;
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
        if (!word) start = i;
        word += String.fromCharCode(c);
        end = i + 1;
      } else flush();
      i += 1;
      continue;
    }
    const width = text.codePointAt(i)! > 0xffff ? 2 : 1;
    const point = text.slice(i, i + width);
    const normal = point.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    if (normal === "") {
      // A mark is removed, and does not split a token.
      if (word && MARK.test(point)) end = i + width;
    }
    for (const ch of normal) {
      if (/[a-z0-9]/.test(ch)) {
        if (!word) start = i;
        word += ch;
        end = i + width;
      } else flush();
    }
    i += width;
  }
  flush();
  return out;
}

/** A decision ref with the workspace's ref prefix, such as AR-041 (A8.7). A new RegExp each call, for matchAll. */
export function refPattern(prefix: string): RegExp {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9])${escaped}-\\d+(?![A-Za-z0-9])`, "giu");
}

/** The stems stored for one field of a decision: the whole text, in order, with repeats (settled detail 4). */
export function indexTerms(text: string): string[] {
  return tokens(text);
}

/** Step 7 for a query: the first QUERY_MAX_CHARS characters, then distinct stems in order of first appearance, at most QUERY_MAX_TERMS. */
export function queryTerms(text: string, maxTerms: number = QUERY_MAX_TERMS): string[] {
  return [...new Set(tokens(text.slice(0, QUERY_MAX_CHARS)))].slice(0, maxTerms);
}

/** GH-1082: structural directory names and file extensions dropped when turning file paths into search terms. */
export const PATH_NOISE_WORDS: ReadonlySet<string> = new Set([
  "src", "lib", "app", "pkg", "packages", "dist", "build", "out",
  "test", "tests", "spec", "specs", "e2e",
  "index", "main", "mod", "util", "utils", "helper", "helpers",
  "common", "shared", "types", "type", "page", "route", "layout", "components",
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "json", "md", "mdx", "yml", "yaml", "toml", "css", "scss", "html", "sql",
  "py", "go", "rs", "rb", "java", "kt", "swift", "sh",
]);

/**
 * GH-1082: turns repository-relative file paths into a local search query. Splits camelCase/PascalCase boundaries,
 * strips noise words, stop words, single-character segments and digits-only segments, deduplicates in order of first
 * appearance, and caps at QUERY_MAX_TERMS. Returns "" when no meaningful tokens remain.
 */
export function pathSearchText(relPaths: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of relPaths) {
    const split = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase();
    for (const tok of split.split(/[^a-z0-9]+/)) {
      if (tok.length < 2 || /^[0-9]+$/.test(tok) || PATH_NOISE_WORDS.has(tok) || STOP.has(tok) || seen.has(tok)) continue;
      seen.add(tok);
      out.push(tok);
      if (out.length >= QUERY_MAX_TERMS) return out.join(" ");
    }
  }
  return out.join(" ");
}
