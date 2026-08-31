# AI Activity (bb-plugin-usage)

A GitHub-style activity dashboard for how you work with AI — not just token
counting. It shows a calendar heatmap, a timeline, cross-project comparison,
and healthy-usage gamification (streaks, badges, milestones, gentle nudges).

Open it from the **AI Activity** page in the left sidebar, or query it from a
shell with `bb usage`.

## What it tracks

The primary signal is *activity*, derived from BB thread lifecycle events:

- **Threads started** per day and per project
- **Active time** — measured from when a thread starts working (`active`) to
  when it goes idle
- **Turns** completed
- **Projects touched** per day, and **providers** used
- **Streaks**, **badges**, and **milestone** progress

**Tokens are optional and secondary.** Turn on *Track token usage* in the
plugin settings to record per-session token deltas (captured from
`thread/tokenUsage/updated` events) and reveal the **Tokens** tab.

## CLI

```
bb usage today       # today's threads, active time, turns, projects
bb usage streak      # current and longest streaks
bb usage stats       # all-time totals
bb usage backfill    # import existing thread history (run once after install)
```

Add `--json` to any command for machine-readable output. An `ai-activity`
skill teaches agents to use these.

## Data collection & storage (recommendation)

Everything is **local, on your machine**: raw activity lives in the plugin's
own SQLite database at `<dataDir>/plugins/usage/data.db`, with small cursors
(open intervals, token baselines) in the plugin key-value store. There are no
network calls, no server, and no telemetry.

Two tables hold the raw signal:

- `thread_meta` — first-seen record per thread (project, provider, created-at)
- `sessions` — one row per `active → idle/failed` interval (active time, turns,
  outcome, optional token deltas)

All daily/weekly/monthly views are aggregated **live** with SQL `GROUP BY`, so
every number is always re-derivable from these two tables — there is no rollup
cache to fall out of sync.

**Privacy considerations.** Project and provider *ids* are stored; prompt
content is never read or stored. Token tracking is opt-in. Because data is
local, uninstalling the plugin and deleting its data directory removes
everything.

## Architecture (modular by design)

| File          | Responsibility                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `metrics.ts`  | Pure functions: dates, heatmap grid, streaks, badges/milestones, nudges, formatting. No I/O — imported by both backend and frontend, unit-tested. |
| `db.ts`       | SQLite schema (append-only migrations), writes, and live aggregations.                                                                            |
| `contract.ts` | Shared RPC contract (types only cross to the frontend).                                                                                           |
| `server.ts`   | Wiring: lifecycle event hooks, settings, RPC, `bb usage` CLI, midnight rollover schedule, history backfill.                                       |
| `app.tsx`     | The dashboard UI — hand-rolled SVG/CSS charts that follow the theme.                                                                              |

**Adding a new metric or visualization** is intentionally small:

1. Add columns/queries in `db.ts` (new migration statement appended to the end).
2. Extend the `overview` output schema in `contract.ts`.
3. Add a pure calculation to `metrics.ts` (with a test).
4. Render a new tab/section in `app.tsx`.

The lifecycle hooks and storage stay untouched.

## Develop

```
npm install
npm test            # vitest: metrics + db aggregation
bb plugin build     # emits dist/
bb plugin install . # register in place
bb plugin dev       # rebuild + reload on save
```
