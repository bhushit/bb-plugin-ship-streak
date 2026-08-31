// bb-plugin-usage — frontend entry.
//
// A GitHub-style activity dashboard for AI usage: calendar heatmap, timeline,
// cross-project comparison, streaks/badges/milestones, and an optional token
// view. All charts are hand-rolled SVG/CSS so the bundle stays tiny and the
// visuals follow the active BB theme's tokens.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import {
  buildHeatmap,
  computeBadges,
  computeMilestones,
  computeNudge,
  computeStreak,
  formatCount,
  formatDuration,
  parseDate,
  type DayAgg,
  type ProjectAgg,
  type Totals,
} from "./metrics";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import "./app.css";

type Overview = {
  today: string;
  weekStart: 0 | 1;
  trackTokens: boolean;
  totals: Totals;
  daily: DayAgg[];
  projects: ProjectAgg[];
  activeDates: string[];
  todayActiveMs: number;
  todaySessions: { startedAt: number; endedAt: number }[];
  providers: { providerId: string; sessions: number }[];
};

type Metric = "activeTime" | "threads" | "tokens";
type TabId = "overview" | "timeline" | "projects" | "tokens";

const RANGES = [
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
  { label: "6m", days: 182 },
  { label: "1y", days: 365 },
];

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function metricValue(d: DayAgg, metric: Metric): number {
  if (metric === "activeTime") return d.activeMs;
  if (metric === "tokens") return d.tokensTotal;
  return d.threads;
}
function metricLabel(metric: Metric): string {
  if (metric === "activeTime") return "active time";
  if (metric === "tokens") return "tokens";
  return "threads";
}
function formatMetric(value: number, metric: Metric): string {
  if (metric === "activeTime") return formatDuration(value);
  if (metric === "tokens") return formatCount(value);
  return String(value);
}

function hourLabel(ms: number): string {
  const h = new Date(ms).getHours();
  const period = h < 12 ? "a" : "p";
  const hr = h % 12 === 0 ? 12 : h % 12;
  return `${hr}${period}`;
}

/** Animate 0 → target once, the first time a real value arrives. Later prop
 * changes (from realtime refetches) update instantly, so it never re-jitters. */
function useCountUp(target: number, durationMs = 450): number {
  const [display, setDisplay] = useState(0);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) {
      setDisplay(target);
      return;
    }
    started.current = true;
    const begin = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - begin) / durationMs);
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplay(target * eased);
      if (p < 1) raf = requestAnimationFrame(tick);
      else setDisplay(target);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, durationMs]);
  return display;
}

