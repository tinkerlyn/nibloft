import { sql } from "drizzle-orm";
import type { DbLike } from "../../db/index.js";

/** Return the newest expired account key so S06 remembers it even after a device is removed. */
export function expirePersonalReceipts(tx: DbLike, cutoff: number): number | null {
  // Run keys are row identities. Only command receipts have a bounded replay window.
  const expiringTimerLog = sql`issued_at <= ${cutoff} AND id NOT LIKE 'run:%'`;
  if (!tx.get(sql`SELECT 1 FROM sqlite_schema WHERE name = 'mobile_personal_replies'`)) return null;
  const savedSearchReceipts = tx.get(sql`SELECT 1 FROM sqlite_schema WHERE name = 'mobile_saved_search_receipts'`);
  const { latest } = tx.get<{ latest: number | null }>(sql`
    SELECT max(expired) AS latest FROM (
      SELECT max(issued_at) AS expired FROM mobile_personal_replies WHERE issued_at <= ${cutoff}
      UNION ALL
      SELECT max(issued_at) FROM mobile_personal_timer_logs WHERE ${expiringTimerLog}
      UNION ALL
      SELECT max(issued_at) FROM mobile_personal_timer_writes WHERE issued_at <= ${cutoff}
    )
  `)!;
  if (latest !== null) {
    tx.run(sql`DELETE FROM mobile_personal_replies WHERE issued_at <= ${cutoff}`);
    tx.run(sql`DELETE FROM mobile_personal_timer_logs WHERE ${expiringTimerLog}`);
    tx.run(sql`DELETE FROM mobile_personal_timer_writes WHERE issued_at <= ${cutoff}`);
    if (savedSearchReceipts) tx.run(sql`DELETE FROM mobile_saved_search_receipts WHERE issued_at <= ${cutoff}`);
  }
  return latest;
}
