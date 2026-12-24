import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { MACHINE_SCOPE_KINDS } from "./machine-schema.js";

export const machineBackupJobs = sqliteTable(
  "machine_backup_jobs",
  {
    id: text("id").primaryKey(),
    scopeKind: text("scope_kind", { enum: MACHINE_SCOPE_KINDS }).notNull(),
    // The instance uses the empty string so it also participates in the unique receipt index.
    scopeId: text("scope_id").notNull(),
    incarnation: text("incarnation").notNull(),
    keyId: text("key_id").notNull(),
    referenceHash: text("reference_hash").notNull(),
    requestHash: text("request_hash").notNull(),
    destination: text("destination").notNull(),
    generation: text("generation").notNull(),
    operation: text("operation", { enum: ["capture", "verify_restore"] }).notNull(),
    captureId: text("capture_id"),
    state: text("state", { enum: ["queued", "running", "succeeded", "failed", "blocked", "held"] }).notNull(),
    reason: text("reason", { enum: ["authority_changed", "destination_changed", "source_changed", "execution_failed", "outcome_unknown"] }),
    // Adapter verification material is internal. It is never returned from the machine API or written to audit.
    verification: text("verification", { mode: "json" }).$type<unknown>(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
  },
  (t) => [uniqueIndex("machine_backup_receipt_idx").on(t.scopeKind, t.scopeId, t.referenceHash), index("machine_backup_queue_idx").on(t.state, t.createdAt)],
);
