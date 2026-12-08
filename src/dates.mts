// Dates a person reads, in words and in UTC: "25 Nov 2026" (A12.5, A13.3). A port of dayInWords in src/lib/format.ts,
// computed by hand so no locale or time zone can change it.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A UTC day in words. A bare ISO date ("2026-11-25") is that day. */
export function dateInWords(value: string | Date): string {
  const d = typeof value === "string" ? new Date(value.length === 10 ? `${value}T00:00:00Z` : value) : value;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
