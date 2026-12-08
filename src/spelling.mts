// GH-911: a word that no decision in the local copy has is searched as the closest word one does have, when exactly
// one is close enough (#909 S1.5.6, made exact for the CLI in S6.4 and the ticket's settled details 6, 7, 16 and 17).
// It reads only the copy's `vocabulary` table: nothing leaves the machine, and a searched word is always a word from a
// decision's own text in the copy, which holds only what the person can see.
import * as LIMITS from "./limits.mjs";
import { QUERY_MAX_CHARS, type Limits } from "./limits.mjs";
import type { LocalCopy } from "./local-copy.mjs";
import { STOP_WORDS, queryWords, refPattern } from "./text.mjs";

/** One corrected word: as the person typed it, and the vocabulary word searched instead (normalised, lower case). */
export type Correction = { typed: string; searched: string };

/**
 * The optimal string alignment distance (an adjacent transposition counts as one edit, and no part is edited twice),
 * or max + 1 as soon as it must exceed max. Compared by UTF-16 code unit; every word the CLI compares is [a-z0-9].
 */
export function osaDistance(a: string, b: string, max: number): number {
  const over = max + 1;
  if (Math.abs(a.length - b.length) > max) return over;
  if (a === b) return 0;
  const n = b.length;
  let before = new Array<number>(n + 1).fill(0);
  let previous = Array.from({ length: n + 1 }, (_, j) => j);
  let current = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    let rowMin = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1);
      let d = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ai === bj ? 0 : 1));
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) d = Math.min(d, before[j - 2] + 1);
      current[j] = d;
      if (d < rowMin) rowMin = d;
    }
    // No later row can be smaller than this row's smallest cell, transpositions included.
    if (rowMin > max) return over;
    [before, previous, current] = [previous, current, before];
  }
  return previous[n] > max ? over : previous[n];
}

export type QueryToken = { word: string; stem: string; original: string; correctable: boolean };

/** GH-919: the endings that make another form of a word. Not the stemmer's suffixes (STEM_SUFFIX), which stay as they are. */
export const FORM_SUFFIXES: readonly string[] = ["ing", "ed", "es", "s", "ly", "tion", "ment", "y"];

/** The suffixes that begin with a vowel, before which English drops a final `e` (make, making). */
const VOWEL_SUFFIXES = new Set(["ing", "ed", "es"]);
/** The suffixes that begin with a consonant, before which English keeps a final `e` (complete, completely). */
const CONSONANT_SUFFIXES = new Set(["ly", "ment"]);
/** The endings step 2 adds to a word without its final `e` (approv + ed, nois + y). */
const STEP2_SUFFIXES = new Set(["ing", "ed", "es", "y"]);
/** The suffixes whose root may not end in a single `s` (`alertsed`, `confirmstion`): English adds none of them to a plural. */
const NOT_AFTER_S = new Set(["ing", "ed", "es", "ment", "tion"]);

/** Each string once, first copy kept, without the word itself and without strings under 3 characters. */
const keep = (word: string, list: string[]) => [...new Set(list)].filter((f) => f !== word && f.length >= 3);
const singleS = (s: string) => s.endsWith("s") && !s.endsWith("ss");
const singleE = (s: string) => s.endsWith("e") && !s.endsWith("ee");

/** Whether step 3 adds the bare root `r` after the suffix `x`. */
function bareRoot(x: string, r: string): boolean {
  if (VOWEL_SUFFIXES.has(x) && singleE(r)) return false;
  if (NOT_AFTER_S.has(x) && singleS(r)) return false;
  if ((x === "ed" || x === "es") && /[^aeiou]y$/.test(r)) return false;
  return !((x === "ment" || x === "tion") && /(ed|ing)$/.test(r));
}

/** Whether step 3 adds the root with an `e` added back, `r + "e"`, after the suffix `x`. */
function rootWithE(x: string, r: string): boolean {
  return !CONSONANT_SUFFIXES.has(x) && x !== "s" && x !== "tion" && !(x === "ing" && r.endsWith("e"));
}

