import { storageTransaction, type Task, type WriteTransaction } from "../storage/transaction";
import { releaseBlobOwner } from "../storage/base/blobs";
import { oweLogScrub } from "../storage/base/log";
import { activeFileInk } from "../ink/sync/cache";

export const downloadOwner = (pageId: string) => "download:" + pageId;
export const attachmentGrantKey = "attachment-grants:";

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
  const recovery = (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_recovery'")).length > 0;
  // Only release the exact confirmed cache this download published. A
  // foreground acknowledgement changes the set of (id, revision) pairs
  // without moving the cursor. Older cursor-only bodies prove no ownership.
  // A scalar subquery can return the nested JSON as plain text.
  const pdfs = yield* tx.all<{ page_id: string }>(
    `SELECT p.page_id FROM json_each(?) j
    JOIN download_pages p ON p.page_id = j.value JOIN file_ink_reads i ON i.page_id = p.page_id
    WHERE p.kind = 'file' AND p.version GLOB 'pdf:*' AND i.incarnation = p.generation
      AND i.file_id = p.required_assets->>0 AND i.file_sha256 = substr(p.version,5,64)
      AND i.cursor IS NOT NULL AND CAST(p.body AS TEXT) = json_array(i.cursor, json((
        SELECT json_group_array(json_array(id,revision)) FROM (
          SELECT id,revision FROM file_ink_annotations WHERE page_id = p.page_id ORDER BY id
        )
      )))
      AND NOT EXISTS (SELECT 1 FROM file_ink_commands c WHERE c.page_id = p.page_id ${recovery ? "AND " + activeFileInk : ""})`,
    [pages],
  );
  if (pdfs.length) {
    const targets = JSON.stringify(pdfs.map(({ page_id }) => page_id));
    for (const table of ["file_ink_annotations", "file_ink_reads"]) {
      yield* tx.run({ table }, "DELETE FROM " + table + " WHERE page_id IN (SELECT value FROM json_each(?))", [targets]);
    }
  }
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
  const removed = yield* tx.run(
    { table: "download_pages", key: ids.length === 1 ? "unavailable:" + ids[0] : "unavailable" },
    "DELETE FROM download_pages WHERE page_id IN (SELECT value FROM json_each(?))",
    [pages],
  );
  // Removed or evicted bodies, the search index aside, stay in the write-ahead log until it is truncated.
  if (removed.changes) yield* oweLogScrub(tx);
}

// A projection refusal can leave the row's independent manifest grant
// intact. Fence old requests and require fresh proof for this owner only.
export function* suspendPageAssets(tx: WriteTransaction, pageId: string): Task<void> {
  yield* tx.run({ table: "download_settings", key: "grant:" + pageId }, "UPDATE download_settings SET grant_epoch = grant_epoch + 1");
  yield* tx.run({ table: "download_assets", key: pageId }, "UPDATE download_assets SET grant_pending = 1 WHERE page_id = ?", [pageId]);
  yield* tx.run(
    { table: "download_pages", key: pageId },
    "UPDATE download_pages SET manifest_due = 1, manifest_retry_at = 0 WHERE page_id = ?",
    [pageId],
  );
}

/** Execute inside the existing page grant-loss or generation-reset transaction. */
export function* purgePageDownloads(tx: WriteTransaction, pageId: string, keepSelection: boolean, now: number): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'download_pages'")).length) return;
  if (!keepSelection) {
    yield* tx.run({ table: "download_settings", key: "grant:" + pageId }, "UPDATE download_settings SET grant_epoch = grant_epoch + 1");
    // Attachment identity is the authority boundary. Different attachments
    // can have the same digest but retain independent grants.
    const linked = yield* tx.all<{ page_id: string }>(
      `SELECT DISTINCT linked.page_id FROM download_assets owner
      JOIN download_assets linked USING (asset_id) WHERE linked.page_id <> ? AND owner.page_id = ?`,
      [pageId, pageId],
    );
    if (linked.length) {
      yield* tx.run(
        { table: "download_assets" },
        `UPDATE download_assets SET grant_pending = 1
        WHERE page_id <> ? AND asset_id IN (SELECT asset_id FROM download_assets WHERE page_id = ?)`,
        [pageId, pageId],
      );
      const pages = JSON.stringify(linked.map(({ page_id }) => page_id));
      yield* tx.run(
        { table: "download_pages", key: attachmentGrantKey + pages },
        `UPDATE download_pages SET manifest_due = 1, manifest_retry_at = 0
        WHERE page_id IN (SELECT value FROM json_each(?))`,
        [pages],
      );
    }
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
    { table: "download_settings", key: "reset" },
    "UPDATE download_settings SET budget = NULL, audit_at = NULL, grant_epoch = grant_epoch + 1",
  );
}
