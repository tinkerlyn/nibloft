import { storageTransaction, type Task, type WriteTransaction } from "../transaction";

export function* putSearchEntry(tx: WriteTransaction, pageId: string, entryKey: string, text: string): Task<void> {
  yield* storageTransaction(tx).runInternal(
    { table: "replica_search_entries", key: pageId },
    `INSERT INTO replica_search_entries(page_id, entry_key, text) VALUES (?, ?, ?)
     ON CONFLICT(page_id, entry_key) DO UPDATE SET text = excluded.text`,
    [pageId, entryKey, text],
  );
}

export function* purgeSearchPage(tx: WriteTransaction, pageId: string): Task<void> {
  yield* storageTransaction(tx).runInternal({ table: "replica_search_entries", key: pageId }, "DELETE FROM replica_search_entries WHERE page_id = ?", [pageId]);
}
