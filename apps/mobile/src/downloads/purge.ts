import { storageTransaction, type Task, type WriteTransaction } from "../storage/transaction";
import { releaseBlobOwner } from "../storage/base/blobs";

export const downloadOwner = (pageId: string) => "download:" + pageId;

export function* removeAsset(tx: WriteTransaction, pageId: string, assetId: string, hash: string | null, stage: string | null): Task<void> {
  const change = { table: "download_assets", key: pageId };
  yield* tx.run(change, "DELETE FROM download_assets WHERE page_id = ? AND asset_id = ?", [pageId, assetId]);
  if (stage) yield* tx.run({ table: "download_gc" }, "INSERT OR IGNORE INTO download_gc VALUES ('stage', ?)", [stage]);
  if (hash && !(yield* tx.all("SELECT 1 FROM download_assets WHERE page_id = ? AND hash = ? AND verified = 1 LIMIT 1", [pageId, hash])).length) {
    yield* releaseBlobOwner(tx, hash, downloadOwner(pageId));
    yield* tx.run({ table: "download_gc" }, "INSERT OR IGNORE INTO download_gc VALUES ('blob', ?)", [hash]);
  }
}

export function* removePage(tx: WriteTransaction, pageId: string): Task<void> {
  yield* removePages(tx, [pageId]);
}

export function* removePages(tx: WriteTransaction, ids: string[]): Task<void> {
  if (!ids.length) return;
  const pages = JSON.stringify(ids);
  yield* tx.run(
    { table: "download_gc" },
    `INSERT OR IGNORE INTO download_gc
    SELECT job.kind, job.id FROM json_each(?) p JOIN (
      SELECT page_id, 'stage' AS kind, stage AS id FROM download_assets WHERE stage IS NOT NULL
      UNION ALL SELECT page_id, 'blob', hash FROM download_assets WHERE hash IS NOT NULL
    ) job ON job.page_id = p.value ORDER BY p.key`,
    [pages],
  );
  yield* storageTransaction(tx).runInternal(
    { table: "replica_blob_owners" },
    "DELETE FROM replica_blob_owners WHERE owner IN (SELECT 'download:' || value FROM json_each(?))",
    [pages],
  );
  yield* tx.run(
    { table: "download_pages", key: ids.length === 1 ? "unavailable:" + ids[0] : "unavailable" },
    "DELETE FROM download_pages WHERE page_id IN (SELECT value FROM json_each(?))",
    [pages],
  );
}

/** Execute inside the existing page grant-loss or generation-reset transaction. */
export function* purgePageDownloads(tx: WriteTransaction, pageId: string, keepSelection: boolean, now: number): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'download_pages'")).length) return;
  if (!keepSelection) {
    yield* tx.run({ table: "download_settings" }, "UPDATE download_settings SET grant_epoch = grant_epoch + 1");
    // Attachment identity is the authority boundary. Different attachments
    // can have the same digest but retain independent grants.
    yield* tx.run(
      { table: "download_assets" },
      `UPDATE download_assets SET grant_pending = 1
      WHERE page_id <> ? AND asset_id IN (SELECT asset_id FROM download_assets WHERE page_id = ?)`,
      [pageId, pageId],
    );
    yield* tx.run(
      { table: "download_pages" },
      `UPDATE download_pages SET manifest_due = 1, manifest_retry_at = 0
      WHERE EXISTS (SELECT 1 FROM download_assets a WHERE a.page_id = download_pages.page_id AND a.grant_pending = 1)`,
    );
    yield* tx.run({ table: "download_pins", key: pageId }, "UPDATE download_pins SET dormant_at = coalesce(dormant_at, ?) WHERE kind = 'page' AND id = ?", [
      now,
      pageId,
    ]);
    yield* tx.run({ table: "download_visits", key: pageId }, "DELETE FROM download_visits WHERE page_id = ?", [pageId]);
  }
  yield* removePage(tx, pageId);
  yield* tx.run({ table: "sync_file_purges" }, "INSERT OR IGNORE INTO sync_file_purges SELECT kind, id FROM download_gc");
  yield* tx.run({ table: "download_gc" }, "DELETE FROM download_gc");
}

export function* purgeReplicaDownloads(tx: WriteTransaction): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'download_pages'")).length) return;
  yield* tx.run({ table: "download_pages", key: "unavailable" }, "DELETE FROM download_pages");
  yield* tx.run({ table: "download_pins" }, "DELETE FROM download_pins");
  yield* tx.run({ table: "download_visits" }, "DELETE FROM download_visits");
  yield* tx.run({ table: "download_gc" }, "DELETE FROM download_gc");
  yield* tx.run({ table: "download_fingerprints" }, "DELETE FROM download_fingerprints");
  yield* tx.run(
    { table: "download_settings" },
    "UPDATE download_settings SET automatic = 1, wifi = 1, budget = NULL, audit_at = NULL, grant_epoch = grant_epoch + 1",
  );
}
