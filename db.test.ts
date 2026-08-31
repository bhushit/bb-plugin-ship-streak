import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import {
  activeDates,
  computeTotals,
  dailyAgg,
  insertSession,
  migrations,
  modelAgg,
  projectAgg,
  upsertThreadMeta,
  type SessionRow,
} from "./db";

function fresh() {
  const db = new Database(":memory:");
  for (const stmt of migrations) db.exec(stmt);
  return db;
}

function session(over: Partial<SessionRow>): SessionRow {
  return {
    threadId: "t1",
    projectId: "p1",
    providerId: "claude",
    date: "2026-08-31",
    startedAt: 0,
    endedAt: 60_000,
    activeMs: 60_000,
    turns: 1,
    outcome: "idle",
    tokensIn: 0,
    tokensOut: 0,
    tokensTotal: 0,
    model: null,
    ...over,
  };
}

describe("db aggregation", () => {
  let db: ReturnType<typeof fresh>;
  beforeEach(() => {
    db = fresh();
  });

  it("upserts thread meta idempotently", () => {
    const meta = { threadId: "t1", projectId: "p1", providerId: "claude", createdAt: 0, firstDate: "2026-08-30", model: null };
    upsertThreadMeta(db, meta);
    upsertThreadMeta(db, { ...meta, projectId: "p2" }); // ignored
    expect(computeTotals(db).threads).toBe(1);
    expect(computeTotals(db).projects).toBe(1);
  });

  it("rolls up daily activity across threads and sessions", () => {
    upsertThreadMeta(db, { threadId: "t1", projectId: "p1", providerId: "claude", createdAt: 0, firstDate: "2026-08-31", model: null });
    upsertThreadMeta(db, { threadId: "t2", projectId: "p2", providerId: "codex", createdAt: 0, firstDate: "2026-08-31", model: null });
    insertSession(db, session({ threadId: "t1", projectId: "p1", activeMs: 60_000, turns: 1 }));
    insertSession(db, session({ threadId: "t2", projectId: "p2", providerId: "codex", activeMs: 120_000, turns: 2 }));

    const daily = dailyAgg(db, "2026-08-01", "2026-08-31");
    expect(daily).toHaveLength(1);
    const day = daily[0];
    expect(day.threads).toBe(2);
    expect(day.sessions).toBe(2);
    expect(day.activeMs).toBe(180_000);
    expect(day.turns).toBe(3);
    expect(day.projects).toBe(2);
  });

  it("computes per-project aggregates with names", () => {
    upsertThreadMeta(db, { threadId: "t1", projectId: "p1", providerId: "claude", createdAt: 0, firstDate: "2026-08-31", model: null });
    insertSession(db, session({ activeMs: 300_000 }));
    const names = new Map([["p1", "My Project"]]);
    const [proj] = projectAgg(db, "2026-08-01", "2026-08-31", names);
    expect(proj.name).toBe("My Project");
    expect(proj.activeMs).toBe(300_000);
    expect(proj.days).toBe(1);
    expect(proj.lastActive).toBe("2026-08-31");
  });

  it("tracks max projects and active time in a day, and provider count", () => {
    for (const p of ["p1", "p2", "p3"]) {
      upsertThreadMeta(db, { threadId: `t-${p}`, projectId: p, providerId: p === "p3" ? "gemini" : "claude", createdAt: 0, firstDate: "2026-08-31", model: null });
      insertSession(db, session({ threadId: `t-${p}`, projectId: p, providerId: p === "p3" ? "gemini" : "claude", activeMs: 3_600_000 }));
    }
    const totals = computeTotals(db);
    expect(totals.maxProjectsInADay).toBe(3);
    expect(totals.maxActiveMsInADay).toBe(3 * 3_600_000);
    expect(totals.providers).toBe(2);
  });

  it("aggregates per model, ignoring sessions with no captured model", () => {
    upsertThreadMeta(db, { threadId: "t1", projectId: "p1", providerId: "claude", createdAt: 0, firstDate: "2026-08-31", model: "opus-4-8" });
    insertSession(db, session({ threadId: "t1", model: "opus-4-8", activeMs: 120_000, tokensTotal: 500 }));
    insertSession(db, session({ threadId: "t1", model: null, activeMs: 60_000 })); // pre-capture: excluded
    const rows = modelAgg(db, "2026-08-01", "2026-08-31");
    expect(rows).toHaveLength(1);
    expect(rows[0].model).toBe("opus-4-8");
    expect(rows[0].threads).toBe(1);
    expect(rows[0].activeMs).toBe(120_000);
    expect(rows[0].tokensTotal).toBe(500);
  });

  it("collects active dates from both tables", () => {
    upsertThreadMeta(db, { threadId: "t1", projectId: "p1", providerId: "claude", createdAt: 0, firstDate: "2026-08-30", model: null });
    insertSession(db, session({ date: "2026-08-31" }));
    expect(activeDates(db)).toEqual(new Set(["2026-08-30", "2026-08-31"]));
  });
});
