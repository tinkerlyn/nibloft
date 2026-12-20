import { storageTransaction, type Task, type WriteTransaction } from "../../src/storage/transaction";

/** A page's row in the search index, written as the catalog and downloads write it (src/search/indexing.ts). */
export function* putSearchPage(tx: WriteTransaction, pageId: string, title: string, body = ""): Task<void> {
  const writer = storageTransaction(tx);
  const change = { table: "replica_search_entries", key: pageId };
  yield* writer.runInternal(
    change,
    `INSERT INTO replica_search_entries(page_id, source, is_title, entry_key, text, original) VALUES (?, 'catalog', 1, 'catalog:title', '', ?)
     ON CONFLICT(page_id, entry_key) DO UPDATE SET original = excluded.original`,
    [pageId, title],
  );
  yield* writer.runInternal(change, "UPDATE search_pages SET body = ? WHERE page_id = ? AND body IS NOT ?", [body, pageId, body]);
}
