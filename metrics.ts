// Pure, dependency-free computation for the Usage plugin.
//
// Everything here is a pure function of plain data so it can be imported by
// BOTH the backend (server.ts, CLI) and the frontend (app.tsx), and unit
// tested without a bb server, a database, or a browser. No node/react/sqlite
// imports belong in this file.

/** One day's rolled-up activity. `date` is a local `YYYY-MM-DD` string. */
export interface DayAgg {
  date: string;
  threads: number; // threads first started this day
  sessions: number; // active→idle intervals that ended this day
  activeMs: number; // summed active time
  turns: number; // assistant turns completed
  projects: number; // distinct projects touched
  tokensTotal: number; // optional; 0 when token tracking is off
}

/** Per-project totals over a window. */
export interface ProjectAgg {
  projectId: string;
  name: string;
  threads: number;
  sessions: number;
  activeMs: number;
  turns: number;
  tokensTotal: number;
  days: number; // distinct active days
  lastActive: string | null; // YYYY-MM-DD
}

/** Overall totals used for milestones and the summary header. */
export interface Totals {
  threads: number;
  sessions: number;
  activeMs: number;
  turns: number;
  tokensTotal: number;
  activeDays: number;
  providers: number;
  projects: number;
  maxProjectsInADay: number;
  maxActiveMsInADay: number;
}

// ---------------------------------------------------------------------------
// Dates (server-local calendar days; the heatmap is a personal calendar)
// ---------------------------------------------------------------------------

