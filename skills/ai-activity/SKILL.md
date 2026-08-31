---
name: ai-activity
description: Report the user's AI activity — streaks, active time, threads started, projects, and (optionally) tokens — via the `bb usage` command. Use when the user asks how much they've used AI, about their streak, daily/weekly activity, or which projects they worked in.
---

# AI Activity

The Usage plugin tracks how the user works with AI (not just tokens) and stores
everything locally. Read it through the `bb usage` command; add `--json` for
machine-readable output.

- `bb usage today` — today's threads started, active time, turns, projects.
- `bb usage streak` — current and longest consecutive-day streaks.
- `bb usage stats` — all-time totals (threads, active time, turns, active days,
  projects, providers, best streak).
- `bb usage backfill` — import existing thread history into the tracker (run
  once after installing so the calendar isn't empty).

The rich calendar heatmap, timeline, cross-project comparison, badges and
milestones live in the **AI Activity** page in the left sidebar.

When the user asks about their usage patterns, prefer `bb usage stats --json`
or `bb usage today --json` and summarize the numbers plainly. Active time is
measured from when a thread starts working to when it goes idle. Token metrics
are optional and off by default.
