// The session store, <profileDir>/sessions.db (A6.3, GH-854 settled details 18, 21, 24 and 37): what each assistant
// session has been shown, so nothing is shown twice, and the repositories this computer has resolved for the profile,
// which a sync asks Precedent about. Hooks read it before they print and write it only after stdout has been written;
// the one write before stdout is known_repositories (settled detail 38).
import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { privateDir } from "./credentials.mjs";
import { ANON_SESSION_MS, SESSION_TTL_DAYS } from "./limits.mjs";
import { sessionsPath } from "./paths.mjs";

type Db = import("node:sqlite").DatabaseSync;

export const SESSIONS_VERSION = 1;

const SCHEMA = `pragma journal_mode = wal;
pragma busy_timeout = 50;
pragma user_version = ${SESSIONS_VERSION};
create table if not exists sessions (
  key text primary key,
  created_at integer not null,
  last_used_at integer not null,
  reset_at integer not null,
  block_shown integer not null default 0,
  notices text not null default ''
);
create table if not exists shown (
  key text not null, decision_id text not null, revision_no integer not null, shown_at integer not null,
  primary key (key, decision_id)
) without rowid;
create table if not exists areas_seen (key text not null, area_id text not null, primary key (key, area_id)) without rowid;
create table if not exists known_repositories (id text primary key, last_seen_at integer not null);`;

export type Notice = "refused" | "stale" | "no_copy";

/** What a session has been shown since its last reset, as read before a hook prints. */
export type SessionView = {
  key: string;
  exists: boolean;
  blockShown: boolean;
  notices: Set<Notice>;
  /** Revision numbers by decision id (settled detail 21). */
  shown: Map<string, number>;
  /** Lower-cased Area ids. */
  areasSeen: Set<string>;
};

/** What a hook records once its output is written. */
export type SessionChanges = {
  reset?: boolean;
  blockShown?: boolean;
  notices?: Notice[];
  shown?: { id: string; revisionNo: number }[];
  areasSeen?: string[];
  /** A session moment also deletes sessions unused for SESSION_TTL_DAYS (A6.3). */
  expire?: boolean;
};

/**
 * A10.2's session key: the SHA-256 of `<assistant>:<session id>`, or, without a session id, of the assistant, the
 * working folder and the current ANON_SESSION_MS window.
 */
export function sessionKey(assistant: string, sessionId: string | null, cwd: string, now: number): string {
  const text = sessionId ? `${assistant}:${sessionId}` : `${assistant}:cwd:${cwd}:${Math.floor(now / ANON_SESSION_MS)}`;
  return createHash("sha256").update(text).digest("hex");
}

/** True when `shown` holds the decision at this revision: a decision revised since it was shown counts as not shown. */
export function wasShown(view: SessionView, id: string, revisionNo: number): boolean {
  return view.shown.get(id) === revisionNo;
}

export class SessionStore {
  private constructor(private readonly db: Db) {}

  /**
   * Opens the store, creating it when needed (settled detail 18): the profile folder with mode 0700, sessions.db with
   * `wx` and mode 0600 before SQLite opens it, and the tables with `create table if not exists`, because two hooks can
   * create it at once.
   */
  static async open(profileDirectory: string, platform: NodeJS.Platform = process.platform): Promise<SessionStore> {
    await privateDir(profileDirectory, platform);
    const file = sessionsPath(profileDirectory);
    try {
      await (await open(file, "wx", 0o600)).close();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { timeout: 50 });
    try {
      db.exec(SCHEMA);
    } catch (err) {
      db.close();
      throw err;
    }
    return new SessionStore(db);
  }

  close(): void {
    this.db.close();
  }

