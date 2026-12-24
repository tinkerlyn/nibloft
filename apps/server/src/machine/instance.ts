import type { DbLike } from "../db/index.js";
import { sql } from "drizzle-orm";

/**
 * The instance's stable id: the same one iPad discovery advertises (mobile_instance, made by the mobile migrations).
 * Machine keys are bound to it when issued, so a key copied with a database to another instance does not work there.
 */
export function instanceId(db: DbLike): string {
  const read = () => db.get<{ id: string } | undefined>(sql`SELECT instance_id AS id FROM mobile_instance WHERE id = 1`)?.id;
  let id = read();
  if (!id) {
    db.run(sql`INSERT INTO mobile_instance (id, instance_id) VALUES (1, lower(hex(randomblob(16)))) ON CONFLICT(id) DO NOTHING`);
    id = read();
  }
  if (!id) throw new Error("Missing instance ID.");
  return id;
}
