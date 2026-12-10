import { sql } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";

export function mobileGeneration(db: DbLike) {
  const row = db.get<{ incarnation: string }>(sql`SELECT incarnation FROM sync_instance WHERE id = 1`);
  if (!row) throw new Error("Missing sync incarnation");
  return row.incarnation;
}

export function assertCommandGeneration(db: DbLike, presented: string) {
  try {
    assertMobileGeneration(db, presented);
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== "mobile_generation_changed") throw error;
    throw new HttpError(409, "commands_reset", "Start a new catalog snapshot and reconcile pending edits.", { reason: "incarnation_changed" });
  }
}