  /** The session as it stands, or a fresh one when it is not stored yet or `reset` is set. Reads only. */
  view(key: string, reset = false): SessionView {
    const row = this.db.prepare("select block_shown, notices from sessions where key = ?").get(key) as { block_shown: number; notices: string } | undefined;
    if (!row || reset) return { key, exists: Boolean(row), blockShown: false, notices: new Set(), shown: new Map(), areasSeen: new Set() };
    const shown = new Map((this.db.prepare("select decision_id, revision_no from shown where key = ?").all(key) as { decision_id: string; revision_no: number }[]).map((r) => [r.decision_id, Number(r.revision_no)]));
    const areasSeen = new Set((this.db.prepare("select area_id from areas_seen where key = ?").all(key) as { area_id: string }[]).map((r) => r.area_id));
    const notices = new Set(row.notices.split(",").filter(Boolean) as Notice[]);
    return { key, exists: true, blockShown: row.block_shown === 1, notices, shown, areasSeen };
  }

  /** Records a hook's changes in one transaction. Called only after stdout was written (settled detail 24). */
  record(key: string, changes: SessionChanges, now: number): void {
    this.db.exec("begin immediate");
    try {
      if (changes.expire) {
        const before = now - SESSION_TTL_DAYS * 86_400_000;
        const old = `select key from sessions where last_used_at < ${Math.floor(before)}`;
        this.db.exec(`delete from shown where key in (${old}); delete from areas_seen where key in (${old}); delete from sessions where last_used_at < ${Math.floor(before)};`);
      }
      if (changes.reset) {
        this.db.prepare("delete from shown where key = ?").run(key);
        this.db.prepare("delete from areas_seen where key = ?").run(key);
      }
      this.db.prepare(`insert into sessions (key, created_at, last_used_at, reset_at, block_shown, notices) values (?, ?, ?, ?, 0, '')
        on conflict (key) do update set last_used_at = excluded.last_used_at`).run(key, now, now, now);
      if (changes.reset) this.db.prepare("update sessions set block_shown = 0, notices = '', reset_at = ? where key = ?").run(now, key);
      if (changes.blockShown) this.db.prepare("update sessions set block_shown = 1 where key = ?").run(key);
      if (changes.notices?.length) {
        const row = this.db.prepare("select notices from sessions where key = ?").get(key) as { notices: string };
        const all = [...new Set([...row.notices.split(",").filter(Boolean), ...changes.notices])];
        this.db.prepare("update sessions set notices = ? where key = ?").run(all.join(","), key);
      }
      const shown = this.db.prepare(`insert into shown (key, decision_id, revision_no, shown_at) values (?, ?, ?, ?)
        on conflict (key, decision_id) do update set revision_no = excluded.revision_no, shown_at = excluded.shown_at`);
      for (const s of changes.shown ?? []) shown.run(key, s.id, s.revisionNo, now);
      const seen = this.db.prepare("insert or ignore into areas_seen (key, area_id) values (?, ?)");
      for (const a of changes.areasSeen ?? []) seen.run(key, a);
      this.db.exec("commit");
    } catch (err) {
      this.db.exec("rollback");
      throw err;
    }
  }

  /** Records that this computer resolved a version 3 repository for this profile (A6.3, settled detail 38). */
  recordRepository(id: string, now: number): void {
    this.db.prepare("insert into known_repositories (id, last_seen_at) values (?, ?) on conflict (id) do update set last_seen_at = excluded.last_seen_at").run(id.toLowerCase(), now);
  }
}

/**
 * The newest `limit` known repository ids of a profile, lower-cased, for a sync (settled detail 30). Read-only: a
 * profile folder without sessions.db has none, and none is created.
 */
export async function knownRepositories(profileDirectory: string, limit: number): Promise<string[]> {
  const file = sessionsPath(profileDirectory);
  if (!(await stat(file).then((s) => s.isFile(), () => false))) return [];
  const { DatabaseSync } = await import("node:sqlite");
  let db: Db | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 50 });
    const rows = db.prepare("select id from known_repositories order by last_seen_at desc, id limit ?").all(limit) as { id: string }[];
    return rows.map((r) => r.id.toLowerCase());
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
