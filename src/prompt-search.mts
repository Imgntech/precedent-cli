// GH-990: the CLI prompt hook's server search step (POST /api/cli/search). Sends the prompt (cut to
// PROMPT_QUERY_MAX_CHARS UTF-16 code units without splitting a surrogate pair) and the repository's Areas, returns an
// answer promise that never rejects and an abort handle so hooksRun never leaks an open socket.
import { request } from "./http.mjs";

export type PromptSearchMatch = { ref: string; similarity: number };

export type PromptAnswer =
  | { server: "ok"; ms: number; matches: PromptSearchMatch[]; floor: number }
  | { server: "unavailable"; ms: number; unavailable: string }
  | { server: "failed" | "refused" | "rate_limited"; ms: number };

export type PromptSearchOptions = {
  deployment: string;
  accessToken: string;
  cliVersion: string;
  query: string;
  areaIds: string[];
  budgetMs: number;
  timeoutMs: number;
  now: () => number;
  /** Optional clock reading already captured by the caller at step start, avoiding a second clock() read. */
  startedAt?: number;
  fetch?: typeof fetch;
};

export type PromptSearchHandle = {
  answer: Promise<PromptAnswer>;
  abort: () => void;
};

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Short machine word for `unavailable`, keeping log.jsonl free of arbitrary server/proxy text. */
const UNAVAILABLE_CODE = /^[a-z0-9_]{1,32}$/;
/** Upper bound on a POST /api/cli/search response body (at most 40 refs and similarity scores). */
const PROMPT_SEARCH_MAX_BYTES = 65_536;
/** GH-1094: format 2 requests candidate matches down to `candidateFloor` for score-boosted fusion. */
const PROMPT_SEARCH_FORMAT = 2;

/**
 * Cuts a prompt to its first `max` UTF-16 code units without trimming. If the last kept unit is a high surrogate
 * (0xD800 to 0xDBFF), drops it too so no surrogate pair is split (GH-990 Approach step 3).
 */
export function slicePromptQuery(prompt: string, max: number): string {
  if (prompt.length <= max) return prompt;
  let cut = prompt.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut;
}

/** Sends POST /api/cli/search and never rejects. */
export function promptSearch(o: PromptSearchOptions): PromptSearchHandle {
  const controller = new AbortController();
  const start = o.startedAt ?? o.now();
  const url = new URL("/api/cli/search", o.deployment).toString();
  const answer: Promise<PromptAnswer> = request(url, {
    cliVersion: o.cliVersion,
    headers: { Authorization: `Bearer ${o.accessToken}` },
    json: { format: PROMPT_SEARCH_FORMAT, query: o.query, areaIds: o.areaIds, budgetMs: o.budgetMs },
    timeoutMs: o.timeoutMs,
    maxBytes: PROMPT_SEARCH_MAX_BYTES,
    signal: controller.signal,
    fetch: o.fetch,
  }).then(
    (res): PromptAnswer => {
      const ms = Math.round(o.now() - start);
      if (res.status === 401 || res.status === 403) return { server: "refused", ms };
      if (res.status === 429) return { server: "rate_limited", ms };
      if (res.status !== 200 || !isPlainObject(res.json) || res.json.format !== PROMPT_SEARCH_FORMAT) return { server: "failed", ms };
      if (res.json.unavailable !== undefined) {
        return typeof res.json.unavailable === "string" && UNAVAILABLE_CODE.test(res.json.unavailable)
          ? { server: "unavailable", ms, unavailable: res.json.unavailable }
          : { server: "failed", ms };
      }
      if (!Array.isArray(res.json.matches)) return { server: "failed", ms };
      if (typeof res.json.floor !== "number" || !Number.isFinite(res.json.floor)) return { server: "failed", ms };
      if (typeof res.json.candidateFloor !== "number" || !Number.isFinite(res.json.candidateFloor)) return { server: "failed", ms };
      const floor = res.json.floor;
      const matches: PromptSearchMatch[] = [];
      for (const item of res.json.matches) {
        if (!isPlainObject(item) || typeof item.ref !== "string" || typeof item.similarity !== "number" || !Number.isFinite(item.similarity)) {
          return { server: "failed", ms };
        }
        matches.push({ ref: item.ref, similarity: item.similarity });
      }
      return { server: "ok", ms, matches, floor };
    },
    (): PromptAnswer => ({ server: "failed", ms: Math.round(o.now() - start) }),
  );
  return { answer, abort: () => controller.abort() };
}
