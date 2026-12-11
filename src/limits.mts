import type * as Self from "./limits.mjs";

/** These constants as numbers, so the scorer and tests can pass variants (A8.6). */
export type Limits = { readonly [K in keyof typeof Self]: number };

// Every cap, floor, interval and timeout the CLI uses (A8.6, plus the GH-859 and GH-860 timeouts and lock intervals,
// the GH-855 file limits, the GH-911 spelling limits, GH-912's full download interval, GH-916's search hints weight
// and floors, GH-989's refresh-before-sync window, GH-990's prompt search limits, GH-1082's file path matches,
// GH-1083's inline match detail and raised prompt/file caps, and GH-1085's `precedent check` limits).
// Nothing else.

export const SESSION_MAX_CHARS = 9500;        // Claude Code and OpenCode: under Claude Code's 10,000-character hook cap (GH-1071)
export const SESSION_MAX_CHARS_CODEX = 8000;  // Codex: under its default limit of about 2,500 tokens (GH-1071)
export const USAGE_RESERVE_CHARS = 200;       // kept free for "\n\n" and the usage line (GH-1071)
export const PROMPT_MAX_CHARS = 2400;         // GH-1083: room for inline summary/rationale on prompt matches
export const FILE_MAX_CHARS = 1800;           // GH-1083: room for folder Rules and inline path-match details
export const MATCH_DETAIL_MAX_CHARS = 180;    // GH-1083: max inline detail length per matched decision
export const PROMPT_MAX_MATCHES = 3;
export const FILE_PATH_MAX_MATCHES = 3;        // GH-1082: local path-token matches per file event
export const PROMPT_MAX_NAMED = 5;
export const PROMPT_MAX_SHOWN_REFS = 5;
export const PROMPT_REF_LIMIT = 20;          // parity: src/lib/agent-warnings.ts PROMPT_REF_LIMIT
export const QUERY_MAX_CHARS = 4000;
export const PROMPT_QUERY_MAX_CHARS = 4000;    // parity: src/lib/schemas.ts CLI_SEARCH_QUERY_MAX_CHARS (GH-988)
export const QUERY_MAX_TERMS = 32;
export const CANDIDATES = 50;
export const FLOOR_MIN_TERMS = 2;
export const FLOOR_COMMON_SHARE = 0.25;
export const FLOOR_COMMON_MIN_ROWS = 20;
export const HINTS_WEIGHT = 0.5;             // bm25 weight of hint_terms, below rationale's 1.0 (GH-916)
export const FLOOR_HINT_ONLY_MIN_TERMS = 3;  // a match on hints alone covers at least this many eligible terms
export const FLOOR_HINTS_COMMON_SHARE = 0.1; // a term in the hints of more than this share of in-scope rows does not count through hints
export const SEARCH_MAX_RESULTS = 10;        // terminal search
export const CHECK_MAX_MATCHES = 10;         // GH-1085: path-token matches printed by `precedent check`
export const CHECK_MAX_FILES = 200;          // GH-1085: changed git files inspected by `precedent check`
export const TYPO_MIN_LENGTH = 5;            // shorter words are never corrected (GH-911)
export const TYPO_TWO_EDIT_MIN_LENGTH = 9;   // from this length, two edits are allowed
export const TYPO_MAX_CORRECTIONS = 3;       // per query; 0 turns correction off (scorer)
export const HOOK_WARNING_LIMIT = 10;        // parity: src/lib/agent-warnings.ts HOOK_WARNING_LIMIT
export const EXPIRING_WARNING_DAYS = 14;     // parity: src/lib/agent-warnings.ts EXPIRING_WARNING_DAYS
export const HOOK_DEADLINE_MS = 1000;
export const PROMPT_HOOK_DEADLINE_MS = 1500;
export const PROMPT_SEARCH_DEADLINE_MS = 1250;
export const PROMPT_SEARCH_MIN_BUDGET_MS = 100;
export const PROMPT_SEARCH_TOKEN_MARGIN_MS = 30_000;
export const PROMPT_SEARCH_MIN_TERMS = 2;      // GH-1094: short ASCII prompts below this term count skip server search
export const PROMPT_SEARCH_SHORT_MAX_CHARS = 24;
export const PROMPT_SEARCH_KEYWORD_BOOST = 0.1; // GH-1094: boost added to cosine for top own-text keyword match
export const PROMPT_SEARCH_KEYWORD_DECAY = 0.5; // GH-1094: boost / (1 + rank * decay)
export const PROMPT_SEARCH_DROP = 0.15;        // GH-1094: max score drop below the top fused candidate
export const HOOK_TIMEOUT_S = 2;             // written into hook entries
export const SYNC_INTERVAL_MS = 600_000;
export const FULL_SYNC_INTERVAL_MS = 604_800_000; // a copy last downloaded in full longer ago than this (7 days) is downloaded in full again (GH-912)
export const SYNC_COPY_MISSING_MIN_MS = 60_000; // with the copy missing, the least time between two sync starts (GH-911)
export const SYNC_MAX_BACKOFF_MS = 21_600_000;
export const STALE_AFTER_DAYS = 7;
export const SESSION_TTL_DAYS = 7;
export const ANON_SESSION_MS = 7_200_000;
export const LOG_MAX_BYTES = 1_048_576;

