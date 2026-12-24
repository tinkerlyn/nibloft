import { readableRows } from "../../downloads/store";
import { confirmsPersonalDocument, documentEditsHeld, documentWorkspaceInCatalog, fenceRefusedDocument, onlyPersonalRecovery } from "../../policy/document-access";
import type { MobileCatalogEntry, MobileCatalogWatermark } from "../../reuse/contracts";
import { purgePageData, type ReadTransaction, type Task, type WriteTransaction } from "../../storage";
import { storageTransaction } from "../../storage/transaction";
import { readCatalogState, readFrames } from "../../sync/catalog";
import { readOutbox } from "../../sync/outbox";
import { pendingTrashedPages } from "../../sync/view";
import {
  endDocumentAccess,
  endDraftAccess,
  endedAccessText,
  givesBackText,
  holdTrashedDocument,
  readRecoveredText,
  readTrashHolds,
  releaseTrashHold,
  serverStateRows,
  unsentEditorRows,
  unsentWork,
} from "./access";

/**
 * A database row's Document body: a row page the catalog does not list, readable through its database's source
 * projection (`readableRows`). What ends access to it, and what a restore generation change deletes, as the catalog's
 * purge does for its own pages (`purgePage` in sync/catalog.ts), in the same write. Losing authorization for a
 * shared row keeps the original unacknowledged edits locked. The downloaded body, remote and acknowledged rows,
 * snapshot, head, search entries and page files go.
 *
 * Once a row's projection frame is deleted, `document_row_sources` (migration 606) says which database it belongs to.
 * What makes a row unreadable, as where ink retires a row's source (`purgeSourceInk`): a catalog write that no longer
 * lists its database, a source projection batch without the row, and a refusal of the database's or the row's
 * projection. A projection the replica drops to save space, or clears while it checks grants again, does not: the
 * row's next projection decides. This module reads and writes storage only.
 *
 * A row without unsent work ends as soon as it is unreadable. A row with unsent work (an unretired draft or unsent
 * editor rows) is never ended by inference, because none of those signals tells a row in the trash, or out of the
 * account's reach for a while, from one deleted for good: the server refuses a row's projection with 404 whatever
 * happened to it, a batch leaves a trashed row out as it leaves out a deleted one, and a catalog's trash lists only the
 * pages the account has full access to in the spaces it is a member of, the first 50 of them. Such a row is held as
 * the trash holds a page (`holdRowBody`): its server state goes, its unsent rows stay with their IDs, nothing is sent,
 * and the hold records its database. Its draft's plain-text buffer stays as it is, and while the row cannot be read
 * the reader shows it only as the text typed into it (`draftOutOfView`). The hold ends only by a fact:
 *
 * - the row is readable again: released in that write, its rows sent as they are (`endRowBodies`, `settleHeldRow`, or
 *   `settleTrash` when a catalog lists the row itself);
 * - a source batch lists it as another page type: its rows have no Document to go to, and access ends;
 * - its last unsent work goes: the person discards the draft, or the draft retires and no unsent row is left, or the
 *   last unsent row is sent or deleted and there is no draft (the `document_row_hold_*` triggers of migration 606);
 * - the account recovery scrub, which signing out runs (`endAccountDocumentAccess`);
 * - this iPad deletes for good the row or its database, or a page above it or its space while the catalog lists the
 *   database there (`endDeletedRowBodies`).
 *
 * A row deleted for good on the web, or by another device, stays held until one of those: its typing, in a draft's rows
 * or in editor rows (`hiddenTyping`), is listed in the recovery list and offered in the reader with Discard. So is a row
 * whose only unsent rows give back text the server lost, without that text.
 *
 * A row page the catalog lists itself (shared directly, a favourite, one of the recents, the home page or the capture
 * target) is the catalog's while it does. Dropped with unsent work, it becomes a row body like any other: the catalog
 * removes only its own bookkeeping (`dropRowPage` in sync/catalog.ts), and `settleDroppedRows` decides in that write.
 */

