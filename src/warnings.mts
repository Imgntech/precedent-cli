// Local warnings (A9.2): the recorded facts warningFacts (src/lib/services/agent-warnings.ts) finds on the server,
// computed from the local copy for the repository's Areas. Dates are computed live, so an expiry that passes after the
// last sync is still caught. tests/cli-index-db.test.ts gives both the same workspace and requires the same
// (kind, ref) set.
import * as LIMITS from "./limits.mjs";
import type { Limits } from "./limits.mjs";
import { DECISION_COLUMNS, IN_FORCE_SQL, compareRefs, toDecision, type LocalCopy } from "./local-copy.mjs";

export type LocalWarning =
  | { kind: "expired_exception"; ref: string; title: string; type: string; date: string; departsFrom: string[] }
  | { kind: "expiring_exception"; ref: string; title: string; type: string; date: string; days: number; departsFrom: string[] }
  | {
      kind: "superseded_referenced";
      ref: string;
      title: string;
      /** The successor's ref, or null when it cannot be seen. */
      successor: string | null;
      /** In-force decisions in the repository Areas that still depend on it, in ref order. */
      dependents: string[];
    }
  | { kind: "review_overdue"; ref: string; title: string; type: string; date: string; days: number };

export type WarningKind = LocalWarning["kind"];

/** `ORDER` in src/lib/agent-warnings.ts. */
const ORDER: Record<WarningKind, number> = { expired_exception: 0, superseded_referenced: 1, review_overdue: 2, expiring_exception: 3 };

const DAY_MS = 86_400_000;
const dayMs = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const addDays = (iso: string, days: number) => new Date(dayMs(iso) + days * DAY_MS).toISOString().slice(0, 10);
/** Whole days from `from` to `to`, both ISO dates. */
const daysBetween = (from: string, to: string) => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);

const TAGGED = "exists (select 1 from decision_areas a where a.decision_id = d.id and lower(a.area_id) in (select lower(value) from json_each(:areas)))";

/** Every warning for the repository Areas, unranked and uncapped: the set the parity test compares. */
export function allLocalWarnings(copy: LocalCopy, areaIds: string[], today: string, limits: Pick<Limits, "EXPIRING_WARNING_DAYS"> = LIMITS): LocalWarning[] {
  if (areaIds.length === 0) return [];
  const areas = JSON.stringify(areaIds);
  const out: LocalWarning[] = [];
  const departs = copy.db.prepare("select to_ref from decision_links where from_id = ? and kind = 'departs_from'");

  // Dated facts: decided rows in the Areas whose review date is within the expiring window or has passed.
  const dated = copy.db.prepare(`select ${DECISION_COLUMNS} from decisions d where d.status = 'decided' and d.review_at is not null
    and d.review_at <= :until and ${TAGGED}`).all({ until: addDays(today, limits.EXPIRING_WARNING_DAYS), areas }).map(toDecision);
  for (const d of dated) {
    const date = d.reviewAt!;
    if (d.type === "exception") {
      const departsFrom = (departs.all(d.id) as { to_ref: string }[]).map((r) => r.to_ref).sort(compareRefs);
      if (date < today) out.push({ kind: "expired_exception", ref: d.ref, title: d.title, type: d.type, date, departsFrom });
      else out.push({ kind: "expiring_exception", ref: d.ref, title: d.title, type: d.type, date, days: daysBetween(today, date), departsFrom });
    } else if (d.type !== "how_to" && d.type !== "fact" && date < today && d.reviewOpen) {
      out.push({ kind: "review_overdue", ref: d.ref, title: d.title, type: d.type, date, days: daysBetween(date, today) });
    }
  }

  // Superseded rows that an in-force decided row in the Areas still lists in dependsOn.
  const links = copy.db.prepare(`select s.ref as ref, s.title as title, s.superseded_by_ref as successor, d.ref as dependent
    from decisions d join decision_links l on l.from_id = d.id and l.kind = 'depends_on'
    join decisions s on s.ref = l.to_ref and s.status = 'superseded'
    where ${IN_FORCE_SQL} and ${TAGGED}`).all({ today, areas }) as { ref: string; title: string; successor: string | null; dependent: string }[];
  const superseded = new Map<string, { title: string; successor: string | null; dependents: Set<string> }>();
  for (const l of links) {
    const entry = superseded.get(l.ref) ?? { title: l.title, successor: l.successor, dependents: new Set<string>() };
    entry.dependents.add(l.dependent);
    superseded.set(l.ref, entry);
  }
  for (const [ref, s] of superseded) out.push({ kind: "superseded_referenced", ref, title: s.title, successor: s.successor, dependents: [...s.dependents].sort(compareRefs) });
  return out;
}

/** Most serious first, then by ref; one per (kind, ref); at most HOOK_WARNING_LIMIT, with the rest counted (A9.2). */
export function rankLocalWarnings(list: LocalWarning[], limits: Pick<Limits, "HOOK_WARNING_LIMIT"> = LIMITS): { warnings: LocalWarning[]; omitted: number } {
  const seen = new Set<string>();
  const ranked = [...list]
    .sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || compareRefs(a.ref, b.ref))
    .filter((w) => {
      const key = `${w.kind}:${w.ref}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return { warnings: ranked.slice(0, limits.HOOK_WARNING_LIMIT), omitted: Math.max(0, ranked.length - limits.HOOK_WARNING_LIMIT) };
}

/** The ranked, capped warnings for the repository Areas. */
export function localWarnings(copy: LocalCopy, areaIds: string[], today: string, limits: Pick<Limits, "EXPIRING_WARNING_DAYS" | "HOOK_WARNING_LIMIT"> = LIMITS): { warnings: LocalWarning[]; omitted: number } {
  return rankLocalWarnings(allLocalWarnings(copy, areaIds, today, limits), limits);
}
