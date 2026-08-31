// SQLite persistence for the Usage plugin.
//
// One better-sqlite3 database (bb.storage.database()) holds the raw activity
// signal; all daily/weekly/monthly views are aggregated live with GROUP BY, so
// there is no rollup cache to keep in sync and every number is always
// re-derivable from these two tables.
import type { Database } from "better-sqlite3";
import type { DayAgg, ProjectAgg, Totals } from "./metrics";

// Append-only. Never edit or reorder a shipped statement — only push new ones.
export const migrations: string[] = [
  `CREATE TABLE IF NOT EXISTS thread_meta (
     thread_id  TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     provider_id TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     first_date TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     thread_id   TEXT NOT NULL,
     project_id  TEXT NOT NULL,
     provider_id TEXT NOT NULL,
     date        TEXT NOT NULL,
     started_at  INTEGER NOT NULL,
     ended_at    INTEGER NOT NULL,
     active_ms   INTEGER NOT NULL,
     turns       INTEGER NOT NULL DEFAULT 1,
     outcome     TEXT NOT NULL,
     tokens_in   INTEGER NOT NULL DEFAULT 0,
     tokens_out  INTEGER NOT NULL DEFAULT 0,
     tokens_total INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_date ON sessions(date)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_meta_date ON thread_meta(first_date)`,
  `ALTER TABLE sessions ADD COLUMN model TEXT`,
  `ALTER TABLE thread_meta ADD COLUMN model TEXT`,
];

export interface ThreadMeta {
  threadId: string;
  projectId: string;
  providerId: string;
  createdAt: number;
  firstDate: string;
  model: string | null;
}

