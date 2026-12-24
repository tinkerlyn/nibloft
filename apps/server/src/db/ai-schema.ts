import { integer, primaryKey, sqliteTable, text, index } from "drizzle-orm/sqlite-core";

/**
 * What an AI grant depends on, with a random revision that triggers replace at each change. `membership` is by episode, and
 * `policy` and `plugins` by policy scope. Those three have no row until something changes.
 */
export const aiResourceRevisions = sqliteTable(
  "ai_resource_revisions",
  {
    kind: text("kind", { enum: ["page", "workspace", "membership", "policy", "plugins"] }).notNull(),
    resourceId: text("resource_id").notNull(),
    revision: text("revision").notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.resourceId] })],
);

/** A quote and its one local admission. The table stores references, bounds and normalized token usage. */
export const aiProviderRequests = sqliteTable(
  "ai_provider_requests",
  {
    origin: text("origin").notNull(),
    quoteId: text("quote_id").notNull(),
    resourceId: text("resource_id").notNull(),
    callerId: text("caller_id").notNull(),
    ownerId: text("owner_id").notNull(),
    ownerKind: text("owner_kind", { enum: ["account", "team"] }).notNull(),
    grantRevision: text("grant_revision").notNull(),
    expiresAt: integer("expires_at").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    status: text("status", { enum: ["quoted", "pending", "settled", "canceled"] }).notNull(),
    admittedAt: integer("admitted_at"),
    usage: text("usage", { mode: "json" }).$type<{ inputTokens: number; cachedInputTokens: number; outputTokens: number }>(),
  },
  (t) => [primaryKey({ columns: [t.origin, t.quoteId] }), index("ai_provider_requests_expiry_idx").on(t.status, t.expiresAt)],
);
