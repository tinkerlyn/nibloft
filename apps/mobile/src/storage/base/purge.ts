import { purgeInk, suspendRowInk } from "../../ink/sync/cache";
import { purgePageDownloads, purgeReplicaDownloads } from "../../downloads/purge";
import { forgetDirectories } from "../../people/store";
import { forgetMemberships } from "../../database/model/membershipStore";
import { forgetRowActivity } from "../../database/model/rowActivityStore";
import { forgetSectionViews } from "../../database/model/sectionViewsStore";
import { forgetPageFiles } from "../../database/files/page/store";
import { forgetWatching } from "../../notices/watching/store";
import { forgetPageLinks } from "../../pageLinks/store";
import { forgetFolds } from "../../database/presentation/folds";
import { forgetLastTab } from "../../database/presentation/lastTab";
import { documentEditsHeld } from "../../policy/document-access";
import { storageTransaction, type Task, type WriteTransaction } from "../transaction";
import { oweLogScrub } from "./log";
import { purgeSearchBackfill, purgeSearchPage } from "./search";

/**
 * File unlinks run after commit. The caller must persist the returned hashes in the same write. `keepUnsent` keeps the
 * page's unacknowledged local Document rows, as for a page in the trash, even when its selection goes; `"local"` keeps
 * its acknowledged local rows too, the base a page created on this iPad is edited on.
 */
export function* purgePageData(
  tx: WriteTransaction,
  pageId: string,
  keepLocal: boolean,
  now: number,
  deferSearch: boolean,
  rowSource?: string,
  keepUnsent: boolean | "local" = keepLocal,
): Task<string[]> {
  const writer = storageTransaction(tx);
  if (rowSource) yield* suspendRowInk(tx, pageId, rowSource);
  else yield* purgeInk(tx, pageId);
  yield* purgeSearchPage(tx, pageId, deferSearch);
  yield* purgePageDownloads(tx, pageId, keepLocal, now);
  // The people a picker offered on this page: a cache of the server's answer, read again once the page is back.
  yield* forgetDirectories(tx, pageId);
  yield* forgetPageFiles(tx, pageId);
  yield* forgetWatching(tx, pageId);
  yield* forgetPageLinks(tx, pageId);
  yield* writer.runInternal({ table: "document_snapshots", key: pageId }, "DELETE FROM document_snapshots WHERE page_id = ?", [pageId]);
  const held = yield* documentEditsHeld(tx, pageId);
  if (held) yield* tx.run({ table: "document_heads", key: pageId }, "DELETE FROM document_heads WHERE page_id = ?", [pageId]);
  const updatesToKeep = held ? true : keepUnsent;
  yield* writer.runInternal(
    { table: "document_updates", key: pageId },
    "DELETE FROM document_updates WHERE page_id = ? AND CASE ? WHEN 0 THEN 1 WHEN 1 THEN acknowledged = 1 ELSE origin = 'remote' END",
    [pageId, updatesToKeep === "local" ? 2 : updatesToKeep ? 1 : 0],
  );
  yield* writer.runInternal({ table: "replica_cursors", key: pageId }, "DELETE FROM replica_cursors WHERE scope = ?", [pageId]);
  // The log keeps earlier versions of the pages that held the body and rows deleted here.
  yield* oweLogScrub(tx);

  // Page files use the page ID as their owner and a page-scoped hold.
  const hashes = yield* tx.all<{ hash: string }>(
    "SELECT hash FROM replica_blob_owners WHERE owner = ? UNION SELECT hash FROM replica_blob_holds WHERE holder_kind = 'page' AND holder_id = ?",
    [pageId, pageId],
  );
  yield* writer.runInternal({ table: "replica_blob_owners", key: pageId }, "DELETE FROM replica_blob_owners WHERE owner = ?", [pageId]);
  yield* writer.runInternal({ table: "replica_blob_holds", key: pageId }, "DELETE FROM replica_blob_holds WHERE holder_kind = 'page' AND holder_id = ?", [
    pageId,
  ]);
  return hashes.map(({ hash }) => hash);
}

/** Strip server data while the account is fenced for terminal recovery. */
export function* purgeReplicaDerivedData(tx: WriteTransaction): Task<void> {
  yield* purgeInk(tx);
  yield* purgeReplicaDownloads(tx);
  const writer = storageTransaction(tx);
  yield* tx.run({ table: "database_row_properties" }, "DELETE FROM database_row_properties");
  yield* forgetFolds(tx);
  yield* forgetLastTab(tx);
  yield* forgetMemberships(tx);
  yield* forgetRowActivity(tx);
  yield* forgetSectionViews(tx);
  yield* tx.run({ table: "database_selections" }, "DELETE FROM database_selections");
  yield* forgetDirectories(tx);
  yield* forgetPageFiles(tx);
  yield* forgetWatching(tx);
  yield* forgetPageLinks(tx);
  yield* writer.runInternal({ table: "document_snapshots" }, "DELETE FROM document_snapshots");
  yield* writer.runInternal({ table: "document_updates" }, "DELETE FROM document_updates WHERE acknowledged = 1");
  if ((yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'document_personal_origins'")).length) {
    yield* tx.run({ table: "document_personal_origins" }, "DELETE FROM document_personal_origins");
  }
  yield* writer.runInternal({ table: "replica_cursors" }, "DELETE FROM replica_cursors");
  // Empty the page index first (its triggers delete each FTS row) so that the entry triggers find nothing left to do.
  // The index doesn't use FTS5 secure-delete: 'delete-all' then drops its segments, words included, in this
  // transaction, and nothing is left for the removal worker to scrub (src/search/README.md).
  if ((yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'search_pages'")).length) {
    yield* writer.runInternal({ table: "search_pages" }, "DELETE FROM search_pages");
    yield* writer.runInternal({ table: "search_pages" }, "INSERT INTO replica_search(replica_search) VALUES ('delete-all')");
    yield* writer.runInternal({ table: "search_pages" }, "DELETE FROM search_scrub");
  }
  yield* writer.runInternal({ table: "replica_search_entries" }, "DELETE FROM replica_search_entries");
  if ((yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'search_links'")).length) yield* tx.run({ table: "search_links" }, "DELETE FROM search_links");
  yield* purgeSearchBackfill(tx);
  yield* writer.runInternal({ table: "replica_blob_owners" }, "DELETE FROM replica_blob_owners");
  yield* writer.runInternal({ table: "replica_blob_holds" }, "DELETE FROM replica_blob_holds WHERE reason <> 'pending_upload'");
  yield* writer.runInternal({ table: "replica_blob_upload_receipts" }, "DELETE FROM replica_blob_upload_receipts");
  yield* writer.runInternal({ table: "replica_blob_upload_abandonments" }, "DELETE FROM replica_blob_upload_abandonments");
  yield* writer.runInternal({ table: "replica_blobs" }, "DELETE FROM replica_blobs WHERE backed_up = 0 AND hash NOT IN (SELECT hash FROM replica_blob_holds)");
  yield* oweLogScrub(tx);
}