/** Both lists of GH-919 for one word, built in one pass over wordForms' steps. */
function formLists(word: string): { forms: string[]; stopForms: string[] } {
  const forms: string[] = [];
  const stopForms: string[] = [];
  for (const x of FORM_SUFFIXES) {
    if ((x === "s" && word.endsWith("s")) || x === "y" || (singleS(word) && VOWEL_SUFFIXES.has(x))) continue;
    forms.push(word + x);
  }
  if (word.endsWith("e")) {
    const bare = word.slice(0, -1);
    for (const x of FORM_SUFFIXES) if (STEP2_SUFFIXES.has(x)) forms.push(bare + x);
  }
  for (const x of FORM_SUFFIXES) {
    if (!word.endsWith(x) || word.length <= x.length) continue;
    const root = word.slice(0, -x.length);
    if ((x === "s" && root.endsWith("s")) || (x === "y" && word.endsWith("ly"))) continue;
    if (bareRoot(x, root)) forms.push(root);
    if (rootWithE(x, root)) {
      forms.push(`${root}e`);
      stopForms.push(`${root}e`);
    }
  }
  return { forms: keep(word, forms), stopForms: keep(word, stopForms) };
}

/**
 * GH-919 (option Q, settled details 9 to 13): the other forms of a normalised word, in the order below, each once,
 * never the word itself, none under 3 characters. The order is part of the contract: tests/helpers/form-vectors.ts
 * pins whole lists, and the server (#917) must give the same ones. Each exception keeps a misspelling that main
 * corrects corrected; the examples are rows of the regression table in tests/cli-spelling.test.ts.
 * 1. The word plus each suffix in FORM_SUFFIXES order, except: `s` after a final `s` (`postgress`); `y`
 *    (`repositor`); and `ing`, `ed` or `es` after a single final `s` (`releas` + `ed`).
 * 2. For a word ending in `e`, the word without that `e` plus `ing`, `ed`, `es` or `y`, in that order (`approve` gives
 *    `approved`). Not the bare word (`deploye`), and no `s`, `ly`, `ment` or `tion`, which English adds to the whole
 *    word (`accese`, `directe`).
 * 3. For each suffix in order that the word ends with and is longer than, with `r` the word without it: skip an `s`
 *    that leaves a final `s`, and a `y` when the word ends in `ly` (`localy`). Then add `r`, except:
 *    - after `ing`, `ed` or `es` when `r` ends in one `e` but not `ee` (`makeing`, settled detail 9);
 *    - after `ing`, `ed`, `es`, `ment` or `tion` when `r` ends in a single `s` (`alertsed`, `confirmstion`);
 *    - after `ed` or `es` when `r` ends in a consonant and `y` (`applyed`);
 *    - after `ment` or `tion` when `r` ends in `ed` or `ing` (`agreedment`).
 *    Then add `r + "e"`, except after `ly` or `ment` (`statment`, settled detail 10), after `s` (`featurs`), after
 *    `tion` (`integrattion`), and after `ing` when `r` already ends in `e` (`agreing`).
 * No other step adds an `e`, so a dropped final `e` (`databas`, `servic`) stays a misspelling. Without a list of English
 * words some misspellings stay known, such as `aboves` (like `readings`) and `accepte` (like `approve`); settled detail
 * 13 accepts them.
 */
export function wordForms(word: string): string[] {
  return formLists(word).forms;
}

/**
 * GH-919 (option Q): the forms that may match a stop word: only step 3's `r + "e"` strings, with wordForms' filter. So
 * `changing` is known through `change`, while `geting` (whose form `get` is a stop word) and `makeing` are not.
 */
export function stopWordForms(word: string): string[] {
  return formLists(word).stopForms;
}

const STOP = new Set(STOP_WORDS);

const QUOTES = new Set(['"', "“", "”"]);

/**
 * The query's tokens (A8.1 on its first QUERY_MAX_CHARS characters, as queryTerms cuts it), each with its word, its
 * stem, `original` (its exact span as typed) and whether it may be corrected (settled detail 6). Not correctable: a
 * token with any character inside quotation marks (each `"`, `“` or `”` toggles; an unpaired last mark runs to the
 * end), every token of a whitespace-separated word that starts with `-`, a token that overlaps a decision ref with
 * `refPrefix` (none when it is empty), a word holding a digit or shorter than TYPO_MIN_LENGTH, and (GH-919 rule 1) a
 * camelCase token: one whose span, with its combining marks removed, has a lower-case letter directly before a capital.
 */
export function correctableWords(query: string, refPrefix: string, limits: Limits = LIMITS): QueryToken[] {
  const text = query.slice(0, QUERY_MAX_CHARS);
  const quoted = new Uint8Array(text.length);
  let inside = false;
  for (let i = 0; i < text.length; i++) {
    if (QUOTES.has(text[i])) inside = !inside;
    else if (inside) quoted[i] = 1;
  }
  const blocked: [number, number][] = [];
  for (const m of text.matchAll(/\S+/gu)) if (m[0].startsWith("-")) blocked.push([m.index, m.index + m[0].length]);
  if (refPrefix) for (const m of text.matchAll(refPattern(refPrefix))) blocked.push([m.index, m.index + m[0].length]);
  return queryWords(text).map((t) => {
    let correctable = t.word.length >= limits.TYPO_MIN_LENGTH && !/[0-9]/.test(t.word) && !blocked.some(([s, e]) => t.start < e && s < t.end);
    for (let i = t.start; correctable && i < t.end; i++) if (quoted[i]) correctable = false;
    const original = text.slice(t.start, t.end);
    if (correctable && /\p{Ll}\p{Lu}/u.test(original.normalize("NFKD").replace(/\p{M}/gu, ""))) correctable = false;
    return { word: t.word, stem: t.stem, original, correctable };
  });
}

