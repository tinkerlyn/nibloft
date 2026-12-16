import { storageTransaction, type WriteTransaction } from "../storage/transaction";
import { downloadOwner } from "./purge";

// A File creation receipt names the immutable original. Adopt the verified
// picker copy as an evictable local copy once the catalog grants access to the page.
export function* keepCreatedFile(
  tx: WriteTransaction,
  generation: string,
  pageId: string,
  attachmentId: string,
  file: { size: number; hash: string },
  now: number,
) {
  const page = yield* tx.run(
    { table: "download_pages", key: pageId },
    `INSERT OR IGNORE INTO download_pages(page_id, kind, generation, version, body, manifest, checked_at, cached)
     SELECT ?, 'file', ?, 'file', x'', 1, ?, 1 FROM sync_frames
     WHERE key = ? AND json_extract(frame, '$.pageType') = 'file'`,
    [pageId, generation, now, "page:" + pageId],
  );
  if (!page.changes) return;
  yield* tx.run({ table: "download_assets", key: pageId }, "INSERT INTO download_assets(page_id, asset_id, hash, size, verified) VALUES (?, ?, ?, ?, 1)", [
    pageId,
    attachmentId,
    file.hash,
    file.size,
  ]);
  yield* tx.run({ table: "download_visits", key: pageId }, "INSERT OR REPLACE INTO download_visits(page_id, opened_at) VALUES (?, ?)", [pageId, now]);
  yield* storageTransaction(tx).runInternal(
    { table: "replica_blob_owners", key: file.hash },
    "INSERT OR IGNORE INTO replica_blob_owners(hash, owner) VALUES (?, ?)",
    [file.hash, downloadOwner(pageId)],
  );
}
