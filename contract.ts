// Shared RPC contract between server.ts (handlers) and app.tsx (typed client).
// app.tsx imports only the *type* of `rpcContract`; the backend module is
// erased from the frontend bundle.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const dayAgg = z.object({
  date: z.string(),
  threads: z.number(),
  sessions: z.number(),
  activeMs: z.number(),
  turns: z.number(),
  projects: z.number(),
  tokensTotal: z.number(),
});

const projectAgg = z.object({
  projectId: z.string(),
  name: z.string(),
  threads: z.number(),
  sessions: z.number(),
  activeMs: z.number(),
  turns: z.number(),
  tokensTotal: z.number(),
  days: z.number(),
  lastActive: z.string().nullable(),
});

const totals = z.object({
  threads: z.number(),
  sessions: z.number(),
  activeMs: z.number(),
  turns: z.number(),
  tokensTotal: z.number(),
  activeDays: z.number(),
  providers: z.number(),
  projects: z.number(),
  maxProjectsInADay: z.number(),
  maxActiveMsInADay: z.number(),
});

export const rpcContract = defineRpcContract({
  // Everything the Overview + Timeline + Projects tabs need in one round-trip.
  overview: {
    input: z.object({ days: z.number().int().min(7).max(400) }).strict(),
    output: z.object({
      today: z.string(),
      weekStart: z.union([z.literal(0), z.literal(1)]),
      trackTokens: z.boolean(),
      totals,
      daily: z.array(dayAgg),
      projects: z.array(projectAgg),
      activeDates: z.array(z.string()),
      todayActiveMs: z.number(),
      todaySessions: z.array(z.object({ startedAt: z.number(), endedAt: z.number() })),
      providers: z.array(
        z.object({
          providerId: z.string(),
          threads: z.number(),
          sessions: z.number(),
          activeMs: z.number(),
          turns: z.number(),
          tokensTotal: z.number(),
        }),
      ),
      models: z.array(
        z.object({
          model: z.string(),
          threads: z.number(),
          sessions: z.number(),
          activeMs: z.number(),
          turns: z.number(),
          tokensTotal: z.number(),
        }),
      ),
    }),
  },
  // Force a recompute + optional backfill of thread history from bb.
  recompute: {
    input: z.object({ backfill: z.boolean().default(false) }).strict(),
    output: z.object({ threads: z.number(), backfilled: z.number() }),
  },
});
