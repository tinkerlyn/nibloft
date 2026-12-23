import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { teamMembers, teams } from "./schema.js";

/** Outstanding writes and resumable uploads. Committed bytes are counted in storageCounters. */
export const storageReservations = sqliteTable(
  "storage_reservations",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["write", "mobile"] }).notNull(),
    // Resolved against the current workspace owner. Null is reserved against the instance alone.
    workspaceId: text("workspace_id"),
    // Who is writing, for a team member's allocation. Null counts toward the shared pool only.
    accountId: text("account_id"),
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

/**
 * Part of a team's storage limit set aside for one member. It goes with the membership, which returns its unused part to
 * the pool. Files the person leaves behind stay in the pool's usage.
 */
export const storageAllocations = sqliteTable(
  "storage_allocations",
  {
    teamId: text("team_id").notNull(),
    accountId: text("account_id").notNull(),
    bytes: integer("bytes").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.accountId] }),
    foreignKey({ columns: [t.teamId, t.accountId], foreignColumns: [teamMembers.teamId, teamMembers.userId] }).onDelete("cascade"),
    check("storage_allocations_bytes", sql`typeof(${t.bytes}) = 'integer' AND ${t.bytes} BETWEEN 0 AND 9007199254740991`),
  ],
);

/** Advanced by triggers with every change to a team's allocations, including those a departure removes. */
export const storageAllocationRevisions = sqliteTable("storage_allocation_revisions", {
  teamId: text("team_id")
    .primaryKey()
    .references(() => teams.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
});

/**
 * Committed bytes in a team's workspaces that current members created since they last joined, kept by the
 * storage_member_* triggers (migration 0085). The same bytes are part of storageCounters: these rows only say whose
 * allocation they use. Files of guests, former members and unknown creators have no row here.
 */
export const storageMemberCounters = sqliteTable(
  "storage_member_counters",
  {
    workspaceId: text("workspace_id").notNull(),
    accountId: text("account_id").notNull(),
    bytes: integer("bytes").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.accountId] }), index("storage_member_counters_account_idx").on(t.accountId)],
);

/** When the counters were last recounted, and how far they had drifted. One row, 'default'. */
export const storageRecounts = sqliteTable("storage_recounts", {
  id: text("id").primaryKey(),
  startedAt: integer("started_at").notNull(),
  finishedAt: integer("finished_at"),
  driftRows: integer("drift_rows").notNull().default(0),
  driftBytes: integer("drift_bytes").notNull().default(0),
});
