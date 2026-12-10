import { sql } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";

export function mobileGeneration(db: DbLike) {
  const row = db.get<{ incarnation: string }>(sql`SELECT incarnation FROM sync_instance WHERE id = 1`);
  if (!row) throw new Error("Missing sync incarnation");
  return row.incarnation;
}

// Replace this check with S05's assertMobileGeneration once it is available.
export function assertCommandGeneration(db: DbLike, presented: string) {
  if (mobileGeneration(db) !== presented)
    throw new HttpError(409, "commands_reset", "Start a new catalog snapshot and reconcile pending edits.", { reason: "incarnation_changed" });
}