export function toLocalDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseDate(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(date: string, delta: number): string {
  const d = parseDate(date);
  d.setDate(d.getDate() + delta);
  return toLocalDate(d.getTime());
}

/** 0 = Sunday … 6 = Saturday. */
export function dayOfWeek(date: string): number {
  return parseDate(date).getDay();
}

// ---------------------------------------------------------------------------
// Heatmap grid (GitHub-style: columns are weeks, rows are weekdays)
// ---------------------------------------------------------------------------

export interface HeatCell {
  date: string;
  value: number;
  level: 0 | 1 | 2 | 3 | 4; // 0 = empty, 4 = most intense
  inRange: boolean; // false for padding cells before the first week starts
}

export interface Heatmap {
  weeks: HeatCell[][]; // weeks[col][row], row 0 = Sunday
  max: number;
  monthLabels: { col: number; label: string }[];
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/**
 * Build a `weeks`-column heatmap ending on `endDate`, using `values` (a map of
 * YYYY-MM-DD → number). `weekStart` chooses whether columns begin on Sunday
 * (0) or Monday (1). Levels are bucketed relative to the window max so the
 * scale adapts to each user.
 */
export function buildHeatmap(
  values: Map<string, number>,
  endDate: string,
  weeks = 27,
  weekStart: 0 | 1 = 0,
): Heatmap {
  // Find the last column's week-start, then walk back `weeks-1` weeks.
  const endDow = (dayOfWeek(endDate) - weekStart + 7) % 7;
  const lastColStart = addDays(endDate, -endDow);
  const firstColStart = addDays(lastColStart, -(weeks - 1) * 7);

  let max = 0;
  for (const v of values.values()) if (v > max) max = v;

  const level = (v: number): 0 | 1 | 2 | 3 | 4 => {
    if (v <= 0 || max <= 0) return 0;
    const r = v / max;
    if (r > 0.75) return 4;
    if (r > 0.5) return 3;
    if (r > 0.25) return 2;
    return 1;
  };

  const grid: HeatCell[][] = [];
  const monthLabels: { col: number; label: string }[] = [];
  let lastMonth = -1;

  for (let col = 0; col < weeks; col++) {
    const colStart = addDays(firstColStart, col * 7);
    const week: HeatCell[] = [];
    for (let row = 0; row < 7; row++) {
      const date = addDays(colStart, row);
      const inRange = date <= endDate;
      const value = inRange ? values.get(date) ?? 0 : 0;
      week.push({ date, value, level: inRange ? level(value) : 0, inRange });
    }
    // Month label appears on the first column that contains a new month's 1st.
    const m = parseDate(colStart).getMonth();
    if (m !== lastMonth) {
      monthLabels.push({ col, label: MONTHS[m] });
      lastMonth = m;
    }
    grid.push(week);
  }

  return { weeks: grid, max, monthLabels };
}

// ---------------------------------------------------------------------------
// Streaks
// ---------------------------------------------------------------------------

export interface Streak {
  current: number;
  longest: number;
}

/**
 * `activeDates` is the set of YYYY-MM-DD that had any activity. The current
 * streak counts consecutive active days ending today, or ending yesterday
 * (so a streak is not "lost" until a full day is missed). Longest is the
 * longest consecutive run anywhere in the set.
 */
export function computeStreak(activeDates: Set<string>, today: string): Streak {
  // Current streak.
  let current = 0;
  let probe = activeDates.has(today) ? today : addDays(today, -1);
  if (activeDates.has(probe)) {
    while (activeDates.has(probe)) {
      current++;
      probe = addDays(probe, -1);
    }
  }

  // Longest streak.
  const sorted = [...activeDates].sort();
  let longest = 0;
  let run = 0;
  let prev: string | null = null;
  for (const date of sorted) {
    if (prev !== null && addDays(prev, 1) === date) run++;
    else run = 1;
    if (run > longest) longest = run;
    prev = date;
  }

  return { current, longest };
}

// ---------------------------------------------------------------------------
// Achievements: milestones (progress toward a goal) + badges (earned/not)
// ---------------------------------------------------------------------------

export interface Milestone {
  id: string;
  label: string;
  value: number; // current progress
  target: number; // next threshold
  done: boolean; // top tier reached
  unit: string;
}

export interface Badge {
  id: string;
  label: string;
  description: string;
  icon: string; // emoji, rendered by the UI
  earned: boolean;
}

function nextTarget(value: number, tiers: number[]): { target: number; done: boolean } {
  for (const t of tiers) if (value < t) return { target: t, done: false };
  return { target: tiers[tiers.length - 1], done: true };
}

export function computeMilestones(t: Totals, streak: Streak): Milestone[] {
  const hours = t.activeMs / 3_600_000;
  const threadTiers = [10, 50, 100, 500, 1000];
  const hourTiers = [10, 50, 100, 500];
  const streakTiers = [3, 7, 30, 100];
  const dayTiers = [7, 30, 100, 365];

  const thread = nextTarget(t.threads, threadTiers);
  const hour = nextTarget(hours, hourTiers);
  const strk = nextTarget(streak.longest, streakTiers);
  const day = nextTarget(t.activeDays, dayTiers);

  return [
    { id: "threads", label: "Threads started", value: t.threads, target: thread.target, done: thread.done, unit: "" },
    { id: "hours", label: "Hours with AI", value: Math.round(hours * 10) / 10, target: hour.target, done: hour.done, unit: "h" },
    { id: "streak", label: "Best streak", value: streak.longest, target: strk.target, done: strk.done, unit: "d" },
    { id: "days", label: "Active days", value: t.activeDays, target: day.target, done: day.done, unit: "" },
  ];
}

export function computeBadges(t: Totals, streak: Streak): Badge[] {
  return [
    {
      id: "first-steps",
      label: "First Steps",
      description: "Started your first thread",
      icon: "🌱",
      earned: t.threads >= 1,
    },
    {
      id: "week-streak",
      label: "On a Roll",
      description: "7-day activity streak",
      icon: "🔥",
      earned: streak.longest >= 7,
    },
    {
      id: "month-streak",
      label: "Unstoppable",
      description: "30-day activity streak",
      icon: "🥵",
      earned: streak.longest >= 30,
    },
    {
      id: "deep-work",
      label: "Deep Work",
      description: "2+ hours of active AI time in one day",
      icon: "🧠",
      earned: t.maxActiveMsInADay >= 2 * 3_600_000,
    },
    {
      id: "multitasker",
      label: "Multitasker",
      description: "Worked across 3+ projects in a single day",
      icon: "😏",
      earned: t.maxProjectsInADay >= 3,
    },
    {
      id: "polyglot",
      label: "Polyglot",
      description: "Used 3 or more AI providers",
      icon: "🦾",
      earned: t.providers >= 3,
    },
    {
      id: "explorer",
      label: "Explorer",
      description: "Used AI across 5+ projects",
      icon: "🧭",
      earned: t.projects >= 5,
    },
    {
      id: "century",
      label: "Centurion",
      description: "Started 100 threads",
      icon: "💯",
      earned: t.threads >= 100,
    },
  ];
}

/**
 * A single, gentle, non-judgemental nudge for today. Encourages consistency
 * and healthy pacing — never guilt. Returns null when there is nothing kind
 * and useful to say.
 */
export function computeNudge(
  t: Totals,
  streak: Streak,
  todayActiveMs: number,
  todayActive: boolean,
): string | null {
  if (todayActiveMs >= 4 * 3_600_000) {
    return "You've been deep in it for 4+ hours today — a short break can keep the ideas fresh. 🌿";
  }
  if (streak.current >= 7) {
    return `${streak.current}-day streak — lovely rhythm. Keep it gentle and sustainable. ✨`;
  }
  if (streak.current >= 2) {
    return `${streak.current} days in a row. Nice momentum!`;
  }
  if (!todayActive && streak.current === 0 && t.threads > 0) {
    return "No activity yet today — even a small session keeps your streak alive.";
  }
  if (t.threads === 0) {
    return "Start a thread to begin tracking your AI activity.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Formatting helpers (shared by CLI text and UI)
// ---------------------------------------------------------------------------

export function formatDuration(ms: number): string {
  if (ms <= 0) return "0m";
  const totalMin = Math.round(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}