type Candidate = { word: string; stem: string; own_rows: number; distance: number };

/**
 * The query's stems with each correctable word that no row of the copy has replaced by the closest target, and the
 * corrections made, in the order typed (S6.4, settled details 6, 7, 16 and 17). `words` has one entry per token; the
 * caller de-duplicates the stems and caps them as queryTerms does. Only tokens whose stem is among the first
 * QUERY_MAX_TERMS distinct stems are looked at. A repeated word takes its first copy's outcome and adds no entry. With
 * TYPO_MAX_CORRECTIONS 0 no SQL runs.
 */
export function correctQuery(copy: LocalCopy, query: string, limits: Limits): { words: { stem: string; corrected: boolean }[]; corrections: Correction[] } {
  const tokens = correctableWords(query, copy.refPrefix, limits);
  const words = tokens.map((t) => ({ stem: t.stem, corrected: false }));
  const corrections: Correction[] = [];
  if (limits.TYPO_MAX_CORRECTIONS <= 0) return { words, corrections };

  const window = new Set<string>();
  for (const t of tokens) {
    if (window.size >= limits.QUERY_MAX_TERMS) break;
    window.add(t.stem);
  }
  let lookups: Lookups | null = null;
  const outcome = new Map<string, Candidate | null>();
  tokens.forEach((t, i) => {
    if (!t.correctable || !window.has(t.stem)) return;
    let chosen: Candidate | null | undefined = outcome.get(t.word);
    if (chosen === undefined) {
      if (corrections.length >= limits.TYPO_MAX_CORRECTIONS) return;
      lookups ??= {
        knownWord: copy.db.prepare("select 1 from vocabulary where word = ? and known_rows > 0"),
        knownStem: copy.db.prepare("select 1 from vocabulary where stem = ? and known_rows > 0"),
        knownForm: copy.db.prepare("select 1 from vocabulary where word in (select value from json_each(?)) and known_rows > 0 limit 1"),
        band: copy.db.prepare("select word, stem, own_rows from vocabulary where substr(word, 1, 1) = :first and length(word) between :min and :max and own_rows > 0"),
      };
      chosen = choose(lookups, t, limits);
      outcome.set(t.word, chosen);
      if (chosen) corrections.push({ typed: t.original, searched: chosen.word });
    }
    if (chosen) words[i] = { stem: chosen.stem, corrected: true };
  });
  return { words, corrections };
}

type Statement = ReturnType<LocalCopy["db"]["prepare"]>;
type Lookups = { knownWord: Statement; knownStem: Statement; knownForm: Statement; band: Statement };

/**
 * The target for one unknown word, or null: S6.4 rules 2 to 4 with settled detail 7's order. GH-919 rule 2 (option Q):
 * a word is known too, so not corrected, when one of its stopWordForms is a stop word or one of its wordForms is a known
 * vocabulary word.
 */
function choose(s: Lookups, t: QueryToken, limits: Limits): Candidate | null {
  if (s.knownWord.get(t.word) || s.knownStem.get(t.stem)) return null;
  if (stopWordForms(t.word).some((f) => STOP.has(f)) || s.knownForm.get(JSON.stringify(wordForms(t.word)))) return null;
  const d = t.word.length >= limits.TYPO_TWO_EDIT_MIN_LENGTH ? 2 : 1;
  const rows = s.band.all({ first: t.word[0], min: t.word.length - d, max: t.word.length + d }) as Omit<Candidate, "distance">[];
  const candidates = rows.map((r) => ({ word: r.word, stem: r.stem, own_rows: Number(r.own_rows), distance: osaDistance(t.word, r.word, d) }))
    .filter((c) => c.distance <= d)
    .sort((a, b) => a.distance - b.distance || b.own_rows - a.own_rows || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
  const [first] = candidates;
  if (!first) return null;
  // Two different stems tied on distance and rows: no correction.
  if (candidates.some((c) => c.distance === first.distance && c.own_rows === first.own_rows && c.stem !== first.stem)) return null;
  return first;
}
