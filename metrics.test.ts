import { describe, expect, it } from "vitest";
import {
  addDays,
  buildHeatmap,
  computeBadges,
  computeMilestones,
  computeNudge,
  computeStreak,
  formatCount,
  formatDuration,
  toLocalDate,
  type Totals,
} from "./metrics";

const HOUR = 3_600_000;

function emptyTotals(over: Partial<Totals> = {}): Totals {
  return {
    threads: 0,
    sessions: 0,
    activeMs: 0,
    turns: 0,
    tokensTotal: 0,
    activeDays: 0,
    providers: 0,
    projects: 0,
    maxProjectsInADay: 0,
    maxActiveMsInADay: 0,
    ...over,
  };
}

describe("dates", () => {
  it("adds and subtracts days across month boundaries", () => {
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });
  it("round-trips a timestamp to a local date", () => {
    const ms = new Date(2026, 7, 31, 13, 30).getTime();
    expect(toLocalDate(ms)).toBe("2026-08-31");
  });
});

describe("computeStreak", () => {
  it("counts a run ending today", () => {
    const dates = new Set(["2026-08-29", "2026-08-30", "2026-08-31"]);
    expect(computeStreak(dates, "2026-08-31")).toEqual({ current: 3, longest: 3 });
  });
  it("keeps the streak alive when today is not yet active", () => {
    const dates = new Set(["2026-08-29", "2026-08-30"]);
    expect(computeStreak(dates, "2026-08-31").current).toBe(2);
  });
  it("breaks the current streak after a full missed day", () => {
    const dates = new Set(["2026-08-01", "2026-08-02"]);
    const s = computeStreak(dates, "2026-08-31");
    expect(s.current).toBe(0);
    expect(s.longest).toBe(2);
  });
  it("finds the longest run anywhere", () => {
    const dates = new Set([
      "2026-08-01", "2026-08-02", "2026-08-03", "2026-08-04",
      "2026-08-10",
    ]);
    expect(computeStreak(dates, "2026-08-20").longest).toBe(4);
  });
});

describe("buildHeatmap", () => {
  it("produces a full grid ending on the given day", () => {
    const values = new Map([["2026-08-31", 5]]);
    const heat = buildHeatmap(values, "2026-08-31", 10, 0);
    expect(heat.weeks).toHaveLength(10);
    for (const week of heat.weeks) expect(week).toHaveLength(7);
    expect(heat.max).toBe(5);
    // The last in-range cell is the end date at the top intensity.
    const cells = heat.weeks.flat().filter((c) => c.date === "2026-08-31");
    expect(cells[0]?.level).toBe(4);
  });
  it("scales levels relative to the window max", () => {
    const values = new Map([
      ["2026-08-28", 1],
      ["2026-08-29", 5],
      ["2026-08-30", 10],
    ]);
    const heat = buildHeatmap(values, "2026-08-31", 6, 0);
    const byDate = new Map(heat.weeks.flat().map((c) => [c.date, c.level]));
    expect(byDate.get("2026-08-30")).toBe(4);
    expect(byDate.get("2026-08-29")).toBeGreaterThanOrEqual(1);
    expect(byDate.get("2026-08-28")).toBe(1);
  });
});

describe("achievements", () => {
  it("advances milestone targets as totals grow", () => {
    const m = computeMilestones(emptyTotals({ threads: 12, activeMs: 5 * HOUR, activeDays: 4 }), { current: 2, longest: 3 });
    const threads = m.find((x) => x.id === "threads")!;
    expect(threads.value).toBe(12);
    expect(threads.target).toBe(50);
    expect(threads.done).toBe(false);
  });
  it("earns badges from the right signals", () => {
    const badges = computeBadges(
      emptyTotals({ threads: 100, providers: 3, maxProjectsInADay: 3, maxActiveMsInADay: 2 * HOUR, projects: 5 }),
      { current: 8, longest: 8 },
    );
    const earned = new Set(badges.filter((b) => b.earned).map((b) => b.id));
    expect(earned).toContain("first-steps");
    expect(earned).toContain("week-streak");
    expect(earned).toContain("deep-work");
    expect(earned).toContain("multitasker");
    expect(earned).toContain("polyglot");
    expect(earned).toContain("century");
    expect(earned).not.toContain("month-streak");
  });
});

describe("nudges", () => {
  it("celebrates a long streak", () => {
    const n = computeNudge(emptyTotals({ threads: 5 }), { current: 8, longest: 8 }, HOUR, true);
    expect(n).toMatch(/streak/i);
  });
  it("suggests a break after a long day", () => {
    const n = computeNudge(emptyTotals({ threads: 5 }), { current: 1, longest: 1 }, 5 * HOUR, true);
    expect(n).toMatch(/break/i);
  });
  it("onboards a brand new user", () => {
    expect(computeNudge(emptyTotals(), { current: 0, longest: 0 }, 0, false)).toMatch(/start a thread/i);
  });
});

describe("formatting", () => {
  it("formats durations", () => {
    expect(formatDuration(0)).toBe("0m");
    expect(formatDuration(90 * 60_000)).toBe("1h 30m");
    expect(formatDuration(2 * HOUR)).toBe("2h");
  });
  it("formats counts", () => {
    expect(formatCount(950)).toBe("950");
    expect(formatCount(1500)).toBe("1.5k");
    expect(formatCount(2_000_000)).toBe("2.0M");
  });
});
