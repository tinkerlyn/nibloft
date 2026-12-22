import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Standalone on purpose: it imports nothing from schema.ts, so it can be re-exported from there later and picked up by
// `db:generate` without a cycle. Rows name their owner by the same key policy.ts uses ("instance", "account:<id>",
// "team:<id>") and have no foreign keys: counters outlive the account or team they describe, as the history of use.

/** What is counted. Calls are counted per minute (limits) and month (reports), AI per day (limits) and month. */
export const USAGE_METRICS = ["api_calls", "mcp_calls", "ai_requests", "ai_member_requests", "ai_input_tokens", "ai_output_tokens"] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

/**
 * Durable counters, one row per owner, metric and period. Buckets are UTC and sort as text: minute
 * "2026-12-21T10:03", day "2026-12-21", month "2026-12". Minute and day rows are removed a while after they end;
 * month rows are the record of use.
 */
export const usageCounters = sqliteTable(
  "usage_counters",
  {
    scopeKey: text("scope_key").notNull(),
    metric: text("metric", { enum: USAGE_METRICS }).notNull(),
    period: text("period", { enum: ["minute", "day", "month"] }).notNull(),
    bucket: text("bucket").notNull(),
    value: integer("value").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.scopeKey, t.metric, t.period, t.bucket] }),
    index("usage_counters_period_idx").on(t.period, t.bucket),
    check("usage_counters_value", sql`${t.value} >= 0`),
  ],
);

/**
 * An AI request counted before it was sent, until its actual use is settled or it is released. A reservation that
 * is never settled (the process stopped) stays counted as one request: it was probably sent. Rows only make settling
 * and releasing happen once, and are removed when old.
 */
export const usageReservations = sqliteTable(
  "usage_reservations",
  {
    id: text("id").primaryKey(),
    /** The request counters this reservation raised. */
    counted: text("counted", { mode: "json" }).$type<{ scopeKey: string; metric: "ai_requests" | "ai_member_requests" }[]>().notNull(),
    day: text("day").notNull(),
    month: text("month").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("usage_reservations_created_idx").on(t.createdAt)],
);
