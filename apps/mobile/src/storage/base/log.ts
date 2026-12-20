import { storageTransaction, type Task, type WriteTransaction } from "../transaction";

/**
 * In the caller's write, which deletes text of a page whose access ended or whose download was removed or evicted: the
 * write-ahead log keeps earlier versions of the database pages that held the text, so a truncating checkpoint is owed
 * (`Replica.scrubLog`). The commit queues it behind the writes already queued; opening and closing a replica pay what a
 * reader or a kill left owed. With `later`, the caller pays it itself once its run of writes has ended (the search
 * removal worker deletes retired entries one page per write and scrubs once, at its end), so the commit queues none; a
 * kill before then leaves it owed for opening. Replicas opened with an older migration list, as upgrade tests do, have
 * no such table and owe nothing.
 */
export function* oweLogScrub(tx: WriteTransaction, options: { later?: boolean } = {}): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'replica_log_scrub'")).length) return;
  const writer = storageTransaction(tx);
  const change = options.later ? { table: "replica_log_scrub", key: laterLogScrub } : { table: "replica_log_scrub" };
  yield* writer.runInternal(change, "INSERT OR IGNORE INTO replica_log_scrub VALUES (1)");
  // Announced even when a scrub was owed already (a reader kept the last one from truncating): the commit queues a try.
  if (!options.later) writer.invalidate(change);
}

/** The change key of a log scrub its caller pays itself: its commit queues none. */
export const laterLogScrub = "later";