function prettyDate(date: string): string {
  const d = parseDate(date);
  return `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

// ---------------------------------------------------------------------------
// Data hook
// ---------------------------------------------------------------------------

function useOverview(days: number) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(() => {
    rpc.call("overview", { days }).then(
      (result) => {
        setData(result as Overview);
        setError(null);
      },
      (cause) => setError(cause instanceof Error ? cause.message : String(cause)),
    );
  }, [rpc, days]);

  useEffect(refetch, [refetch]);
  useRealtime("usage-changed", refetch);
  return { rpc, data, error, refetch };
}

// ---------------------------------------------------------------------------
// Small presentational pieces
// ---------------------------------------------------------------------------

function StatCard({
  icon,
  label,
  value,
  sub,
}: {
  icon: string;
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <Card className="usage-stat">
      <CardContent className="p-4">
        <div className="flex items-center gap-2 text-muted-foreground text-xs font-medium uppercase tracking-wide">
          <span aria-hidden>{icon}</span>
          {label}
        </div>
        <div className="mt-1 text-2xl font-semibold text-foreground tabular-nums">{value}</div>
        {sub ? <div className="text-xs text-muted-foreground mt-0.5">{sub}</div> : null}
      </CardContent>
    </Card>
  );
}

function SectionTitle({ children, hint }: { children: ReactNode; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between mb-3">
      <h3 className="text-sm font-semibold text-foreground">{children}</h3>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Heatmap
// ---------------------------------------------------------------------------

const CELL = 12;
const GAP = 3;

function Heatmap({
  daily,
  today,
  weekStart,
  metric,
}: {
  daily: DayAgg[];
  today: string;
  weekStart: 0 | 1;
  metric: Metric;
}) {
  const values = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of daily) m.set(d.date, metricValue(d, metric));
    return m;
  }, [daily, metric]);

  // ~26 weeks (half a year) fits most panels; horizontal scroll covers more.
  const weeks = Math.min(53, Math.max(12, Math.ceil((daily.length || 90) / 7) + 1));
  const heat = useMemo(
    () => buildHeatmap(values, today, weeks, weekStart),
    [values, today, weeks, weekStart],
  );

  const width = heat.weeks.length * (CELL + GAP) + 30;
  const height = 7 * (CELL + GAP) + 20;
  const rowLabels = weekStart === 1 ? [1, 3, 5] : [1, 3, 5]; // Mon, Wed, Fri

  return (
    <div className="usage-heatmap-scroll">
      <svg width={width} height={height} role="img" aria-label="Activity heatmap">
        {/* Month labels */}
        {heat.monthLabels.map((m) => (
          <text
            key={`${m.col}-${m.label}`}
            x={30 + m.col * (CELL + GAP)}
            y={9}
            className="usage-heat-label"
          >
            {m.label}
          </text>
        ))}
        {/* Weekday labels */}
        {rowLabels.map((row) => {
          const dow = (row + weekStart) % 7;
          return (
            <text key={row} x={0} y={20 + row * (CELL + GAP) + CELL - 2} className="usage-heat-label">
              {WEEKDAYS[dow].slice(0, 1)}
            </text>
          );
        })}
        {/* Cells */}
        {heat.weeks.map((week, col) =>
          week.map((cell, row) =>
            cell.inRange ? (
              <rect
                key={cell.date}
                x={30 + col * (CELL + GAP)}
                y={20 + row * (CELL + GAP)}
                width={CELL}
                height={CELL}
                rx={2}
                className={cn("usage-heat-cell", `usage-heat-l${cell.level}`)}
              >
                <title>
                  {prettyDate(cell.date)}: {formatMetric(cell.value, metric)} {metricLabel(metric)}
                </title>
              </rect>
            ) : null,
          ),
        )}
      </svg>
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground mt-1 pl-[30px]">
        <span>Less</span>
        {[0, 1, 2, 3, 4].map((l) => (
          <span key={l} className={cn("usage-heat-swatch", `usage-heat-l${l}`)} />
        ))}
        <span>More</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Timeline (grouped vertical bars)
// ---------------------------------------------------------------------------

type Group = "day" | "week" | "month";

function groupKey(date: string, group: Group, weekStart: 0 | 1): string {
  if (group === "day") return date;
  const d = parseDate(date);
  if (group === "month") return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  const dow = (d.getDay() - weekStart + 7) % 7;
  d.setDate(d.getDate() - dow);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function groupLabel(key: string, group: Group): string {
  if (group === "month") {
    const [y, m] = key.split("-").map(Number);
    return `${MONTHS_SHORT[m - 1]} ${String(y).slice(2)}`;
  }
  const d = parseDate(key);
  return `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`;
}

function Timeline({
  daily,
  metric,
  weekStart,
}: {
  daily: DayAgg[];
  metric: Metric;
  weekStart: 0 | 1;
}) {
  const [group, setGroup] = useState<Group>("day");

  const bars = useMemo(() => {
    const map = new Map<string, number>();
    for (const d of daily) {
      const key = groupKey(d.date, group, weekStart);
      map.set(key, (map.get(key) ?? 0) + metricValue(d, metric));
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [daily, group, weekStart, metric]);

  const max = bars.reduce((m, [, v]) => Math.max(m, v), 0) || 1;

  return (
    <div>
      <div className="flex gap-1 mb-3">
        {(["day", "week", "month"] as Group[]).map((g) => (
          <Button
            key={g}
            size="sm"
            variant={group === g ? "secondary" : "ghost"}
            onClick={() => setGroup(g)}
          >
            {g[0].toUpperCase() + g.slice(1)}
          </Button>
        ))}
      </div>
      <div className="usage-bars">
        {bars.map(([key, value]) => (
          <div key={key} className="usage-bar-col" title={`${groupLabel(key, group)}: ${formatMetric(value, metric)}`}>
            <div className="usage-bar-track">
              <div
                className="usage-bar-fill"
                style={{ height: `${Math.max(2, (value / max) * 100)}%` }}
              />
            </div>
          </div>
        ))}
      </div>
      <div className="text-xs text-muted-foreground mt-2">
        {formatMetric(max, metric)} peak · {metricLabel(metric)} per {group}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

function Projects({ projects, metric }: { projects: ProjectAgg[]; metric: Metric }) {
  const value = (p: ProjectAgg) => (metric === "activeTime" ? p.activeMs : p.threads);
  const max = projects.reduce((m, p) => Math.max(m, value(p)), 0) || 1;

  if (projects.length === 0) {
    return <p className="text-sm text-muted-foreground">No project activity in this range yet.</p>;
  }

  return (
    <div className="space-y-3">
      {projects.map((p) => (
        <div key={p.projectId}>
          <div className="flex items-baseline justify-between text-sm mb-1">
            <span className="font-medium text-foreground truncate">{p.name}</span>
            <span className="text-muted-foreground tabular-nums text-xs">
              {formatDuration(p.activeMs)} · {p.threads} threads · {p.days}d
            </span>
          </div>
          <div className="usage-hbar-track">
            <div className="usage-hbar-fill" style={{ width: `${Math.max(2, (value(p) / max) * 100)}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Achievements
// ---------------------------------------------------------------------------

function Achievements({ totals, longestStreak, currentStreak }: { totals: Totals; longestStreak: number; currentStreak: number }) {
  const milestones = useMemo(
    () => computeMilestones(totals, { current: currentStreak, longest: longestStreak }),
    [totals, currentStreak, longestStreak],
  );
  const badges = useMemo(
    () => computeBadges(totals, { current: currentStreak, longest: longestStreak }),
    [totals, currentStreak, longestStreak],
  );

  return (
    <div className="grid gap-6 md:grid-cols-2">
      <div>
        <SectionTitle>Milestones</SectionTitle>
        <div className="space-y-3">
          {milestones.map((m) => (
            <div key={m.id}>
              <div className="flex justify-between text-xs mb-1">
                <span className="text-foreground">{m.label}</span>
                <span className="text-muted-foreground tabular-nums">
                  {m.value}{m.unit} / {m.target}{m.unit} {m.done ? "✓" : ""}
                </span>
              </div>
              <div className="usage-hbar-track">
                <div
                  className="usage-hbar-fill"
                  style={{ width: `${Math.min(100, (m.value / m.target) * 100)}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div>
        <SectionTitle hint={`${badges.filter((b) => b.earned).length}/${badges.length}`}>Badges</SectionTitle>
        <div className="grid grid-cols-2 gap-2">
          {badges.map((b) => (
            <div
              key={b.id}
              className={cn("usage-badge", b.earned ? "usage-badge-on" : "usage-badge-off")}
              title={b.description}
            >
              <span className="text-lg" aria-hidden>{b.icon}</span>
              <div className="min-w-0">
                <div className="text-xs font-medium text-foreground truncate">{b.label}</div>
                <div className="text-[11px] text-muted-foreground truncate">{b.description}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tokens (optional secondary view)
// ---------------------------------------------------------------------------

function Tokens({ daily, providers }: { daily: DayAgg[]; providers: { providerId: string; sessions: number }[] }) {
  const bars = daily.filter((d) => d.tokensTotal > 0);
  const max = bars.reduce((m, d) => Math.max(m, d.tokensTotal), 0) || 1;
  const total = daily.reduce((s, d) => s + d.tokensTotal, 0);

  if (total === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No token data captured yet. New sessions will record token deltas while tracking is on.
      </p>
    );
  }

  return (
    <div className="space-y-5">
      <div className="text-sm text-muted-foreground">
        <span className="text-2xl font-semibold text-foreground tabular-nums">{formatCount(total)}</span> tokens in range
      </div>
      <div className="usage-bars">
        {daily.map((d) => (
          <div key={d.date} className="usage-bar-col" title={`${prettyDate(d.date)}: ${formatCount(d.tokensTotal)} tokens`}>
            <div className="usage-bar-track">
              <div className="usage-bar-fill" style={{ height: `${Math.max(0, (d.tokensTotal / max) * 100)}%` }} />
            </div>
          </div>
        ))}
      </div>
      <div>
        <SectionTitle>By provider</SectionTitle>
        <div className="flex flex-wrap gap-2">
          {providers.map((p) => (
            <span key={p.providerId} className="usage-chip">
              {p.providerId} · {p.sessions}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Today — the glanceable "where am I in the day" block
// ---------------------------------------------------------------------------

function TodayBand({ sessions, now }: { sessions: { startedAt: number; endedAt: number }[]; now: number }) {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const HOUR = 3_600_000;

  const winStart = useMemo(() => {
    const floorToHour = (ms: number) => Math.floor(ms / HOUR) * HOUR;
    const base = sessions.length > 0 ? Math.min(...sessions.map((s) => s.startedAt)) : now - 4 * HOUR;
    return Math.max(dayStart.getTime(), floorToHour(base));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, now]);
  const winEnd = Math.max(winStart + HOUR, Math.ceil(now / HOUR) * HOUR);
  const span = winEnd - winStart;
  const pct = (t: number) => Math.min(100, Math.max(0, ((t - winStart) / span) * 100));

  const ticks: { left: number; label: string }[] = [];
  for (let t = winStart; t <= winEnd; t += 3 * HOUR) ticks.push({ left: pct(t), label: hourLabel(t) });

  return (
    <div className="usage-band-wrap">
      <div className="usage-band">
        {sessions.map((s, i) => (
          <div
            key={i}
            className="usage-band-seg"
            style={{ left: `${pct(s.startedAt)}%`, width: `${Math.max(0.8, pct(s.endedAt) - pct(s.startedAt))}%` }}
          />
        ))}
        <div className="usage-band-now" style={{ left: `${pct(now)}%` }} />
      </div>
      <div className="usage-band-axis">
        {ticks.map((t, i) => (
          <span key={i} className="usage-band-tick" style={{ left: `${t.left}%` }}>
            {t.label}
          </span>
        ))}
      </div>
    </div>
  );
}

function Readout({ label, value }: { label: string; value: string }) {
  return (
    <div className="usage-readout">
      <div className="usage-readout-value tabular-nums">{value}</div>
      <div className="usage-readout-label">{label}</div>
    </div>
  );
}

function TodayBlock({
  today,
  day,
  activeMs,
  sessions,
  trackTokens,
}: {
  today: string;
  day: DayAgg;
  activeMs: number;
  sessions: { startedAt: number; endedAt: number }[];
  trackTokens: boolean;
}) {
  const aMs = useCountUp(activeMs);
  const th = useCountUp(day.threads);
  const pr = useCountUp(day.projects);
  const tk = useCountUp(day.tokensTotal);
  const now = Date.now();

  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-baseline justify-between mb-3">
          <h3 className="text-sm font-semibold text-foreground">Today</h3>
          <span className="text-xs text-muted-foreground">{prettyDate(today)}</span>
        </div>
        <div className="usage-today">
          <TodayBand sessions={sessions} now={now} />
          <div className="usage-readouts">
            <Readout label="Active" value={formatDuration(Math.round(aMs))} />
            <Readout label="Threads" value={String(Math.round(th))} />
            <Readout label="Projects" value={String(Math.round(pr))} />
            {trackTokens ? <Readout label="Tokens" value={formatCount(Math.round(tk))} /> : null}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

function UsagePage() {
  const [rangeDays, setRangeDays] = useState(90);
  const [metric, setMetric] = useState<Metric>("activeTime");
  const [tab, setTab] = useState<TabId>("overview");
  const { rpc, data, error } = useOverview(rangeDays);
  const settings = useSettings();
  const nudgesEnabled = settings.values?.nudges !== false;

  const streak = useMemo(() => {
    if (!data) return { current: 0, longest: 0 };
    return computeStreak(new Set(data.activeDates), data.today);
  }, [data]);

  const nudge = useMemo(() => {
    if (!data || !nudgesEnabled) return null;
    const todayActive = data.activeDates.includes(data.today);
    return computeNudge(data.totals, streak, data.todayActiveMs, todayActive);
  }, [data, streak, nudgesEnabled]);

  const backfill = useCallback(() => {
    rpc.call("recompute", { backfill: true }).then(
      (r) => toast.success(`Imported ${r.backfilled} thread(s) from history.`),
      (e) => toast.error(e instanceof Error ? e.message : String(e)),
    );
  }, [rpc]);

  if (error) {
    return <div className="p-6 text-sm text-destructive">Failed to load activity: {error}</div>;
  }
  if (!data) {
    return <div className="p-6 text-sm text-muted-foreground">Loading activity…</div>;
  }

  const rangeActiveMs = data.daily.reduce((s, d) => s + d.activeMs, 0);
  const rangeThreads = data.daily.reduce((s, d) => s + d.threads, 0);
  const todayRow: DayAgg =
    data.daily.find((d) => d.date === data.today) ??
    { date: data.today, threads: 0, sessions: 0, activeMs: 0, turns: 0, projects: 0, tokensTotal: 0 };

  const tabs: { id: TabId; label: string }[] = [
    { id: "overview", label: "Overview" },
    { id: "timeline", label: "Timeline" },
    { id: "projects", label: "Projects" },
    ...(data.trackTokens ? [{ id: "tokens" as TabId, label: "Tokens" }] : []),
  ];

  return (
    <div className="usage-root mx-auto w-full max-w-5xl p-4 md:p-6 space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">AI Activity</h2>
          <p className="text-sm text-muted-foreground">How you work with AI — stored locally, just for you.</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="usage-segmented">
            {RANGES.map((r) => (
              <button
                key={r.days}
                className={cn("usage-seg", rangeDays === r.days && "usage-seg-on")}
                onClick={() => setRangeDays(r.days)}
              >
                {r.label}
              </button>
            ))}
          </div>
          <div className="usage-segmented">
            <button className={cn("usage-seg", metric === "activeTime" && "usage-seg-on")} onClick={() => setMetric("activeTime")}>
              Time
            </button>
            <button className={cn("usage-seg", metric === "threads" && "usage-seg-on")} onClick={() => setMetric("threads")}>
              Threads
            </button>
            {data.trackTokens ? (
              <button className={cn("usage-seg", metric === "tokens" && "usage-seg-on")} onClick={() => setMetric("tokens")}>
                Tokens
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {/* Today */}
      <TodayBlock
        today={data.today}
        day={todayRow}
        activeMs={data.todayActiveMs}
        sessions={data.todaySessions}
        trackTokens={data.trackTokens}
      />

      {/* Nudge */}
      {nudge ? (
        <div className="usage-nudge">
          <span aria-hidden>💡</span>
          <span>{nudge}</span>
        </div>
      ) : null}

      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard icon="🔥" label="Current streak" value={`${streak.current}d`} sub={`Best: ${streak.longest}d`} />
        <StatCard icon="⏱️" label={`Active (${rangeDays}d)`} value={formatDuration(rangeActiveMs)} sub={`${rangeThreads} threads`} />
        <StatCard icon="🧵" label="All-time threads" value={String(data.totals.threads)} sub={`${data.totals.turns} turns`} />
        <StatCard icon="📁" label="Projects" value={String(data.totals.projects)} sub={`${data.totals.providers} providers`} />
      </div>

      {/* Tabs */}
      <div className="usage-tabs">
        {tabs.map((t) => (
          <button
            key={t.id}
            className={cn("usage-tab", tab === t.id && "usage-tab-on")}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "overview" ? (
        <div className="space-y-6">
          <Card>
            <CardContent className="p-4">
              <SectionTitle hint={`${metricLabel(metric)} · last ${rangeDays} days`}>Activity calendar</SectionTitle>
              <Heatmap daily={data.daily} today={data.today} weekStart={data.weekStart} metric={metric} />
            </CardContent>
          </Card>
          <Card>
            <CardContent className="p-4">
              <Achievements totals={data.totals} currentStreak={streak.current} longestStreak={streak.longest} />
            </CardContent>
          </Card>
        </div>
      ) : null}

      {tab === "timeline" ? (
        <Card>
          <CardContent className="p-4">
            <SectionTitle hint={`${metricLabel(metric)}`}>Timeline</SectionTitle>
            <Timeline daily={data.daily} metric={metric} weekStart={data.weekStart} />
          </CardContent>
        </Card>
      ) : null}

      {tab === "projects" ? (
        <Card>
          <CardContent className="p-4">
            <SectionTitle hint={`${data.projects.length} projects · last ${rangeDays} days`}>Across projects</SectionTitle>
            <Projects projects={data.projects} metric={metric} />
          </CardContent>
        </Card>
      ) : null}

      {tab === "tokens" ? (
        <Card>
          <CardContent className="p-4">
            <SectionTitle hint="optional · secondary">Token usage</SectionTitle>
            <Tokens daily={data.daily} providers={data.providers} />
          </CardContent>
        </Card>
      ) : null}

      {/* Footer */}
      <div className="flex items-center justify-between text-xs text-muted-foreground pt-2">
        <span>Data is stored locally in this plugin's database. Nothing leaves your machine.</span>
        <Button size="sm" variant="outline" onClick={backfill}>
          Import history
        </Button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "activity",
    title: "AI Activity",
    icon: "BarChart3",
    path: "activity",
    component: UsagePage,
  });
});