export interface SessionRow {
  threadId: string;
  projectId: string;
  providerId: string;
  date: string;
  startedAt: number;
  endedAt: number;
  activeMs: number;
  turns: number;
  outcome: string;
  tokensIn: number;
  tokensOut: number;
  tokensTotal: number;
  model: string | null;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Records the first time we see a thread. Idempotent on thread_id. */
export function upsertThreadMeta(db: Database, m: ThreadMeta): void {
  db.prepare(
    `INSERT INTO thread_meta (thread_id, project_id, provider_id, created_at, first_date, model)
     VALUES (@threadId, @projectId, @providerId, @createdAt, @firstDate, @model)
     ON CONFLICT(thread_id) DO NOTHING`,
  ).run(m);
}

/** Sets a thread's model once we learn it, without overwriting a known value. */
export function setThreadModel(db: Database, threadId: string, model: string): void {
  db.prepare(
    `UPDATE thread_meta SET model = ? WHERE thread_id = ? AND (model IS NULL OR model = '')`,
  ).run(model, threadId);
}

/**
 * Attributes model-less sessions to their thread's known model, so the
 * per-model time/token view is consistent with the per-model thread view.
 * Approximate (a thread is assumed to keep one model); returns rows changed.
 */
export function backfillSessionModels(db: Database): number {
  const info = db
    .prepare(
      `UPDATE sessions
          SET model = (SELECT tm.model FROM thread_meta tm WHERE tm.thread_id = sessions.thread_id)
        WHERE (sessions.model IS NULL OR sessions.model = '')
          AND (SELECT tm.model FROM thread_meta tm WHERE tm.thread_id = sessions.thread_id) IS NOT NULL`,
    )
    .run();
  return info.changes;
}

export function insertSession(db: Database, s: SessionRow): void {
  db.prepare(
    `INSERT INTO sessions
       (thread_id, project_id, provider_id, date, started_at, ended_at,
        active_ms, turns, outcome, tokens_in, tokens_out, tokens_total, model)
     VALUES
       (@threadId, @projectId, @providerId, @date, @startedAt, @endedAt,
        @activeMs, @turns, @outcome, @tokensIn, @tokensOut, @tokensTotal, @model)`,
  ).run(s);
}

export function getThreadMeta(db: Database, threadId: string): ThreadMeta | undefined {
  const row = db
    .prepare(
      `SELECT thread_id AS threadId, project_id AS projectId,
              provider_id AS providerId, created_at AS createdAt,
              first_date AS firstDate, model
         FROM thread_meta WHERE thread_id = ?`,
    )
    .get(threadId) as ThreadMeta | undefined;
  return row;
}

// ---------------------------------------------------------------------------
// Aggregated reads
// ---------------------------------------------------------------------------

interface CountRow {
  date: string;
  threads?: number;
  sessions?: number;
  activeMs?: number;
  turns?: number;
  tokensTotal?: number;
  projects?: number;
}

/** Per-day aggregates over the inclusive [from, to] window. */
export function dailyAgg(db: Database, from: string, to: string): DayAgg[] {
  const threadRows = db
    .prepare(
      `SELECT first_date AS date, COUNT(*) AS threads
         FROM thread_meta WHERE first_date BETWEEN ? AND ? GROUP BY first_date`,
    )
    .all(from, to) as CountRow[];

  const sessRows = db
    .prepare(
      `SELECT date,
              COUNT(*) AS sessions,
              COALESCE(SUM(active_ms), 0) AS activeMs,
              COALESCE(SUM(turns), 0) AS turns,
              COALESCE(SUM(tokens_total), 0) AS tokensTotal
         FROM sessions WHERE date BETWEEN ? AND ? GROUP BY date`,
    )
    .all(from, to) as CountRow[];

  const projRows = db
    .prepare(
      `SELECT date, COUNT(DISTINCT project_id) AS projects FROM (
         SELECT first_date AS date, project_id FROM thread_meta WHERE first_date BETWEEN ? AND ?
         UNION
         SELECT date, project_id FROM sessions WHERE date BETWEEN ? AND ?
       ) GROUP BY date`,
    )
    .all(from, to, from, to) as CountRow[];

  const byDate = new Map<string, DayAgg>();
  const ensure = (date: string): DayAgg => {
    let d = byDate.get(date);
    if (!d) {
      d = { date, threads: 0, sessions: 0, activeMs: 0, turns: 0, projects: 0, tokensTotal: 0 };
      byDate.set(date, d);
    }
    return d;
  };
  for (const r of threadRows) ensure(r.date).threads = r.threads ?? 0;
  for (const r of sessRows) {
    const d = ensure(r.date);
    d.sessions = r.sessions ?? 0;
    d.activeMs = r.activeMs ?? 0;
    d.turns = r.turns ?? 0;
    d.tokensTotal = r.tokensTotal ?? 0;
  }
  for (const r of projRows) ensure(r.date).projects = r.projects ?? 0;

  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Set of every local date with any activity, for streak computation. */
export function activeDates(db: Database): Set<string> {
  const rows = db
    .prepare(
      `SELECT first_date AS date FROM thread_meta
       UNION SELECT date FROM sessions`,
    )
    .all() as { date: string }[];
  return new Set(rows.map((r) => r.date));
}

/** Per-project totals over [from, to]; `names` maps projectId → display name. */
export function projectAgg(
  db: Database,
  from: string,
  to: string,
  names: Map<string, string>,
): ProjectAgg[] {
  const rows = db
    .prepare(
      `SELECT p.project_id AS projectId,
              COALESCE(t.threads, 0) AS threads,
              COALESCE(s.sessions, 0) AS sessions,
              COALESCE(s.activeMs, 0) AS activeMs,
              COALESCE(s.turns, 0) AS turns,
              COALESCE(s.tokensTotal, 0) AS tokensTotal,
              COALESCE(d.days, 0) AS days,
              d.lastActive AS lastActive
         FROM (
           SELECT DISTINCT project_id FROM thread_meta WHERE first_date BETWEEN ? AND ?
           UNION SELECT DISTINCT project_id FROM sessions WHERE date BETWEEN ? AND ?
         ) p
         LEFT JOIN (
           SELECT project_id, COUNT(*) AS threads FROM thread_meta
             WHERE first_date BETWEEN ? AND ? GROUP BY project_id
         ) t ON t.project_id = p.project_id
         LEFT JOIN (
           SELECT project_id, COUNT(*) AS sessions, SUM(active_ms) AS activeMs,
                  SUM(turns) AS turns, SUM(tokens_total) AS tokensTotal
             FROM sessions WHERE date BETWEEN ? AND ? GROUP BY project_id
         ) s ON s.project_id = p.project_id
         LEFT JOIN (
           SELECT project_id, COUNT(DISTINCT date) AS days, MAX(date) AS lastActive FROM (
             SELECT project_id, first_date AS date FROM thread_meta WHERE first_date BETWEEN ? AND ?
             UNION SELECT project_id, date FROM sessions WHERE date BETWEEN ? AND ?
           ) GROUP BY project_id
         ) d ON d.project_id = p.project_id`,
    )
    .all(from, to, from, to, from, to, from, to, from, to, from, to) as Omit<ProjectAgg, "name">[];

  return rows
    .map((r) => ({ ...r, name: names.get(r.projectId) ?? r.projectId }))
    .sort((a, b) => b.activeMs - a.activeMs || b.threads - a.threads);
}

export function computeTotals(db: Database): Totals {
  const threads = (db.prepare(`SELECT COUNT(*) AS n FROM thread_meta`).get() as { n: number }).n;
  const s = db
    .prepare(
      `SELECT COUNT(*) AS sessions, COALESCE(SUM(active_ms),0) AS activeMs,
              COALESCE(SUM(turns),0) AS turns, COALESCE(SUM(tokens_total),0) AS tokensTotal
         FROM sessions`,
    )
    .get() as { sessions: number; activeMs: number; turns: number; tokensTotal: number };

  const activeDays = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT first_date AS date FROM thread_meta UNION SELECT date FROM sessions
         )`,
      )
      .get() as { n: number }
  ).n;

  const providers = (
    db
      .prepare(
        `SELECT COUNT(DISTINCT provider_id) AS n FROM (
           SELECT provider_id FROM thread_meta UNION SELECT provider_id FROM sessions
         )`,
      )
      .get() as { n: number }
  ).n;

  const projects = (
    db
      .prepare(
        `SELECT COUNT(DISTINCT project_id) AS n FROM (
           SELECT project_id FROM thread_meta UNION SELECT project_id FROM sessions
         )`,
      )
      .get() as { n: number }
  ).n;

  const maxProjectsInADay = (
    db
      .prepare(
        `SELECT COALESCE(MAX(c), 0) AS n FROM (
           SELECT COUNT(DISTINCT project_id) AS c FROM (
             SELECT first_date AS date, project_id FROM thread_meta
             UNION SELECT date, project_id FROM sessions
           ) GROUP BY date
         )`,
      )
      .get() as { n: number }
  ).n;

  const maxActiveMsInADay = (
    db
      .prepare(
        `SELECT COALESCE(MAX(m), 0) AS n FROM (
           SELECT SUM(active_ms) AS m FROM sessions GROUP BY date
         )`,
      )
      .get() as { n: number }
  ).n;

  return {
    threads,
    sessions: s.sessions,
    activeMs: s.activeMs,
    turns: s.turns,
    tokensTotal: s.tokensTotal,
    activeDays,
    providers,
    projects,
    maxProjectsInADay,
    maxActiveMsInADay,
  };
}

/** Raw active intervals for one local date, ordered — feeds the intraday band. */
export function sessionsOn(db: Database, date: string): { startedAt: number; endedAt: number }[] {
  return db
    .prepare(
      `SELECT started_at AS startedAt, ended_at AS endedAt
         FROM sessions WHERE date = ? AND ended_at > started_at ORDER BY started_at`,
    )
    .all(date) as { startedAt: number; endedAt: number }[];
}

export interface HarnessAgg {
  providerId: string;
  threads: number;
  sessions: number;
  activeMs: number;
  turns: number;
  tokensTotal: number;
}

/** Per-harness (provider) aggregation over [from, to], by every metric. */
export function providerAgg(db: Database, from: string, to: string): HarnessAgg[] {
  const rows = db
    .prepare(
      `SELECT p.provider_id AS providerId,
              COALESCE(t.threads, 0) AS threads,
              COALESCE(s.sessions, 0) AS sessions,
              COALESCE(s.activeMs, 0) AS activeMs,
              COALESCE(s.turns, 0) AS turns,
              COALESCE(s.tokensTotal, 0) AS tokensTotal
         FROM (
           SELECT DISTINCT provider_id FROM thread_meta WHERE first_date BETWEEN ? AND ?
           UNION SELECT DISTINCT provider_id FROM sessions WHERE date BETWEEN ? AND ?
         ) p
         LEFT JOIN (
           SELECT provider_id, COUNT(*) AS threads FROM thread_meta
             WHERE first_date BETWEEN ? AND ? GROUP BY provider_id
         ) t ON t.provider_id = p.provider_id
         LEFT JOIN (
           SELECT provider_id, COUNT(*) AS sessions, SUM(active_ms) AS activeMs,
                  SUM(turns) AS turns, SUM(tokens_total) AS tokensTotal
             FROM sessions WHERE date BETWEEN ? AND ? GROUP BY provider_id
         ) s ON s.provider_id = p.provider_id`,
    )
    .all(from, to, from, to, from, to, from, to) as HarnessAgg[];
  return rows.sort((a, b) => b.activeMs - a.activeMs || b.threads - a.threads);
}

export interface ModelAgg {
  model: string;
  threads: number;
  sessions: number;
  activeMs: number;
  turns: number;
  tokensTotal: number;
}

/** Per-model aggregation over [from, to]. Threads/sessions with no captured
 * model are grouped under '' and filtered out by the UI. */
export function modelAgg(db: Database, from: string, to: string): ModelAgg[] {
  const rows = db
    .prepare(
      `SELECT m.model AS model,
              COALESCE(t.threads, 0) AS threads,
              COALESCE(s.sessions, 0) AS sessions,
              COALESCE(s.activeMs, 0) AS activeMs,
              COALESCE(s.turns, 0) AS turns,
              COALESCE(s.tokensTotal, 0) AS tokensTotal
         FROM (
           SELECT DISTINCT COALESCE(model, '') AS model FROM thread_meta WHERE first_date BETWEEN ? AND ?
           UNION SELECT DISTINCT COALESCE(model, '') AS model FROM sessions WHERE date BETWEEN ? AND ?
         ) m
         LEFT JOIN (
           SELECT COALESCE(model, '') AS model, COUNT(*) AS threads FROM thread_meta
             WHERE first_date BETWEEN ? AND ? GROUP BY COALESCE(model, '')
         ) t ON t.model = m.model
         LEFT JOIN (
           SELECT COALESCE(model, '') AS model, COUNT(*) AS sessions, SUM(active_ms) AS activeMs,
                  SUM(turns) AS turns, SUM(tokens_total) AS tokensTotal
             FROM sessions WHERE date BETWEEN ? AND ? GROUP BY COALESCE(model, '')
         ) s ON s.model = m.model
         WHERE m.model <> ''`,
    )
    .all(from, to, from, to, from, to, from, to) as ModelAgg[];
  return rows.sort((a, b) => b.activeMs - a.activeMs || b.threads - a.threads);
}
