// The text the three hook moments add to an assistant's context (A10.4 to A10.7), as pure functions over what the
// caller read: no file, clock or database here. Every cap counts UTF-16 code units of the final text.
import { C24_FOR, C42, C42_MORE, C43, C44, C45, C46, C46_HIDDEN, C47, C48, C49, C50, C52, C53, C54, C56, C57, C58, C65, C65_DETAIL, C65_RULE, C65_RULE_DETAIL, C114, THIS_FOLDER, TYPE_NAME, clean } from "./copy.mjs";
import { dateInWords } from "./dates.mjs";
import { HEADER_MAX_FOLDERS } from "./limits.mjs";
import type { LocalWarning } from "./warnings.mjs";

/** A ref a hook may print (settled detail 32): anything else is never printed by a hook. */
export const HOOK_REF = /^[A-Za-z0-9]+-[0-9]+$/;
/** A glob a hook or status prints as it stands (settled detail 32); any other is printed as "this folder". */
const PRINTABLE_GLOB = /^[A-Za-z0-9._/*?[\]{},!@+-]{1,80}$/;

export const printableGlob = (glob: string) => (PRINTABLE_GLOB.test(glob) ? glob : THIS_FOLDER);

/** A decision as a hook prints it. `detail` is an optional inline summary/rationale for prompt and file matches (GH-1083). */
export type Line = { ref: string; type: string; title: string; detail?: string | null };

/**
 * GH-1083: picks one concise inline detail for a matched decision (summary preferred, rationale fallback, skipping
 * values that duplicate the title ignoring case and trailing periods), cut at a code-point boundary to at most `max`
 * UTF-16 code units. GH-1118: `{ rationale: false }` never uses the rationale, for a session-start Rule line.
 */
export function detailOf(d: { title: string; summary: string | null; rationale: string | null }, max: number, opts: { rationale?: boolean } = {}): string | null {
  const norm = (s: string) => clean(s).trim().replace(/\.+$/, "").trim().toLowerCase();
  const titleNorm = norm(d.title);
  const summary = d.summary ? clean(d.summary).trim() : "";
  const rationale = opts.rationale === false ? "" : d.rationale ? clean(d.rationale).trim() : "";
  let candidate = "";
  if (summary && norm(summary) !== titleNorm) candidate = summary;
  else if (rationale && norm(rationale) !== titleNorm) candidate = rationale;
  else return null;
  if (candidate.length <= max) return candidate;
  let cut = "";
  for (const ch of candidate) {
    if (cut.length + ch.length > max - 1) break;
    cut += ch;
  }
  return `${cut.trimEnd()}…`;
}

/**
 * GH-1118: the inline detail of a session-start Rule line: the summary only, never the rationale, so a Rule with an
 * empty summary (or one that repeats the title) prints its title alone. Prompt and file match lines use `detailOf`.
 */
export const sessionDetailOf = (d: { title: string; summary: string | null }, max: number): string | null => detailOf({ title: d.title, summary: d.summary, rationale: null }, max, { rationale: false });

/** C-65 under a Rules heading, with an optional inline detail line for session-start Rules (GH-1102). */
export const ruleLine = (d: Line) => (d.detail ? C65_RULE_DETAIL(d.ref, d.title, d.detail) : C65_RULE(d.ref, d.title));
/** C-65 everywhere else, with an inline detail line when present (GH-1083). */
export const decisionLine = (d: Line) => (d.detail ? C65_DETAIL(d.ref, TYPE_NAME(d.type), d.title, d.detail) : C65(d.ref, TYPE_NAME(d.type), d.title));

/**
 * The bracket of C-42 and the folder parts of C-24: the Areas for all files (already in name order) joined with ", ",
 * then one part per folder, joined with "; ". `maxFolders` names at most that many folders, then "and <k> more folders".
 */
export function followsText(allFiles: string[], folders: { areaName: string; glob: string }[], maxFolders = Infinity): string {
  const named = folders.slice(0, maxFolders).map((f) => C24_FOR(f.areaName, printableGlob(f.glob)));
  const more = folders.length > maxFolders ? [C42_MORE(folders.length - maxFolders)] : [];
  return [...(allFiles.length ? [allFiles.join(", ")] : []), ...named, ...more].join("; ");
}

/** C-42 for the repository, with the last sync date. */
export function sessionHeader(allFiles: string[], folders: { areaName: string; glob: string }[], syncedOn: string): string {
  return C42(followsText(allFiles, folders, HEADER_MAX_FOLDERS), dateInWords(syncedOn));
}

/** One warning line, C-44 to C-47. Refs a hook may not print are left out of the lists. */
export function warningLine(w: LocalWarning): string {
  const refs = (list: string[]) => list.filter((r) => HOOK_REF.test(r));
  switch (w.kind) {
    case "expired_exception": {
      const waived = refs(w.departsFrom);
      return C44(w.ref, dateInWords(w.date), w.title, waived.join(", "), waived.length);
    }
    case "expiring_exception":
      return C45(w.ref, dateInWords(w.date), w.title);
    case "superseded_referenced": {
      const dependents = refs(w.dependents);
      return w.successor !== null && HOOK_REF.test(w.successor)
        ? C46(w.ref, w.title, w.successor, dependents.join(", "), dependents.length)
        : C46_HIDDEN(w.ref, w.title, dependents.join(", "), dependents.length);
    }
    case "review_overdue":
      return C47(w.ref, TYPE_NAME(w.type), w.title, dateInWords(w.date));
  }
}

/**
 * One part of a block. `lines` are added one by one; when one does not fit, the part stops and `overflow` names the
 * exact number left, plus `hidden`, the ones the caller already left out (A10.4's capping).
 */
export type Part = { head: string | null; lines: string[]; overflow: ((count: number) => string) | null; hidden: number };

/**
 * Fits `parts` between `header` and `closing`, which are always kept, joined by `sep`, within `max` characters. Before
 * each line it keeps room for the closing, this part's overflow line and the smallest form (head and overflow line) of
 * every later part that has one, so every overflow line that is needed fits and its count is exact. Resolves with the
 * text and the number of lines of each part included, or null when the header and closing alone do not fit.
 */
export function fitParts(parts: Part[], o: { header: string | null; closing: string | null; sep: string; max: number }): { text: string; counts: number[] } | null {
  const render = (blocks: string[]) => [...(o.header === null ? [] : [o.header]), ...blocks, ...(o.closing === null ? [] : [o.closing])].join(o.sep);
  if (render([]).length > o.max) return null;
  const join = (p: Part, lines: string[], extra: string | null) => [p.head, ...lines, extra].filter((x): x is string => x !== null).join("\n");
  const smallest = (p: Part) => join(p, [], p.overflow!(p.lines.length + p.hidden));
  const blocks: string[] = [];
  const counts: number[] = [];
  parts.forEach((p, i) => {
    counts[i] = 0;
    if (p.lines.length === 0 && p.hidden === 0) return;
    const later = parts.slice(i + 1).filter((q) => q.overflow && q.lines.length + q.hidden > 0).map(smallest);
    const fits = (text: string) => render([...blocks, text, ...later]).length <= o.max;
    const left = (taken: number) => p.lines.length - taken + p.hidden;
    const overflowFor = (taken: number) => (p.overflow && left(taken) > 0 ? p.overflow(left(taken)) : null);
    let taken = 0;
    while (taken < p.lines.length && fits(join(p, p.lines.slice(0, taken + 1), overflowFor(taken + 1)))) taken += 1;
    const lines = p.lines.slice(0, taken);
    const extra = overflowFor(taken);
    if (lines.length === 0 && extra === null) return;
    const text = join(p, lines, extra);
    if (!fits(text)) return;
    blocks.push(text);
    counts[i] = taken;
  });
  return { text: render(blocks), counts };
}

export type SessionBlockInput = {
  header: string;
  closing: string;
  /** C-59, C-60 and C-61 lines not yet shown, in that order. */
  notices: string[];
  /** The ranked warnings and how many HOOK_WARNING_LIMIT left out; null when the block shows no warnings. */
  warnings: { list: LocalWarning[]; omitted: number } | null;
  /** In-force Rules of the Areas for all files that are not in `shown`, in ref order, and how many there are in all. */
  rules: { unshown: Line[]; total: number };
  max: number;
};

export type SessionBlock = { text: string; notices: number; rules: Line[] } | null;

/** The session block (A10.4): header, notices, warnings, Rules for every file, closing. */
export function sessionBlock(input: SessionBlockInput): SessionBlock {
  const parts: Part[] = [
    { head: null, lines: input.notices, overflow: null, hidden: 0 },
    input.warnings ? { head: C43, lines: input.warnings.list.map(warningLine), overflow: C48, hidden: input.warnings.omitted } : { head: null, lines: [], overflow: null, hidden: 0 },
    // C-52 only when no Rule applies to every file; when every one was shown earlier in this session, the part is left out.
    input.rules.total === 0
      ? { head: null, lines: [C52], overflow: null, hidden: 0 }
      : { head: C49, lines: input.rules.unshown.map(ruleLine), overflow: C50, hidden: 0 },
  ];
  const fitted = fitParts(parts, { header: input.header, closing: input.closing, sep: "\n\n", max: input.max });
  if (!fitted) return null;
  return { text: fitted.text, notices: fitted.counts[0], rules: input.rules.total === 0 ? [] : input.rules.unshown.slice(0, fitted.counts[2]) };
}

/** Settled detail 20: a second session moment after the block was shown: header, the Rules not yet shown, closing. */
export function rulesOnlyBlock(input: Pick<SessionBlockInput, "header" | "closing" | "max"> & { unshown: Line[] }): SessionBlock {
  if (input.unshown.length === 0) return null;
  const fitted = fitParts([{ head: C49, lines: input.unshown.map(ruleLine), overflow: C50, hidden: 0 }], { header: input.header, closing: input.closing, sep: "\n\n", max: input.max });
  if (!fitted || fitted.counts[0] === 0) return null;
  return { text: fitted.text, notices: 0, rules: input.unshown.slice(0, fitted.counts[0]) };
}

export type PromptPartInput = {
  named: Line[];
  /** C-55 lines, already worded, with the decision each one records. */
  superseded: { text: string; id: string }[];
  matches: Line[];
  /** C-56's items (C56_ITEM), printed only beside at least one new match (settled detail 22). */
  shownEarlier: string[];
  max: number;
};

export type PromptPart = { text: string; named: Line[]; superseded: { text: string; id: string }[]; matches: Line[] };

/**
 * The prompt's own part (A10.5 step 3, settled detail 38): named lines under C-54, superseded lines, new matches under
 * C-53, then C-56, with no empty line inside. Over `max`, whole lines are dropped from the end: C-56 and the matches
 * first, then the superseded lines, then the named lines. Empty text when nothing is left.
 */
export function promptPart(input: PromptPartInput): PromptPart {
  const named = [...input.named];
  const superseded = [...input.superseded];
  const matches = [...input.matches];
  let earlier = input.shownEarlier.length > 0;
  const render = () => [
    ...(named.length ? [C54, ...named.map(decisionLine)] : []),
    ...superseded.map((s) => s.text),
    ...(matches.length ? [C53, ...matches.map(decisionLine)] : []),
    ...(matches.length && earlier ? [C56(input.shownEarlier.join(", "))] : []),
  ].join("\n");
  while (render().length > input.max) {
    if (matches.length && earlier) earlier = false;
    else if (matches.length) matches.pop();
    else if (superseded.length) superseded.pop();
    else named.pop();
  }
  return { text: render(), named, superseded, matches };
}

export type FileArea = { glob: string; areaName: string; unshown: Line[] };

/** The file moment's text (A10.6; GH-1082 adds optional pathMatches after folder-Area sections). */
export function fileText(areas: FileArea[], max: number, pathMatches: Line[] = []): { text: string; shown: Line[] } {
  const parts: Part[] = areas.map((a) => ({ head: C57(printableGlob(a.glob), a.areaName), lines: a.unshown.map(ruleLine), overflow: (k: number) => C58(k, a.areaName), hidden: 0 }));
  if (pathMatches.length > 0) parts.push({ head: C114, lines: pathMatches.map(decisionLine), overflow: null, hidden: 0 });
  const fitted = fitParts(parts, { header: null, closing: null, sep: "\n", max });
  if (!fitted) return { text: "", shown: [] };
  const areaShown = areas.flatMap((a, i) => a.unshown.slice(0, fitted.counts[i]));
  const pathShown = pathMatches.length > 0 ? pathMatches.slice(0, fitted.counts[areas.length]) : [];
  return { text: fitted.text, shown: [...areaShown, ...pathShown] };
}