export const SIGN_IN_TIMEOUT_MS = 300_000;   // waiting for the browser's callback
export const HTTP_TIMEOUT_MS = 10_000;       // every network call except revocation
export const REVOKE_TIMEOUT_MS = 5_000;
export const LOCK_STALE_MS = 120_000;
export const LOCK_POLL_MS = 200;
export const LOCK_WAIT_MS = 30_000;
export const CREDENTIALS_LOCK_POLL_MS = 50;
export const CREDENTIALS_LOCK_WAIT_MS = 5_000;
export const REASON_MAX_CHARS = 300;        // the longest server reason C-8 and C-20 print

export const SYNC_PAGE_TIMEOUT_MS = 30_000;  // each page request of a sync
export const SYNC_MAX_PAGES = 20;            // 20,000 decisions; a twenty-first page is refused (A2.7)
export const SYNC_DEADLINE_MS = 600_000;     // a sync that has run this long stops before its next page request
export const SYNC_LOCK_STALE_MS = 900_000;   // the sync lock is broken after this, so it outlasts SYNC_DEADLINE_MS
export const REFRESH_MARGIN_MS = 60_000;     // the margin added to SYNC_INTERVAL_MS for REFRESH_BEFORE_SYNC_MS
export const REFRESH_BEFORE_SYNC_MS = SYNC_INTERVAL_MS + REFRESH_MARGIN_MS; // a sync refreshes a token that would expire before the next sync could be due (GH-989)
export const RENAME_RETRIES = 5;             // one try and five retries when Windows holds index.db open
export const RENAME_RETRY_MS = 50;
export const RETRY_AFTER_DEFAULT_S = 60;     // when a 429 or 503 has no Retry-After in whole seconds
export const CREDENTIALS_WRITE_TRIES = 3;    // a sync tries this often to store refreshed tokens before it gives up
export const CLI_INDEX_REPOSITORY_LIMIT = 20;  // parity: src/lib/schemas.ts CLI_INDEX_REPOSITORY_LIMIT; repository ids one sync sends
export const HOOK_STDIN_MAX_BYTES = 1_048_576; // a hook's stdin beyond this is invalid (A10.1)
export const HOOK_PATH_MAX_CHARS = 4096;       // a file moment skips a longer path before matching it against globs
export const PROJECT_FILE_MAX_BYTES = 65_536;  // a larger .precedent.json is not read (A7.1)
export const PATCH_MAX_PATHS = 20;             // paths a Codex apply_patch hook reads (A10.2)
export const HEADER_MAX_FOLDERS = 5;           // folder parts C-42 names before "and <k> more folders"
export const PROJECT_SETTINGS_MAX_BYTES = 1_048_576; // a repository's settings files, read only for older reminders (GH-855 settled detail 41)
export const SETTINGS_WRITE_TRIES = 3;             // hooks on and off: attempts when another program changes the file (settled detail 18)
export const TEMP_NAME_TRIES = 5;                  // hooks on and off: random temporary names tried before giving up on EEXIST
export const GIT_CHECK_TIMEOUT_MS = 2_000;         // GH-1049: the `git check-ignore` behind the project-file commit hint

// GH-1001/GH-1002: the skill bundle `setup`, `upgrade` and `uninstall` fetch from <deployment>/integrations/precedent.
export const BUNDLE_MAX_BYTES = 1_048_576;         // a body beyond this is not read (GH-1002)
export const BUNDLE_TIMEOUT_MS = 20_000;           // the bundle download timeout (GH-1002)
export const CLIENT_TIMEOUT_MS = 30_000;           // a client command (`claude`/`codex`) is killed after this (GH-1002 ruling 7)

// GH-1003: OpenCode's two generated plugin files.
export const PLUGIN_SCHEMA_VERSION = 1;             // the marker line's version; raise it when the generated shape changes
export const PLUGIN_HOOK_TIMEOUT_MS = 2_000;        // the prompt plugin kills its child after this. The same 2 s as
                                                    // HOOK_TIMEOUT_S, because the CLI's own print deadline is 1 s and
                                                    // node's startup is inside the outer one (GH-1003 decision 10).

// GH-1005: the installed CLI copy, its launcher and the npm registry it reads.
export const PACKUMENT_MAX_BYTES = 4_194_304;        // a packument beyond this is not read
export const CLI_TARBALL_MAX_BYTES = 16_777_216;     // a CLI tarball beyond this is not read
export const CLI_TARBALL_MAX_UNCOMPRESSED_BYTES = 67_108_864; // what the tarball may expand to, so a bomb is refused
export const CLI_CHECK_TIMEOUT_MS = 2_000;           // the once-a-day version check never blocks longer than this
export const CLI_DOWNLOAD_TIMEOUT_MS = 20_000;       // the tarball download
export const VERSION_CHECK_INTERVAL_MS = 86_400_000; // one registry request a day
