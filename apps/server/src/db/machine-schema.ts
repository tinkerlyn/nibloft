/**
 * Tables of the machine API (/api/machine/v1, docs/API.md › Machine API): keys an administrator issues for other
 * servers, the activity of those keys, the answers kept for retried writes, and usage counters.
 *
 * Standalone on purpose: no imports from schema.ts, so ids of accounts and teams are kept as plain text. A key whose
 * account or team is gone simply stops working (the scope check fails), and its activity stays readable.
 */
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(unixepoch('subsec') * 1000)`);

/** What a key acts on: the whole instance, one team or one account. */
export const MACHINE_SCOPE_KINDS = ["instance", "team", "account"] as const;
export type MachineScopeKind = (typeof MACHINE_SCOPE_KINDS)[number];

/**
 * Machine keys ("Authorization: Bearer nmk_…"). Only the SHA-256 of the secret is stored; the secret is shown once,
 * when the key is issued or rotated.
 */
export const machineKeys = sqliteTable(
  "machine_keys",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    // Its first characters, to tell keys apart in lists and logs.
    prefix: text("prefix").notNull(),
    scopeKind: text("scope_kind", { enum: MACHINE_SCOPE_KINDS }).notNull(),
    // The team or account id; null for the instance.
    scopeId: text("scope_id"),
    // The named actions granted ("policy:read", "members:write"…), see src/machine/actions.ts.
    actions: text("actions", { mode: "json" }).$type<string[]>().notNull(),
    // The instance the key was issued on. A database copied to another instance does not carry working keys.
    instanceId: text("instance_id").notNull(),
    // The administrator who issued it. The key stops working when they are no longer an active administrator. For a key
    // made by another key, the administrator of that one, whose own checks count instead (see issuedBy).
    createdBy: text("created_by").notNull(),
    // Set when it expires on its own, or when a rotation gives it a short overlap.
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    // The administrator's id, or "self" when the key revoked itself.
    revokedBy: text("revoked_by"),
    // The key this one replaced, when it came from a rotation.
    rotatedFrom: text("rotated_from"),
    // The instance key that made this team key ("team-keys:write"); null for a key an administrator issued. It works only
    // while that key, or one it was rotated from or to, still does.
    issuedBy: text("issued_by"),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("machine_keys_hash_unique").on(t.tokenHash),
    index("machine_keys_scope_idx").on(t.scopeKind, t.scopeId),
    index("machine_keys_rotated_idx").on(t.rotatedFrom),
  ],
);

/**
 * Which integration created a team through the machine API: the first key of its line of rotations. Only that line may
 * make keys for the team. Teams from before this was recorded have no row, and neither do teams made in other ways.
 */
export const machineTeams = sqliteTable("machine_teams", {
  teamId: text("team_id").primaryKey(),
  writerId: text("writer_id").notNull(),
  createdAt: createdAt(),
});

/**
 * One line per authenticated machine call: which key, what it did, to what, and how it ended. Never request bodies,
 * secrets or page content: only the route template, the target's id and small facts.
 */
export const machineAudit = sqliteTable(
  "machine_audit",
  {
    // Time ordered (audit.ts timeOrderedId).
    id: text("id").primaryKey(),
    createdAt: createdAt(),
    keyId: text("key_id").notNull(),
    keyName: text("key_name").notNull(),
    // The scope of the resource the call addressed (for scoped reading), not only the key's.
    scopeKind: text("scope_kind", { enum: MACHINE_SCOPE_KINDS }).notNull(),
    scopeId: text("scope_id"),
    // The named action used ("policy:write"), or null for calls that need none (instance metadata, self-revocation).
    action: text("action"),
    // What happened, e.g. "policy.updated", "account.disabled", "request.refused".
    event: text("event").notNull(),
    method: text("method").notNull(),
    route: text("route").notNull(),
    status: integer("status").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    details: text("details", { mode: "json" }).$type<Record<string, unknown>>(),
    // The Idempotency-Key the caller sent, if any (it is the caller's own id for the request, not a secret).
    idempotencyKey: text("idempotency_key"),
    ip: text("ip"),
  },
  (t) => [
    index("machine_audit_created_idx").on(t.createdAt),
    index("machine_audit_key_idx").on(t.keyId, t.createdAt),
    index("machine_audit_scope_idx").on(t.scopeKind, t.scopeId, t.createdAt),
  ],
);

/**
 * Answers to writes sent with an Idempotency-Key, per key: the same key and Idempotency-Key with the same request get
 * the first answer again; with another request, a refusal. Written in the transaction of the write it answers, so a
 * write that failed leaves nothing behind and may be sent again. Kept for a day, "waiting" ones for a month.
 */
export const machineIdempotency = sqliteTable(
  "machine_idempotency",
  {
    keyId: text("key_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    // SHA-256 of the method, route, parameters and body.
    requestHash: text("request_hash").notNull(),
    // "done": the answer is stored. "waiting": the request was kept but not granted yet, and responseBody holds the ID of
    // what it waits for. "pending" is reserved for writes that finish after the response.
    state: text("state", { enum: ["pending", "done", "waiting"] }).notNull(),
    responseStatus: integer("response_status"),
    responseBody: text("response_body"),
    responseEtag: text("response_etag"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.idempotencyKey] }), index("machine_idempotency_created_idx").on(t.createdAt)],
);

/**
 * Durable usage counters by scope and month ("2026-12"): calls made with machine keys against a scope. scopeId is ""
 * for the instance. "token_calls" is reserved and unused: personal token and MCP calls are counted by the API usage
 * counters, so they are never counted twice.
 */
export const machineUsage = sqliteTable(
  "machine_usage",
  {
    scopeKind: text("scope_kind", { enum: MACHINE_SCOPE_KINDS }).notNull(),
    scopeId: text("scope_id").notNull(),
    period: text("period").notNull(),
    metric: text("metric", { enum: ["machine_calls", "token_calls"] }).notNull(),
    value: integer("value").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.scopeKind, t.scopeId, t.period, t.metric] })],
);
