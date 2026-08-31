// bb-plugin-usage — backend entry.
//
// Tracks *activity* (not just tokens): threads started, active time, turns,
// projects touched, providers used — all derived from BB thread lifecycle
// events and stored locally in the plugin's own SQLite. Tokens are an opt-in
// secondary metric captured from thread token-usage events.
//
// Privacy: everything stays in <dataDir>/plugins/usage/data.db on this
// machine. No network calls, no server, no telemetry.
import { type BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract } from "./contract";
import {
  activeDates,
  backfillSessionModels,
  computeTotals,
  dailyAgg,
  getThreadMeta,
  insertSession,
  migrations,
  modelAgg,
  projectAgg,
  providerAgg,
  sessionsOn,
  setThreadModel,
  upsertThreadMeta,
  type SessionRow,
} from "./db";
import {
  computeStreak,
  formatCount,
  formatDuration,
  toLocalDate,
} from "./metrics";

const CHANGED = "usage-changed";

interface OpenInterval {
  startedAt: number;
  projectId: string;
  providerId: string;
}

interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export { rpcContract };

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("loaded");

  const settings = bb.settings.define({
    trackTokens: {
      type: "boolean",
      label: "Track token usage",
      default: true,
    },
    nudges: {
      type: "boolean",
      label: "Show gentle nudges (streaks, break reminders)",
      default: true,
    },
    weekStart: {
      type: "select",
      label: "Week starts on",
      options: ["sunday", "monday"],
      default: "sunday",
    },
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, migrations);

  const weekStart = async (): Promise<0 | 1> =>
    (await settings.get()).weekStart === "monday" ? 1 : 0;

  const zeroTokens: TokenTotals = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  // The model a thread most recently ran with, from the latest
  // `client/turn/requested` event's `execution.model`.
  async function fetchModel(threadId: string): Promise<string | null> {
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "desc",
        limit: "1",
      });
      const row = rows[0];
      if (!row || row.type !== "client/turn/requested") return null;
      const model = (row.data as { execution?: { model?: string } }).execution?.model;
      return model ?? null;
    } catch (err) {
      bb.log.warn(`model capture failed for ${threadId}: ${String(err)}`);
      return null;
    }
  }

  // At session close, capture this session's token delta (vs. the baseline
  // stored at the last close) and the model that ran it.
  async function captureContext(
    threadId: string,
    trackTokens: boolean,
  ): Promise<{ tokens: TokenTotals; model: string | null }> {
    const result = { tokens: zeroTokens, model: null as string | null };
    try {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["thread/tokenUsage/updated", "client/turn/requested"],
        order: "desc",
        limit: "20",
      });
      const turnRow = rows.find((r) => r.type === "client/turn/requested");
      if (turnRow && turnRow.type === "client/turn/requested") {
        const model = (turnRow.data as { execution?: { model?: string } }).execution?.model;
        if (model) result.model = model;
      }
      if (trackTokens) {
        const tokRow = rows.find((r) => r.type === "thread/tokenUsage/updated");
        if (tokRow && tokRow.type === "thread/tokenUsage/updated") {
          const total = (tokRow.data as { tokenUsage?: { total?: Partial<TokenTotals> } }).tokenUsage?.total;
          if (total) {
            const cumulative: TokenTotals = {
              inputTokens: total.inputTokens ?? 0,
              outputTokens: total.outputTokens ?? 0,
              totalTokens: total.totalTokens ?? 0,
            };
            const baseKey = `tok:${threadId}`;
            const base = (await bb.storage.kv.get<TokenTotals>(baseKey)) ?? zeroTokens;
            await bb.storage.kv.set(baseKey, cumulative);
            result.tokens = {
              inputTokens: Math.max(0, cumulative.inputTokens - base.inputTokens),
              outputTokens: Math.max(0, cumulative.outputTokens - base.outputTokens),
              totalTokens: Math.max(0, cumulative.totalTokens - base.totalTokens),
            };
          }
        }
      }
    } catch (err) {
      bb.log.warn(`context capture failed for ${threadId}: ${String(err)}`);
    }
    return result;
  }

  // ---- Lifecycle tracking ------------------------------------------------
  function noteThreadStart(thread: {
    id: string;
    projectId: string;
    providerId: string;
    createdAt: number;
  }): void {
    upsertThreadMeta(db, {
      threadId: thread.id,
      projectId: thread.projectId,
      providerId: thread.providerId,
      createdAt: thread.createdAt,
      firstDate: toLocalDate(thread.createdAt),
      model: null,
    });
  }

  bb.events.on("thread.created", ({ thread }) => {
    if (thread.visibility === "hidden") return;
    noteThreadStart(thread);
    bb.realtime.publish(CHANGED, { reason: "created" });
  });

  bb.events.on("thread.active", async ({ thread }) => {
    if (thread.visibility === "hidden") return;
    noteThreadStart(thread); // in case we missed created
    const key = `open:${thread.id}`;
    if ((await bb.storage.kv.get<OpenInterval>(key)) == null) {
      await bb.storage.kv.set(key, {
        startedAt: Date.now(),
        projectId: thread.projectId,
        providerId: thread.providerId,
      });
    }
  });

  async function closeInterval(
    thread: { id: string; projectId: string; providerId: string },
    outcome: "idle" | "failed",
  ): Promise<void> {
    const key = `open:${thread.id}`;
    const open = await bb.storage.kv.get<OpenInterval>(key);
    await bb.storage.kv.delete(key);

    const endedAt = Date.now();
    const startedAt = open?.startedAt ?? endedAt;
    const projectId = open?.projectId ?? thread.projectId;
    const providerId = open?.providerId ?? thread.providerId;

    const { trackTokens } = await settings.get();
    const { tokens, model } = await captureContext(thread.id, trackTokens);

    const row: SessionRow = {
      threadId: thread.id,
      projectId,
      providerId,
      date: toLocalDate(endedAt),
      startedAt,
      endedAt,
      activeMs: Math.max(0, endedAt - startedAt),
      turns: 1,
      outcome,
      tokensIn: tokens.inputTokens,
      tokensOut: tokens.outputTokens,
      tokensTotal: tokens.totalTokens,
      model,
    };
    insertSession(db, row);
    if (model) setThreadModel(db, thread.id, model);
    bb.realtime.publish(CHANGED, { reason: outcome });
  }

  bb.events.on("thread.idle", async ({ thread }) => {
    if (thread.visibility === "hidden") return;
    await closeInterval(thread, "idle");
  });
  bb.events.on("thread.failed", async ({ thread }) => {
    if (thread.visibility === "hidden") return;
    await closeInterval(thread, "failed");
  });

  // ---- Aggregation shared by RPC and CLI --------------------------------
  async function projectNames(): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    try {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      for (const p of projects) names.set(p.id, p.name);
    } catch (err) {
      bb.log.warn(`project name lookup failed: ${String(err)}`);
    }
    return names;
  }

  async function buildOverview(days: number) {
    const today = toLocalDate(Date.now());
    const from = toLocalDate(Date.now() - (days - 1) * 86_400_000);
    const names = await projectNames();
    const { trackTokens } = await settings.get();

    const daily = dailyAgg(db, from, today);
    const projects = projectAgg(db, from, today, names);
    const totals = computeTotals(db);
    const dates = activeDates(db);
    const todayRow = daily.find((d) => d.date === today);

    return {
      today,
      weekStart: await weekStart(),
      trackTokens,
      totals,
      daily,
      projects,
      activeDates: [...dates],
      todayActiveMs: todayRow?.activeMs ?? 0,
      todaySessions: sessionsOn(db, today),
      providers: providerAgg(db, from, today),
      models: modelAgg(db, from, today),
    };
  }

  async function backfillThreads(): Promise<number> {
    let backfilled = 0;
    const limit = 200;
    let offset = 0;
    for (;;) {
      const threads = await bb.sdk.threads.list({ limit, offset });
      if (threads.length === 0) break;
      for (const t of threads) {
        if (t.visibility === "hidden") continue;
        const existing = getThreadMeta(db, t.id);
        if (existing) {
          // Backfill the model for a thread we recorded before model capture.
          if (!existing.model) {
            const model = await fetchModel(t.id);
            if (model) setThreadModel(db, t.id, model);
          }
          continue;
        }
        const model = await fetchModel(t.id);
        upsertThreadMeta(db, {
          threadId: t.id,
          projectId: t.projectId,
          providerId: t.providerId,
          createdAt: t.createdAt,
          firstDate: toLocalDate(t.createdAt),
          model,
        });
        backfilled++;
      }
      offset += threads.length;
      if (threads.length < limit) break;
    }
    // Attribute model-less sessions to their thread's model so per-model
    // time/tokens line up with per-model threads.
    backfillSessionModels(db);
    bb.realtime.publish(CHANGED, { reason: "backfill" });
    return backfilled;
  }

  bb.rpc.register(rpcContract, {
    overview: ({ days }) => buildOverview(days),
    recompute: async ({ backfill }) => {
      const backfilled = backfill ? await backfillThreads() : 0;
      const threads = computeTotals(db).threads;
      return { threads, backfilled };
    },
  });

  // ---- Nudge at local midnight so open panels roll the day over ----------
  bb.background.schedule("day-rollover", "1 0 * * *", async () => {
    bb.realtime.publish(CHANGED, { reason: "rollover" });
  });

  // ---- CLI ---------------------------------------------------------------
  const usageText = [
    "Usage:",
    "  bb usage today [--json]      Today's activity summary",
    "  bb usage streak [--json]     Current and longest streaks",
    "  bb usage stats [--json]      All-time totals",
    "  bb usage backfill [--json]   Import existing thread history",
  ].join("\n");

  bb.cli.register({
    name: "usage",
    summary: "AI activity tracking: streaks, active time, threads, projects",
    commands: [
      { name: "today", summary: "Today's activity summary", usage: "bb usage today [--json]" },
      { name: "streak", summary: "Current and longest streaks", usage: "bb usage streak [--json]" },
      { name: "stats", summary: "All-time totals", usage: "bb usage stats [--json]" },
      { name: "backfill", summary: "Import existing thread history", usage: "bb usage backfill [--json]" },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const [command] = argv.filter((a) => a !== "--json");
      const reply = (value: unknown, text: string) => ({
        exitCode: 0,
        stdout: json ? JSON.stringify(value) : text,
      });

      const today = toLocalDate(Date.now());
      switch (command) {
        case undefined:
        case "help":
        case "--help":
          return { exitCode: 0, stdout: usageText };
        case "today": {
          const o = await buildOverview(31);
          const d = o.daily.find((x) => x.date === today);
          const value = d ?? { date: today, threads: 0, sessions: 0, activeMs: 0, turns: 0, projects: 0, tokensTotal: 0 };
          const text = [
            `Today (${today})`,
            `  Threads started: ${value.threads}`,
            `  Active time:     ${formatDuration(value.activeMs)}`,
            `  Turns:           ${value.turns}`,
            `  Projects:        ${value.projects}`,
            o.trackTokens ? `  Tokens:          ${formatCount(value.tokensTotal)}` : null,
          ].filter(Boolean).join("\n");
          return reply(value, text);
        }
        case "streak": {
          const dates = new Set(activeDates(db));
          const s = computeStreak(dates, today);
          return reply(s, `Current streak: ${s.current} day(s)\nLongest streak: ${s.longest} day(s)`);
        }
        case "stats": {
          const t = computeTotals(db);
          const dates = new Set(activeDates(db));
          const s = computeStreak(dates, today);
          const text = [
            "All-time",
            `  Threads:      ${t.threads}`,
            `  Active time:  ${formatDuration(t.activeMs)}`,
            `  Turns:        ${t.turns}`,
            `  Active days:  ${t.activeDays}`,
            `  Projects:     ${t.projects}`,
            `  Providers:    ${t.providers}`,
            `  Best streak:  ${s.longest} day(s)`,
          ].join("\n");
          return reply({ ...t, streak: s }, text);
        }
        case "backfill": {
          const backfilled = await backfillThreads();
          return reply({ backfilled }, `Imported ${backfilled} thread(s) from history.`);
        }
      }
      return { exitCode: 1, stderr: usageText };
    },
  });

  bb.onDispose(() => bb.log.info("disposed"));
}
