import { sql } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";

/** Call inside the same transaction as the write, before applying effects or recording a receipt. */
export function assertMobileGeneration(db: DbLike, presented: string): void {
  const { incarnation } = db.get<{ incarnation: string }>(sql`SELECT incarnation FROM sync_instance WHERE id = 1`)!;
  if (presented !== incarnation) {
    throw new HttpError(409, "mobile_generation_changed", "Refresh the replica before writing to this restore generation.");
  }
}