type RowSource = { page_id: string; database_id: string };

function* rowSources(tx: ReadTransaction): Task<boolean> {
  return (yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'document_row_sources'")).length > 0;
}

/** Whether the replica holds a Document of the page: rows, a snapshot, a downloaded body or an unretired draft. */
function* holdsDocument(tx: ReadTransaction, pageId: string): Task<boolean> {
  const rows = yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_updates WHERE page_id = ?)
       OR EXISTS (SELECT 1 FROM download_pages WHERE page_id = ? AND kind = 'document')
       OR EXISTS (SELECT 1 FROM document_snapshots WHERE page_id = ?)
       OR EXISTS (SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0)`,
    [pageId, pageId, pageId, pageId],
  );
  return rows.length > 0;
}

/** A row body the current source projection of its database lists as a Document, as `readableDocument` reads it. */
function* readableRow(tx: ReadTransaction, pageId: string): Task<boolean> {
  return (
    (yield* tx.all(`SELECT 1 ${readableRows} AND r.subject = ? AND coalesce(r.body->>'$.row.pageType', 'document') = 'document' LIMIT 1`, [pageId])).length > 0
  );
}

/**
 * Whether the reader can show nothing of page `pageId`: the catalog does not list it, and no current source projection
 * of its database lists it as a Document (`readableRow`). Such a page is in the trash, held (`holdRowBody`), or a row
 * whose database's projection was dropped (access is being checked again, a new session, an unfollowed database) and
 * not fetched again yet. A page the catalog lists is in view whatever else it says of it (locked, read-only, reset).
 */
export function* outOfView(tx: ReadTransaction, pageId: string): Task<boolean> {
  if ((yield* tx.all("SELECT 1 FROM sync_frames WHERE key = 'page:' || ?", [pageId])).length) return false;
  return !(yield* rowSources(tx)) || !(yield* readableRow(tx, pageId));
}

/**
 * Whether the reader shows a draft of this page only as the person's own text: its rows and its plain-text buffer can
 * hold copies of other people's, whose page it cannot show (`outOfView`), in the trash like anywhere else.
 */
export function* draftOutOfView(tx: ReadTransaction, pageId: string): Task<boolean> {
  return (yield* rowSources(tx)) && (yield* outOfView(tx, pageId));
}

/**
 * The pages the app shows no more because this iPad's own request to trash them, or a page above them, waits for its
 * answer, though the catalog still lists them. A database row shows through its database, so it goes with that. While
 * access is being checked again, the app applies no such request (`readSidebarSnapshot`).
 */
export function* trashRequested(tx: ReadTransaction): Task<ReadonlySet<string>> {
  if (!(yield* tx.all("SELECT 1 FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.trash' LIMIT 1")).length) return new Set();
  const catalog = yield* readCatalogState(tx);
  return !catalog || catalog.reset ? new Set() : pendingTrashedPages(yield* readFrames(tx), yield* readOutbox(tx));
}

/**
 * Whether recovery text is all that is left of page `pageId`, and the catalog lists neither the page nor its database.
 * A catalog write that drops a shared page locks such text with it (`fenceCatalogDocuments`), so text that is not
 * locked is of a page this iPad deleted for good since, itself or with its space, which no grant check can change.
 */
function* deletedHere(tx: ReadTransaction, pageId: string): Task<boolean> {
  if ((yield* unsentWork(tx, pageId)) || (yield* readRecoveredText(tx, pageId)) === undefined) return false;
  const database = yield* rowDatabase(tx, pageId);
  return !(yield* tx.all("SELECT 1 FROM sync_frames WHERE key IN ('page:' || ?, 'page:' || ?)", [pageId, database])).length;
}

/**
 * Whether the catalog awaits a grant check, which can end access to a shared space, and page `pageId` is not known to be
 * the account's own: by its workspace, by its database's, as a held row, as another row is locked instead of held
 * (`endAbsentRow`), or because all that is left of it is text isolated from a page of the account's own; nor deleted by
 * this iPad (`deletedHere`). Its unsent work then counts as locked, though no lock is stored (`document_edit_holds`): it
 * is kept as it is, and not shown, copied, sent or discarded, until the next whole catalog clears the reset, or locks
 * it. The reset is stored, so a relaunch changes nothing. A request that fails sets no reset: offline, a page stays as
 * it was.
 */
export function* accessUnknown(tx: ReadTransaction, pageId: string): Task<boolean> {
  if (!(yield* readCatalogState(tx))?.reset) return false;
  if ((yield* readTrashHolds(tx)).some(({ page_id, database_id }) => page_id === pageId && database_id !== null)) return false;
  if ((yield* onlyPersonalRecovery(tx, pageId)) || (yield* deletedHere(tx, pageId))) return false;
  return !(yield* confirmsPersonalDocument(tx, pageId)) && !(yield* confirmsPersonalDocument(tx, yield* rowDatabase(tx, pageId)));
}

/**
 * The typing in the unsent editor rows of a page the reader cannot show (`outOfView`), or that the app shows no more
 * while this iPad's own request to trash it waits (`requested`, `trashRequested`): what an end of access would leave of
 * the page (`endedAccessText`), its draft's typing included when it has both, each once. `server`: some of those rows
 * give back text the server lost, which Discard deletes too. No `text`: the rows typed nothing, and some give back text
 * the server lost (`givesBackText`). That is not the person's, so it is never read out here; an end of access deletes
 * it. Only while the page is held: until then the page may only be out of view for now. Undefined for any other page,
 * when its rows do neither (an end of access would then offer nothing either), and while the page's edits are locked:
 * what was typed in a page the account may no longer read stays hidden until access to it is proven again, also while the
 * catalog awaits a grant check (`accessUnknown`).
 */
export function* hiddenTyping(
  tx: ReadTransaction,
  pageId: string,
  requested?: ReadonlySet<string>,
): Task<{ text?: string; server: boolean } | undefined> {
  if (yield* documentEditsHeld(tx, pageId)) return;
  if (!(yield* rowSources(tx)) || !(yield* unsentEditorRows(tx, pageId))) return;
  if (!(yield* outOfView(tx, pageId)) && !(requested ?? (yield* trashRequested(tx))).has(yield* rowDatabase(tx, pageId))) return;
  if (yield* accessUnknown(tx, pageId)) return;
  const text = yield* endedAccessText(tx, pageId);
  if (text === undefined) {
    if (!(yield* tx.all("SELECT 1 FROM document_trash WHERE page_id = ?", [pageId])).length) return;
    if (!(yield* givesBackText(tx, pageId, (yield* readCatalogState(tx))?.watermark.incarnation))) return;
  }
  return { text, server: (yield* serverStateRows(tx, pageId)).size > 0 };
}

/** The pages with unsent editor rows that the reader offers out of place (`hiddenTyping`), for the sidebar's recovery list. */
export function* hiddenTypingPages(tx: ReadTransaction): Task<string[]> {
  const pages: string[] = [];
  const edited = yield* tx.all<{ page_id: string }>("SELECT DISTINCT page_id FROM document_edits ORDER BY 1");
  const requested = edited.length ? yield* trashRequested(tx) : undefined;
  for (const { page_id } of edited) if ((yield* hiddenTyping(tx, page_id, requested)) !== undefined) pages.push(page_id);
  return pages;
}

/**
 * In a write that changes whether typing is listed (`hiddenTypingPages`) without changing a row of the tables the
 * sidebar follows: what a trigger deletes and a hold that was not there report no change.
 */
export function relistTyping(tx: WriteTransaction, pageId: string): void {
  storageTransaction(tx).invalidate({ table: "document_trash", key: pageId });
}

function* schedulePurge(tx: WriteTransaction, kind: "blob" | "stage" | "cache", id: string): Task<void> {
  yield* tx.run({ table: "sync_file_purges" }, "INSERT OR IGNORE INTO sync_file_purges VALUES (?, ?)", [kind, id]);
}

/** The page's server state goes as the catalog's purge removes it (`purgePage`), its files after the commit. */
function* purgeBody(tx: WriteTransaction, pageId: string, keepLocal: boolean, now: number, deferSearch: boolean, keepUnsent: boolean | "local"): Task<void> {
  for (const hash of yield* purgePageData(tx, pageId, keepLocal, now, deferSearch, undefined, keepUnsent)) yield* schedulePurge(tx, "blob", hash);
  const stages = yield* tx.all<{ stage_id: string }>("SELECT stage_id FROM sync_page_staging WHERE page_id = ?", [pageId]);
  for (const { stage_id } of stages) yield* schedulePurge(tx, "stage", stage_id);
  yield* tx.run({ table: "sync_page_staging", key: pageId }, "DELETE FROM sync_page_staging WHERE page_id = ?", [pageId]);
  yield* schedulePurge(tx, "cache", "");
}

/**
 * Access to a row's Document body ended, in the caller's write: its editor rows become recovery text, a draft of it
 * keeps only what was typed (`endDraftAccess`), which releases its hold (the `document_row_hold_*` triggers), the rest
 * of its rows and server state go, and its source is forgotten.
 */
function* endRowBody(tx: WriteTransaction, pageId: string, now: number, deferSearch: boolean): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) {
    yield* purgeBody(tx, pageId, false, now, deferSearch, true);
    return;
  }
  const personal = yield* confirmsPersonalDocument(tx, pageId);
  yield* endDocumentAccess(tx, pageId, personal);
  yield* endDraftAccess(tx, pageId, "access", personal);
  yield* purgeBody(tx, pageId, false, now, deferSearch, false);
  yield* tx.run({ table: "document_row_sources", key: pageId }, "DELETE FROM document_row_sources WHERE page_id = ?", [pageId]);
}

/**
 * Row body `pageId` of database `databaseId` became unreadable: held as the trash holds a page, naming itself as the
 * trashed page, when it has unsent work. Its server state goes; its unsent rows stay with their IDs, and a draft's
 * acknowledged rows too, which it is edited on until its body is downloaded again (`holdTrashedDocument`). `watermark`
 * is that of the catalog write that no longer lists the database; otherwise the stored catalog's. False when there is
 * nothing unsent to keep.
 */
function* holdRowBody(
  tx: WriteTransaction,
  pageId: string,
  databaseId: string,
  workspaceId: string | undefined,
  watermark: MobileCatalogWatermark | undefined,
  now: number,
  deferSearch: boolean,
): Task<boolean> {
  const current = watermark ?? (yield* readCatalogState(tx))?.watermark;
  if (!current) return false;
  const kept = yield* holdTrashedDocument(tx, pageId, {
    root: pageId,
    generation: current.incarnation,
    stamp: JSON.stringify(current),
    database: databaseId,
    workspace: workspaceId,
  });
  if (!kept) return false;
  yield* purgeBody(tx, pageId, false, now, deferSearch, kept === "local" ? kept : true);
  return true;
}

/**
 * A row absent from what decides its access: held when it has unsent work (`holdRowBody`), otherwise ended. A row held
 * already stays held. A row with no Document left has no hold either (the `document_row_hold_*` triggers released it
 * in the write that took its last unsent work): its source is forgotten.
 */
function* endAbsentRow(
  tx: WriteTransaction,
  row: RowSource & { held: number },
  now: number,
  deferSearch: boolean,
  frames: readonly MobileCatalogEntry[],
  watermark?: MobileCatalogWatermark,
): Task<void> {
  const { page_id: pageId, database_id: databaseId } = row;
  const generation = (yield* readCatalogState(tx))?.watermark.incarnation;
  if (yield* fenceRefusedDocument(tx, pageId, frames, generation)) {
    yield* purgeBody(tx, pageId, false, now, deferSearch, true);
    return;
  }
  if (!(yield* holdsDocument(tx, pageId))) {
    yield* tx.run({ table: "document_row_sources", key: pageId }, "DELETE FROM document_row_sources WHERE page_id = ?", [pageId]);
    return;
  }
  if (row.held) return;
  const workspaceId = documentWorkspaceInCatalog(frames, databaseId);
  if (!(yield* holdRowBody(tx, pageId, databaseId, workspaceId, watermark, now, deferSearch))) yield* endRowBody(tx, pageId, now, deferSearch);
}

/** Whether batch `selection` lists row `pageId` as another page type than a Document. */
function* listedOtherType(tx: ReadTransaction, selection: string, pageId: string): Task<boolean> {
  const rows = yield* tx.all(
    "SELECT 1 FROM database_frames WHERE selection = ? AND kind = 'row' AND subject = ? AND coalesce(body->>'$.row.pageType', 'document') <> 'document'",
    [selection, pageId],
  );
  return rows.length > 0;
}

/**
 * The row bodies of `scope.database`, or row `scope.row`, may have become unreadable, in the caller's write: a catalog
 * write no longer lists the database (`watermark`, that write's), or the database's or the row's projection was refused. With
 * `scope.selection`, a source projection batch of the database was just published, which lists every row the account
 * may read in it: a row it does not list has left the database (deleted, moved out or trashed), and is held or ended
 * (`endAbsentRow`). A row it lists is released from its hold once the stored catalog lets it be read; until then (the
 * catalog that lists its database again comes after this batch) it stays held. A row it lists as another page type has
 * no Document to send its rows to, which is a fact: access ends, as `settleTrash` decides for a page. A row the catalog
 * lists is the catalog's while it does (`purgePage`, or `dropRowPage` once it drops it with unsent work). A row created
 * on this iPad that no projection has listed yet keeps its draft through a batch: its create command may still be on
 * its way.
 */
export function* endRowBodies(
  tx: WriteTransaction,
  now: number,
  scope: { database?: string; row?: string; selection?: string },
  watermark?: MobileCatalogWatermark,
  previous?: readonly MobileCatalogEntry[],
): Task<void> {
  if (!(yield* rowSources(tx))) return;
  const filter = [scope.database ?? null, scope.database ?? null, scope.row ?? null, scope.row ?? null];
  const drafts =
    scope.selection === undefined
      ? `UNION SELECT page_id, database_id FROM document_drafts WHERE retired = 0 AND database_id IS NOT NULL
           AND (? IS NULL OR database_id = ?) AND (? IS NULL OR page_id = ?)`
      : "";
  const candidates = yield* tx.all<RowSource & { present: number; held: number }>(
    `SELECT c.page_id, c.database_id,
       EXISTS (SELECT 1 FROM database_frames r WHERE r.selection = ? AND r.kind = 'row' AND r.subject = c.page_id) AS present,
       EXISTS (SELECT 1 FROM document_trash t WHERE t.page_id = c.page_id) AS held
     FROM (SELECT page_id, database_id FROM document_row_sources WHERE (? IS NULL OR database_id = ?) AND (? IS NULL OR page_id = ?) ${drafts}) c
     WHERE NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || c.page_id)
     ORDER BY c.page_id`,
    [scope.selection ?? null, ...filter, ...(drafts ? filter : [])],
  );
  if (scope.selection !== undefined) {
    // Typing in a row that was not held while it could not be read is in the page again, and leaves the list.
    const listed = yield* tx.all<{ page_id: string }>(
      `SELECT DISTINCT e.page_id FROM document_edits e JOIN database_frames r ON r.selection = ? AND r.kind = 'row' AND r.subject = e.page_id`,
      [scope.selection],
    );
    for (const { page_id } of listed) relistTyping(tx, page_id);
  }
  // A row the batch lists and the trash does not hold has nothing to settle: the batch is all that changes for it.
  const rows = candidates.filter(({ present, held }) => !present || held);
  if (!rows.length) return;
  const frames = previous ?? (yield* readFrames(tx));
  for (const row of rows) {
    if (!row.present) yield* endAbsentRow(tx, row, now, rows.length > 1, frames, watermark);
    else if (yield* readableRow(tx, row.page_id)) yield* releaseTrashHold(tx, row.page_id);
    else if (yield* listedOtherType(tx, scope.selection!, row.page_id)) yield* endRowBody(tx, row.page_id, now, rows.length > 1);
  }
}

/**
 * In each catalog write, for the hold of row body `pageId` (`settleTrash`), with the catalog's frames written: released
 * once the row is readable, which this catalog can make it by listing its database again. Nothing else a catalog says
 * ends it, whatever its trash shows, and it is never purged as a catalog page: that purge would clear its database's
 * projections. A released row's rows are sent, as before rows had a trash hold.
 */
export function* settleHeldRow(tx: WriteTransaction, pageId: string): Task<void> {
  if (!(yield* readableRow(tx, pageId))) return;
  yield* releaseTrashHold(tx, pageId);
  // Read through this database now: a hold under a database the replica could not name (the row itself, `rowDatabase`)
  // or one it recorded before the row moved would otherwise be taken again (`endUnlistedRowBodies`).
  const [frame] = yield* tx.all<{ source: string }>(`SELECT r.source ${readableRows} AND r.subject = ? LIMIT 1`, [pageId]);
  if (!frame) return;
  yield* tx.run({ table: "document_row_sources", key: pageId }, "UPDATE document_row_sources SET database_id = ? WHERE page_id = ?", [frame.source, pageId]);
}

/**
 * In each catalog write: pages it lists as something other than a row (a row moved out of its database on the web, say)
 * belong to no database any more, and the database recorded for them is forgotten. Otherwise a later hold of such a page
 * would be taken for a row's (`knownRowDatabase` in `settleTrash`). A database's batch that drops its frame after this
 * records it again (`document_row_source_kept`), until the next catalog write.
 */
export function* forgetListedPageSources(tx: WriteTransaction): Task<void> {
  if (!(yield* rowSources(tx))) return;
  yield* tx.run(
    { table: "document_row_sources" },
    `DELETE FROM document_row_sources WHERE EXISTS (SELECT 1 FROM sync_frames f
       WHERE f.key = 'page:' || document_row_sources.page_id AND coalesce(f.frame->>'kind', 'page') <> 'row')`,
  );
}

/** A row page the catalog listed itself and stopped listing in a catalog write, with unsent work, and its database. */
export type DroppedRow = { page: string; database: string };

/**
 * The database of row `pageId` as this replica recorded it: from a frame of it that a projection dropped
 * (`document_row_sources`), or from its draft. Undefined when it recorded neither.
 */
export function* knownRowDatabase(tx: ReadTransaction, pageId: string): Task<string | undefined> {
  if (!(yield* rowSources(tx))) return;
  const [source] = yield* tx.all<{ database_id: string }>("SELECT database_id FROM document_row_sources WHERE page_id = ?", [pageId]);
  if (source) return source.database_id;
  const [draft] = yield* tx.all<{ database_id: string }>("SELECT database_id FROM document_drafts WHERE page_id = ? AND database_id IS NOT NULL", [pageId]);
  return draft?.database_id;
}

/**
 * The database of row page `pageId` when the catalog that drops it does not name it (no parent: shared directly, its
 * database not listed): as recorded (`knownRowDatabase`), else the source of a row frame of it that a projection holds,
 * else the row itself. A hold that records the row as its database is released when the row can be read again, by the
 * catalog listing it or a projection listing it as a Document, and ends by this iPad deleting the row for good, Discard,
 * its last unsent work going, or the account recovery scrub: never by deleting a database, which this iPad cannot name.
 */
export function* rowDatabase(tx: ReadTransaction, pageId: string): Task<string> {
  const known = yield* knownRowDatabase(tx, pageId);
  if (known !== undefined) return known;
  const [frame] = yield* tx.all<{ source: string }>(
    "SELECT source FROM database_frames WHERE kind = 'row' AND subject = ? AND source IS NOT NULL ORDER BY selection LIMIT 1",
    [pageId],
  );
  return frame?.source ?? pageId;
}

/** Row `pageId` belongs to `databaseId`, as a catalog that drops it says: what decides its access from now on. */
export function* recordRowSource(tx: WriteTransaction, pageId: string, databaseId: string): Task<void> {
  if (!(yield* rowSources(tx))) return;
  yield* tx.run({ table: "document_row_sources", key: pageId }, "INSERT OR REPLACE INTO document_row_sources(page_id, database_id) VALUES (?, ?)", [
    pageId,
    databaseId,
  ]);
}

/**
 * In the catalog write that stopped listing them, once its state is saved (`watermark`, its own): row pages the catalog
 * listed itself (a favourite, one of the recents, shared directly, the home page or the capture target) that have
 * unsent work. From this write on their database decides, as for any row with unsent work: a row its database's current
 * source projection lists as a Document is read through it, and nothing happens to it; any other is held
 * (`holdRowBody`), whatever the catalog's trash shows, or locked when `previous`, the frames before this write, does
 * not show it in a workspace of the account's own (`endAbsentRow`). A row this write held already (its database left
 * the catalog in it, `endRowBodies` or `endUnlistedRowBodies`) stays as it is.
 */
export function* settleDroppedRows(
  tx: WriteTransaction, now: number, rows: readonly DroppedRow[], watermark: MobileCatalogWatermark, previous: readonly MobileCatalogEntry[],
): Task<void> {
  if (!rows.length || !(yield* rowSources(tx))) return;
  for (const { page, database } of rows) {
    const held = yield* tx.all("SELECT 1 FROM document_trash WHERE page_id = ?", [page]);
    if (held.length || (yield* readableRow(tx, page))) continue;
    yield* endAbsentRow(tx, { page_id: page, database_id: database, held: 0 }, now, rows.length > 1, previous, watermark);
  }
}

/**
 * In each catalog write, after its holds are settled: a row body of a database the catalog does not list, which the
 * trash does not hold, ends as the write that stopped listing the database ended those without unsent work
 * (`endAbsentRow`). Such a body is left when its hold is released by its last unsent work going: the
 * `document_row_hold_*` triggers cannot end a body. A row body of a listed database is left to that database's next
 * batch or refusal.
 */
export function* endUnlistedRowBodies(tx: WriteTransaction, now: number, previous: readonly MobileCatalogEntry[]): Task<void> {
  if (!(yield* rowSources(tx))) return;
  const rows = yield* tx.all<RowSource & { held: number }>(
    `SELECT s.page_id, s.database_id, 0 AS held FROM document_row_sources s
     WHERE NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || s.database_id)
       AND NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || s.page_id)
       AND NOT EXISTS (SELECT 1 FROM document_trash t WHERE t.page_id = s.page_id)
     ORDER BY s.page_id`,
  );
  for (const row of rows) yield* endAbsentRow(tx, row, now, rows.length > 1, previous);
}

/**
 * Read before this iPad's deletion purges them: the rows with unsent work that the catalog lists with no parent and
 * that the current source projection of one of `databases` lists (`readableRows`). `endDeletedRowBodies` ends them.
 */
export function* listedRowsOf(tx: ReadTransaction, databases: readonly string[]): Task<string[]> {
  if (!(yield* rowSources(tx))) return [];
  const rows = yield* tx.all<{ page_id: string }>(
    `SELECT DISTINCT r.subject AS page_id ${readableRows} AND s.database_id IN (SELECT value FROM json_each(?))
       AND EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || r.subject AND f.frame->>'kind' = 'row' AND f.frame->>'parentId' IS NULL)
       AND (EXISTS (SELECT 1 FROM document_updates u WHERE u.page_id = r.subject AND u.origin = 'local' AND u.acknowledged = 0)
         OR EXISTS (SELECT 1 FROM document_drafts d WHERE d.page_id = r.subject AND d.retired = 0))
     ORDER BY 1`,
    [JSON.stringify(databases)],
  );
  return rows.map(({ page_id }) => page_id);
}

/**
 * This iPad deleted pages for good, in the write in which the server's answer confirms it: page `pages[0]` and the
 * pages the stored catalog lists below it, walked before the purge (`purgeConfirmedPermanentDelete`), or the pages the
 * stored catalog lists in a space (`removeConfirmedSpace`). That ends every row body, held or not, whose row or
 * database is one of them: its typing is offered once, as for any end of access. A database the catalog lists under
 * the deleted page or in the deleted space is among `pages`. A database the catalog does not list may have moved since
 * it was last listed, and where it is now is unknown: its held rows stay held, as missing a fact only keeps them longer.
 * A page the catalog lists is the catalog's, which the walk reaches when it is below the deleted page. A row it lists
 * with no parent (shared directly, a favourite or one of the recents, its database not listed above it) ends here only
 * when it has unsent work and the current source projection of a deleted database listed it before the purge
 * (`listedRowsOf`, `listed`): the evidence that makes a row readable through its database. The database the replica
 * recorded for such a row may be stale (the row moved), so it ends nothing; the catalog's next write decides. A space's
 * deletion needs no `listed`: such a row is a page of the space, which its purge already ends (`purgePage`).
 */
export function* endDeletedRowBodies(tx: WriteTransaction, now: number, pages: readonly string[], listed: readonly string[] = []): Task<void> {
  if (!(yield* rowSources(tx))) return;
  const deleted = JSON.stringify(pages);
  const rows = yield* tx.all<RowSource>(
    `SELECT c.page_id, c.database_id FROM (
       SELECT page_id, database_id FROM document_row_sources
       UNION SELECT page_id, database_id FROM document_trash WHERE database_id IS NOT NULL
       UNION SELECT page_id, database_id FROM document_drafts WHERE retired = 0 AND database_id IS NOT NULL
     ) c
     WHERE NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || c.page_id)
       AND (c.page_id IN (SELECT value FROM json_each(?)) OR c.database_id IN (SELECT value FROM json_each(?)))
     ORDER BY c.page_id`,
    [deleted, deleted],
  );
  const ended = [...new Set([...rows.map(({ page_id }) => page_id), ...listed])].sort();
  for (const page_id of ended) {
    if (yield* holdsDocument(tx, page_id)) yield* endRowBody(tx, page_id, now, ended.length > 1);
    else yield* tx.run({ table: "document_row_sources", key: page_id }, "DELETE FROM document_row_sources WHERE page_id = ?", [page_id]);
  }
}

/**
 * The catalog's restore generation changed, or the replica was restored from a backup, in the catalog's write: as for
 * the catalog's own pages (`purgePage` with the page kept), every other page's downloaded body, snapshot, remote and
 * acknowledged rows and search entries of the old generation go, and its unsent rows stay, for the sender to
 * reconcile with what the server holds in the new generation (`reconcileDocumentRows`). Those pages are database
 * rows' bodies: `catalogPages`, the pages of the previous catalog, are the catalog purge's.
 */
export function* endRowBodyGeneration(tx: WriteTransaction, now: number, catalogPages: ReadonlySet<string>): Task<void> {
  const pages = (yield* tx.all<{ page_id: string }>(
    `SELECT page_id FROM document_updates WHERE acknowledged = 1
     UNION SELECT page_id FROM document_snapshots
     UNION SELECT page_id FROM download_pages WHERE kind = 'document' ORDER BY 1`,
  )).filter(({ page_id }) => !catalogPages.has(page_id));
  for (const { page_id } of pages) yield* purgeBody(tx, page_id, true, now, pages.length > 1, true);
}
