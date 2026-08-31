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
  experimental_useProviders,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./server";
import {
  buildHeatmap,
  computeBadges,
  computeMilestones,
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
  providers: Harness[];
  models: ModelUsage[];
};

type Harness = {
  providerId: string;
  threads: number;
  sessions: number;
  activeMs: number;
  turns: number;
  tokensTotal: number;
};

type ModelUsage = {
  model: string;
  threads: number;
  sessions: number;
  activeMs: number;
  turns: number;
  tokensTotal: number;
};

type Metric = "activeTime" | "threads" | "tokens";
type TabId = "calendar" | "timeline" | "projects" | "harness";

/** id → display name + themed icon url, from the host's provider roster. */
type ProviderInfo = Map<string, { name: string; logoUrl: string | null }>;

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
function shortDate(date: string): string {
  const d = parseDate(date);
  return `${MONTHS_SHORT[d.getMonth()]} ${d.getDate()}`;
}
function clockTime(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours();
  const m = d.getMinutes();
  const period = h < 12 ? "a" : "p";
  const hr = h % 12 === 0 ? 12 : h % 12;
  return `${hr}:${String(m).padStart(2, "0")}${period}`;
}
/** "38m" | "3 threads" | "17.2M tokens" — the metric with its own unit. */
function describeMetric(value: number, metric: Metric): string {
  if (metric === "activeTime") return formatDuration(value);
  if (metric === "tokens") return `${formatCount(value)} tokens`;
  return `${value} ${value === 1 ? "thread" : "threads"}`;
}
/** The bare metric value for the big hero number (no unit word). */
function bigMetric(value: number, metric: Metric): string {
  if (metric === "activeTime") return formatDuration(value);
  if (metric === "tokens") return formatCount(value);
  return String(value);
}
/** The metric's noun for captions: "active time" | "threads" | "tokens". */
function metricNoun(metric: Metric): string {
  if (metric === "activeTime") return "active time";
  if (metric === "tokens") return "tokens";
  return "threads";
}
/** "claude-opus-4-8[1m]" → "Opus 4.8", "gpt-5.6-sol" → "GPT 5.6 Sol". */
function prettyModel(id: string): string {
  const cleaned = id.replace(/\[[^\]]*\]/g, "");
  const tokens = cleaned.split(/[-_]/).filter(Boolean);
  const merged: string[] = [];
  for (const tok of tokens) {
    const last = merged[merged.length - 1];
    if (/^\d+$/.test(tok) && last !== undefined && /^[\d.]+$/.test(last)) {
      merged[merged.length - 1] = `${last}.${tok}`;
    } else {
      merged.push(tok);
    }
  }
  const vendorDrop = new Set(["claude", "anthropic"]);
  const words = merged.length > 1 && vendorDrop.has(merged[0].toLowerCase()) ? merged.slice(1) : merged;
  return words
    .map((w) => {
      const lw = w.toLowerCase();
      if (lw === "gpt") return "GPT";
      if (/^[\d.]+$/.test(w)) return w;
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

function usageValue(x: { activeMs: number; tokensTotal: number; threads: number }, metric: Metric): number {
  if (metric === "activeTime") return x.activeMs;
  if (metric === "tokens") return x.tokensTotal;
  return x.threads;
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

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-muted-foreground text-xs font-medium uppercase tracking-wide">{label}</div>
        <div className="mt-2 text-[26px] font-semibold text-foreground tabular-nums leading-none">{value}</div>
        <div className="text-xs text-muted-foreground mt-1.5 min-h-[1rem]">{sub ?? ""}</div>
      </CardContent>
    </Card>
  );
}

/** Chart header: title on the left, a live readout on the right (default
 * aggregate, or the hovered item) — reusing the otherwise-wasted top space. */
function ChartHead({ title, readout }: { title: string; readout: string }) {
  return (
    <div className="usage-chart-head">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      <span className="usage-chart-readout tabular-nums">{readout}</span>
    </div>
  );
}

/** A provider glyph drawn as a currentColor mask, so it follows the theme. */
function ProviderIcon({ url, className }: { url: string | null; className?: string }) {
  if (!url) return null;
  return (
    <span
      className={cn("usage-provider-icon", className)}
      style={{ maskImage: `url(${url})`, WebkitMaskImage: `url(${url})` }}
      aria-hidden
    />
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

const GAP = 3;
const GUTTER = 26; // left column for weekday labels
const MIN_CELL = 10;
const MAX_CELL = 14;

function Heatmap({
  daily,
  days,
  today,
  weekStart,
  metric,
}: {
  daily: DayAgg[];
  days: number;
  today: string;
  weekStart: 0 | 1;
  metric: Metric;
}) {
  const values = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of daily) m.set(d.date, metricValue(d, metric));
    return m;
  }, [daily, metric]);

  // Span the selected range so the calendar grows with it (capped at a year).
  const weeks = Math.min(53, Math.max(9, Math.ceil(days / 7) + 1));
  const heat = useMemo(
    () => buildHeatmap(values, today, weeks, weekStart),
    [values, today, weeks, weekStart],
  );

  // Measure the container so cells grow to fill the available width.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => setContainerWidth(entries[0].contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const cols = heat.weeks.length;
  const fit = containerWidth > 0 ? Math.floor((containerWidth - GUTTER) / cols) - GAP : 15;
  const cellSize = Math.max(MIN_CELL, Math.min(MAX_CELL, fit));

  const width = cols * (cellSize + GAP) + GUTTER;
  const height = 7 * (cellSize + GAP) + 20;
  const rowLabels = [1, 3, 5]; // Mon, Wed, Fri

  const [hover, setHover] = useState<string | null>(null);

  // Default readout: total for the range + how many days were active.
  const totalInRange = daily.reduce((s, d) => s + metricValue(d, metric), 0);
  const activeDays = daily.filter((d) => metricValue(d, metric) > 0).length;
  const defaultReadout = `${describeMetric(totalInRange, metric)} · ${activeDays} active days`;
  const readout = hover
    ? `${shortDate(hover)} · ${describeMetric(values.get(hover) ?? 0, metric)}`
    : defaultReadout;

  return (
    <div>
      <ChartHead title="Activity" readout={readout} />
      <div className="usage-heatmap-scroll" ref={scrollRef}>
        <svg width={width} height={height} role="img" aria-label="Activity heatmap">
          {heat.monthLabels.map((m) => (
            <text key={`${m.col}-${m.label}`} x={GUTTER + m.col * (cellSize + GAP)} y={9} className="usage-heat-label">
              {m.label}
            </text>
          ))}
          {rowLabels.map((row) => {
            const dow = (row + weekStart) % 7;
            return (
              <text key={row} x={0} y={20 + row * (cellSize + GAP) + cellSize - 2} className="usage-heat-label">
                {WEEKDAYS[dow].slice(0, 1)}
              </text>
            );
          })}
          {heat.weeks.map((week, col) =>
            week.map((cell, row) =>
              cell.inRange ? (
                <rect
                  key={cell.date}
                  x={GUTTER + col * (cellSize + GAP)}
                  y={20 + row * (cellSize + GAP)}
                  width={cellSize}
                  height={cellSize}
                  rx={2}
                  className={cn("usage-heat-cell", `usage-heat-l${cell.level}`)}
                  onMouseEnter={() => setHover(cell.date)}
                  onMouseLeave={() => setHover((h) => (h === cell.date ? null : h))}
                />
              ) : null,
            ),
          )}
        </svg>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground mt-1 pl-[26px]">
          <span>Less</span>
          {[0, 1, 2, 3, 4].map((l) => (
            <span key={l} className={cn("usage-heat-swatch", `usage-heat-l${l}`)} />
          ))}
          <span>More</span>
        </div>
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
  const total = bars.reduce((s, [, v]) => s + v, 0);
  const [hover, setHover] = useState<string | null>(null);
  const hovered = hover ? bars.find(([k]) => k === hover) : undefined;
  const readout = hovered
    ? `${groupLabel(hovered[0], group)} · ${describeMetric(hovered[1], metric)}`
    : `${describeMetric(total, metric)} · per ${group}`;

  // ~6 evenly-spaced x-axis labels, always including the last bucket.
  const tickStep = Math.max(1, Math.ceil(bars.length / 6));
  const showTick = (i: number) => i === bars.length - 1 || (bars.length - 1 - i) % tickStep === 0;

  return (
    <div>
      <div className="usage-chart-head">
        <div className="usage-segmented">
          {(["day", "week", "month"] as Group[]).map((g) => (
            <button key={g} className={cn("usage-seg", group === g && "usage-seg-on")} onClick={() => setGroup(g)}>
              {g[0].toUpperCase() + g.slice(1)}
            </button>
          ))}
        </div>
        <span className="usage-chart-readout tabular-nums">{readout}</span>
      </div>
      <div className="usage-bars-scroll">
        <div className="usage-bars">
          {bars.map(([key, value]) => (
            <div
              key={key}
              className="usage-bar-col"
              onMouseEnter={() => setHover(key)}
              onMouseLeave={() => setHover((h) => (h === key ? null : h))}
            >
              <div className="usage-bar-track">
                <div
                  className={cn("usage-bar-fill", hover === key && "usage-bar-fill-on")}
                  style={{ height: `${Math.max(2, (value / max) * 100)}%` }}
                />
              </div>
            </div>
          ))}
        </div>
        <div className="usage-bar-axis">
          {bars.map(([key], i) => (
            <div key={key} className="usage-bar-axis-cell">
              {showTick(i) ? <span className="usage-bar-axis-label">{groupLabel(key, group)}</span> : null}
            </div>
          ))}
        </div>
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
// Harness — how your work splits across agents/models, by the chosen metric
// ---------------------------------------------------------------------------

type BreakdownBy = "harness" | "model";

interface BreakItem {
  key: string;
  name: string;
  logoUrl: string | null;
  value: number;
  any: number; // total activity across all metrics — keeps the set consistent
}

function HarnessView({
  providers,
  models,
  metric,
  providerInfo,
}: {
  providers: Harness[];
  models: ModelUsage[];
  metric: Metric;
  providerInfo: ProviderInfo;
}) {
  const [by, setBy] = useState<BreakdownBy>("harness");
  const [hover, setHover] = useState<string | null>(null);

  // Keep the SAME set of harnesses/models across every metric (sorted by the
  // selected one) so switching Time/Threads/Tokens never changes which rows
  // appear — a row simply shows "—" when it has no data for that metric yet.
  const anyValue = (x: { activeMs: number; tokensTotal: number; threads: number }) =>
    x.activeMs + x.tokensTotal + x.threads;
  const items: BreakItem[] = (
    by === "harness"
      ? providers.map((p) => ({
          key: p.providerId,
          name: providerInfo.get(p.providerId)?.name ?? p.providerId,
          logoUrl: providerInfo.get(p.providerId)?.logoUrl ?? null,
          value: usageValue(p, metric),
          any: anyValue(p),
        }))
      : models.map((m) => ({
          key: m.model,
          name: prettyModel(m.model),
          logoUrl: null,
          value: usageValue(m, metric),
          any: anyValue(m),
        }))
  )
    .filter((x) => x.any > 0)
    .sort((a, b) => b.value - a.value || b.any - a.any);

  const total = items.reduce((s, x) => s + x.value, 0);
  const denom = total || 1;
  const hovered = hover ? items.find((x) => x.key === hover) : undefined;

  const toggle = (
    <div className="usage-chart-head">
      <div className="usage-segmented">
        <button className={cn("usage-seg", by === "harness" && "usage-seg-on")} onClick={() => setBy("harness")}>
          Harness
        </button>
        <button className={cn("usage-seg", by === "model" && "usage-seg-on")} onClick={() => setBy("model")}>
          Model
        </button>
      </div>
    </div>
  );

  if (items.length === 0) {
    return (
      <div>
        {toggle}
        <p className="text-sm text-muted-foreground">
          {by === "model"
            ? "No model data yet — it's captured as you run threads."
            : "No harness activity in this range yet."}
        </p>
      </div>
    );
  }

  const hasMetric = total > 0;

  return (
    <div>
      {toggle}
      <div className="mb-5">
        <div className="usage-bignum tabular-nums">
          {hovered ? (hovered.value > 0 ? bigMetric(hovered.value, metric) : "—") : hasMetric ? bigMetric(total, metric) : "—"}
        </div>
        <div className="text-xs text-muted-foreground mt-1">
          {hovered ? `${metricNoun(metric)} · ${hovered.name}` : `${metricNoun(metric)} in range`}
        </div>
      </div>
      <div className="usage-share">
        {items.map((x, i) => (
          <div
            key={x.key}
            className={cn("usage-share-seg", `usage-share-${i % 5}`)}
            style={{ width: `${(x.value / denom) * 100}%` }}
            onMouseEnter={() => setHover(x.key)}
            onMouseLeave={() => setHover((h) => (h === x.key ? null : h))}
          />
        ))}
      </div>
      <div className="mt-4 space-y-2">
        {items.map((x, i) => (
          <div
            key={x.key}
            className="flex items-center gap-2 text-sm"
            onMouseEnter={() => setHover(x.key)}
            onMouseLeave={() => setHover((h) => (h === x.key ? null : h))}
          >
            <span className={cn("usage-share-dot", `usage-share-${i % 5}`)} aria-hidden />
            {x.logoUrl ? <ProviderIcon url={x.logoUrl} /> : null}
            <span className="text-foreground">{x.name}</span>
            <span className="ml-auto text-muted-foreground tabular-nums text-xs">
              {x.value > 0 ? `${describeMetric(x.value, metric)} · ${Math.round((x.value / denom) * 100)}%` : "—"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Today — the glanceable "where am I in the day" block
// ---------------------------------------------------------------------------

function TodayBand({
  sessions,
  now,
  onHover,
}: {
  sessions: { startedAt: number; endedAt: number }[];
  now: number;
  onHover: (index: number | null) => void;
}) {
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
            onMouseEnter={() => onHover(i)}
            onMouseLeave={() => onHover(null)}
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
  const [hover, setHover] = useState<number | null>(null);

  const hovered = hover !== null ? sessions[hover] : undefined;
  const headRight = hovered
    ? `${clockTime(hovered.startedAt)}–${clockTime(hovered.endedAt)} · ${formatDuration(hovered.endedAt - hovered.startedAt)}`
    : prettyDate(today);

  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-baseline justify-between mb-3">
          <h3 className="text-sm font-semibold text-foreground">Today</h3>
          <span className="text-xs text-muted-foreground tabular-nums">{headRight}</span>
        </div>
        <div className="usage-today">
          <TodayBand sessions={sessions} now={now} onHover={setHover} />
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
  const [rangeDays, setRangeDays] = useState(182);
  const [metric, setMetric] = useState<Metric>("activeTime");
  const [tab, setTab] = useState<TabId>("calendar");
  const { rpc, data, error } = useOverview(rangeDays);

  const providersState = experimental_useProviders();
  const providerInfo: ProviderInfo = useMemo(() => {
    const m: ProviderInfo = new Map();
    for (const p of providersState.providers) m.set(p.id, { name: p.displayName, logoUrl: p.logoUrl });
    return m;
  }, [providersState.providers]);

  const streak = useMemo(() => {
    if (!data) return { current: 0, longest: 0 };
    return computeStreak(new Set(data.activeDates), data.today);
  }, [data]);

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

  const todayRow: DayAgg =
    data.daily.find((d) => d.date === data.today) ??
    { date: data.today, threads: 0, sessions: 0, activeMs: 0, turns: 0, projects: 0, tokensTotal: 0 };

  const tabs: { id: TabId; label: string }[] = [
    { id: "calendar", label: "Activity" },
    { id: "timeline", label: "Timeline" },
    { id: "projects", label: "Projects" },
    { id: "harness", label: "Harness" },
  ];

  return (
    <div className="usage-scroll">
      <div className="usage-root mx-auto w-full max-w-4xl p-4 md:p-6 space-y-5">
        {/* Header */}
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-xl font-semibold text-foreground">Ship Streak</h2>
          <Button size="sm" variant="outline" onClick={backfill}>
            Import history
          </Button>
        </div>

        {/* Today */}
        <TodayBlock
          today={data.today}
          day={todayRow}
          activeMs={data.todayActiveMs}
          sessions={data.todaySessions}
          trackTokens={data.trackTokens}
        />

        {/* Divider into the all-time section */}
        <div className="usage-divider">
          <span className="usage-divider-label">All-time</span>
        </div>

        {/* All-time summary cards */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <StatCard label="Current streak" value={`${streak.current}d`} sub={`Best ${streak.longest}d`} />
          <StatCard label="Active time" value={formatDuration(data.totals.activeMs)} sub={`${data.totals.activeDays} active days`} />
          <StatCard label="Threads" value={String(data.totals.threads)} sub={`${data.totals.turns} turns`} />
          <StatCard label="Projects" value={String(data.totals.projects)} sub={`${data.totals.providers} harnesses`} />
        </div>

        {/* History: tabs + the controls that drive them, co-located */}
        <div className="usage-controls">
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
              {data.trackTokens ? (
                <button className={cn("usage-seg", metric === "tokens" && "usage-seg-on")} onClick={() => setMetric("tokens")}>
                  Tokens
                </button>
              ) : null}
              <button className={cn("usage-seg", metric === "threads" && "usage-seg-on")} onClick={() => setMetric("threads")}>
                Threads
              </button>
              <button className={cn("usage-seg", metric === "activeTime" && "usage-seg-on")} onClick={() => setMetric("activeTime")}>
                Time
              </button>
            </div>
          </div>
        </div>

        {tab === "calendar" ? (
          <div className="space-y-5">
            <Card>
              <CardContent className="p-4">
                <Heatmap daily={data.daily} days={rangeDays} today={data.today} weekStart={data.weekStart} metric={metric} />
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
              <Timeline daily={data.daily} metric={metric} weekStart={data.weekStart} />
            </CardContent>
          </Card>
        ) : null}

        {tab === "projects" ? (
          <Card>
            <CardContent className="p-4">
              <ChartHead title="Across projects" readout={`${data.projects.length} projects`} />
              <Projects projects={data.projects} metric={metric} />
            </CardContent>
          </Card>
        ) : null}

        {tab === "harness" ? (
          <Card>
            <CardContent className="p-4">
              <HarnessView providers={data.providers} models={data.models} metric={metric} providerInfo={providerInfo} />
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "activity",
    title: "Ship Streak",
    icon: "BarChart3",
    path: "activity",
    component: UsagePage,
  });
});
