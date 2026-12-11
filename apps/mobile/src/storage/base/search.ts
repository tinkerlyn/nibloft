import { storageTransaction, type Task, type WriteTransaction } from "../transaction";

export function* putSearchEntry(tx: WriteTransaction, pageId: string, entryKey: string, text: string): Task<void> {
  yield* storageTransaction(tx).runInternal(
    { table: "replica_search_entries", key: pageId },
    `INSERT INTO replica_search_entries(page_id, entry_key, text) VALUES (?, ?, ?)
     ON CONFLICT(page_id, entry_key) DO UPDATE SET text = excluded.text`,
    [pageId, entryKey, text],
  );
}

/** Pending upgrade jobs only carry ids. Remove those ids with the grant as well. */
export function* purgeSearchBackfill(tx: WriteTransaction, pageId?: string): Task<void> {
  const [present] = yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'search_backfill'");
  if (!present) return;
  if (pageId === undefined) yield* tx.run({ table: "search_backfill" }, "DELETE FROM search_backfill");
  else yield* tx.run({ table: "search_backfill", key: pageId }, "DELETE FROM search_backfill WHERE page_id = ?", [pageId]);
}

export function* purgeSearchPage(tx: WriteTransaction, pageId: string, defer = false): Task<void> {
  const writer = storageTransaction(tx);
  const change = { table: "replica_search_entries", key: pageId };
  const [links] = yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'search_links'");
  if (links && (defer || (yield* tx.all("SELECT 1 FROM replica_search_entries WHERE page_id = ? LIMIT 1 OFFSET ?", [pageId, purgeBatchSize])).length)) {
    // Keeping the retired rowid keeps the FTS posting addressable for secure deletion.
    // Renaming the key lets a later grant index a fresh row before cleanup resumes.
    yield* writer.runInternal(
      change,
      "UPDATE replica_search_entries SET source = 'retired', entry_key = 'retired:' || id WHERE page_id = ? AND source <> 'retired'",
      [pageId],
    );
  } else {
    yield* writer.runInternal(change, "DELETE FROM replica_search_entries WHERE page_id = ?", [pageId]);
  }
  if (links) yield* tx.run({ table: "search_links", key: pageId }, "DELETE FROM search_links WHERE page_id = ?", [pageId]);
  yield* purgeSearchBackfill(tx, pageId);
}
import { purgeBatchSize } from "../../search/migration";
