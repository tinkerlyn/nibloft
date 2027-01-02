import { sql } from "drizzle-orm";
import type { CommandContext } from "./handlers.js";

/**
 * Names the session while its command writes, for the triggers that keep apart a device's own changes to a column's cells
 * and to the column order. A command that throws takes the name back with its savepoint.
 */
export function asWriter<T>({ tx, actor }: Pick<CommandContext, "tx" | "actor">, write: () => T): T {
  tx.run(sql`INSERT INTO mobile_command_writer VALUES (1, ${actor.sessionId})`);
  const result = write();
  tx.run(sql`DELETE FROM mobile_command_writer`);
  return result;
}
