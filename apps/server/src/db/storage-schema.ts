import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** Outstanding writes and resumable uploads. Committed bytes are counted in storageCounters. */
export const storageReservations = sqliteTable(
  "storage_reservations",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["write", "mobile"] }).notNull(),
    // Resolved against the current workspace owner. Null is reserved against the instance alone.
    workspaceId: text("workspace_id"),
    bytes: integer("bytes").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [index("storage_reservations_workspace_idx").on(t.workspaceId), index("storage_reservations_expiry_idx").on(t.expiresAt)],
);

/**
 * Committed metered bytes per holder, kept by database triggers in the writing transaction (migration 0073).
 * A workspace's bytes are charged to its current owner when read, so ownership changes need no rewrite.
 * Account rows hold plugin data, avatars and custom icons; the single instance row ('') holds the logo and
 * icons whose creator was removed. The daily recount corrects drift from the metadata these rows summarise.
 */
export const storageCounters = sqliteTable(
  "storage_counters",
  {
    kind: text("kind", { enum: ["workspace", "account", "instance"] }).notNull(),
    ownerId: text("owner_id").notNull(),
    bytes: integer("bytes").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.ownerId] }),
    check("storage_counters_kind", sql`${t.kind} IN ('workspace', 'account', 'instance') AND (${t.kind} = 'instance') = (${t.ownerId} = '')`),
  ],
);

/** When the counters were last recounted, and how far they had drifted. One row, 'default'. */
export const storageRecounts = sqliteTable("storage_recounts", {
  id: text("id").primaryKey(),
  startedAt: integer("started_at").notNull(),
  finishedAt: integer("finished_at"),
  driftRows: integer("drift_rows").notNull().default(0),
  driftBytes: integer("drift_bytes").notNull().default(0),
});
