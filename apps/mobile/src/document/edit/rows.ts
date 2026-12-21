import { Doc, encodeStateAsUpdate } from "yjs";
import { readableRows } from "../../downloads/store";
import type { MobileCatalogWatermark } from "../../reuse/contracts";
import { purgePageData, type ReadTransaction, type Task, type WriteTransaction } from "../../storage";
import { readCatalogState } from "../../sync/catalog";
import { editDraft } from "../draftText";
import { deleteDraftText, endDocumentAccess, endDraftAccess, holdTrashedDocument, releaseTrashHold } from "./access";

/**
 * A database row's Document body: a row page the catalog does not list, readable through its database's source
 * projection (`readableRows`). What ends access to it, and what a restore generation change deletes, as the catalog's
 * purge does for its own pages (`purgePage` in sync/catalog.ts), in the same write: unsent editor rows become recovery
 * text (`endDocumentAccess`), a row created on this iPad keeps only what was typed into it (`endDraftAccess`), and the
 * downloaded body, remote and acknowledged rows, snapshot, head, search entries and page files go.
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
 * its draft's plain-text buffer keeps only the typing (`keepTypedBuffer`), and the hold records its database and where
 * that database is (`RowPlace`). The hold ends only by a fact:
 *
 * - the row is readable again: released in that write, its rows sent as they are (`endRowBodies`, `settleHeldRow`);
 * - a source batch lists it as another page type: its rows have no Document to go to, and access ends;
 * - its last unsent work goes: the person discards the draft, or the draft retires and no unsent row is left, or the
 *   last unsent row is sent or deleted and there is no draft (the `document_row_hold_*` triggers of migration 606);
 * - the account recovery scrub, which signing out runs (`endAccountDocumentAccess`);
 * - this iPad deletes for good the row, its database, a page above it or its space (`endDeletedRowBodies`).
 *
 * A row deleted for good on the web, or by another device, stays held until one of those: its typing is listed in the
 * recovery list and offered in the reader with Discard.
 */

/**
 * Where a database is: its space, and the pages above it, nearest first. The walk ends at a page the catalog does not
 * list, after that page's own ID.
 */
export type RowPlace = { workspace: string; ancestors: string[] };

/** A catalog write that no longer lists a database: its watermark, and where the database was in the catalog before. */
export type RowCatalog = { watermark: MobileCatalogWatermark; place(databaseId: string): RowPlace | undefined };

/** Where database `databaseId` is among the page frames of one catalog (`frame`). */
export function rowPlace(databaseId: string, frame: (id: string) => { workspaceId: string; parentId?: string | null } | undefined): RowPlace | undefined {
  const database = frame(databaseId);
  if (!database) return;
  const ancestors: string[] = [];
  for (let id = database.parentId; id && ancestors.length < 1000; id = frame(id)?.parentId) ancestors.push(id);
  return { workspace: database.workspaceId, ancestors };
}

type RowSource = { page_id: string; database_id: string };

/** Where database `databaseId` is in the stored catalog, if the catalog lists it. */
function* listedPlace(tx: ReadTransaction, databaseId: string): Task<RowPlace | undefined> {
  const frames = yield* tx.all<{ id: string; workspace: string; parent: string | null }>(
    `WITH RECURSIVE up(id, depth) AS (
       SELECT ?, 0
       UNION ALL SELECT f.frame->>'parentId', up.depth + 1 FROM up JOIN sync_frames f ON f.key = 'page:' || up.id
         WHERE f.frame->>'parentId' IS NOT NULL AND up.depth < 1000
     )
     SELECT f.frame->>'id' AS id, f.frame->>'workspaceId' AS workspace, f.frame->>'parentId' AS parent FROM up JOIN sync_frames f ON f.key = 'page:' || up.id`,
    [databaseId],
  );
  const listed = new Map(frames.map(({ id, workspace, parent }) => [id, { workspaceId: workspace, parentId: parent }]));
  return rowPlace(databaseId, (id) => listed.get(id));
}

/** The hold of row body `pageId` records where its database is, when that is known. */
function* recordPlace(tx: WriteTransaction, pageId: string, place: RowPlace | undefined): Task<void> {
  if (!place) return;
  yield* tx.run({ table: "document_trash", key: pageId }, "UPDATE document_trash SET workspace_id = ?, ancestors = ? WHERE page_id = ?", [
    place.workspace,
    JSON.stringify(place.ancestors),
    pageId,
  ]);
}

/**
 * A held row body may never be released: its row may be deleted for good, which nothing tells this iPad. So its
 * draft's plain-text buffer, which holds the whole text the person saw, other people's included, keeps only what was
 * typed into it, in the write that holds it (`holdRowBody`, whose purge of the body owes a log scrub): the buffer's
 * text and its bytes kept for the account export (`sync_detached_updates`) become that text. A buffer with no typing
 * recorded (the person only deleted, or an earlier build wrote it) goes whole, as ending access keeps nothing of it
 * (`draftTexts`): the draft is left with its rows, and once released it retires as any draft. Released, a draft whose
 * buffer kept typing offers that text with Copy, as any buffer.
 */
function* keepTypedBuffer(tx: WriteTransaction, pageId: string): Task<void> {
  const [draft] = yield* tx.all<{ create_id: string; typed: string | null }>(
    `SELECT d.create_id, e.typed FROM document_drafts d
       LEFT JOIN document_draft_edits e ON e.operation_id = d.create_id AND e.page_id = d.page_id
     WHERE d.page_id = ? AND d.retired = 0 AND d.recovery_text IS NOT NULL`,
    [pageId],
  );
  if (!draft) return;
  const typed = draft.typed ?? "";
  if (!typed.trim()) {
    yield* tx.run({ table: "document_drafts", key: pageId }, "UPDATE document_drafts SET recovery_text = NULL WHERE page_id = ?", [pageId]);
    yield* tx.run({ table: "sync_detached_updates", key: pageId }, "DELETE FROM sync_detached_updates WHERE page_id = ? AND operation_id = ?", [
      pageId,
      draft.create_id,
    ]);
    yield* deleteDraftText(tx, pageId, [draft.create_id]);
  } else {
    const doc = new Doc();
    let bytes: Uint8Array;
    try {
      editDraft(doc, [], typed);
      bytes = encodeStateAsUpdate(doc);
    } finally {
      doc.destroy();
    }
    yield* tx.run({ table: "document_drafts", key: pageId }, "UPDATE document_drafts SET recovery_text = ? WHERE page_id = ?", [typed, pageId]);
    yield* tx.run({ table: "sync_detached_updates", key: pageId }, "UPDATE sync_detached_updates SET bytes = ? WHERE page_id = ? AND operation_id = ?", [
      bytes,
      pageId,
      draft.create_id,
    ]);
  }
}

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
 * Whether the trash holds row body `pageId` while its database's source projection does not list it as a Document:
 * the reader shows its draft's plain-text buffer only as the text typed into it (`shownBuffer`).
 */
export function* heldRowBody(tx: ReadTransaction, pageId: string): Task<boolean> {
  if (!(yield* rowSources(tx))) return false;
  const held = yield* tx.all("SELECT 1 FROM document_trash WHERE page_id = ? AND database_id IS NOT NULL", [pageId]);
  return held.length > 0 && !(yield* readableRow(tx, pageId));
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
  yield* endDocumentAccess(tx, pageId);
  yield* endDraftAccess(tx, pageId);
  yield* purgeBody(tx, pageId, false, now, deferSearch, false);
  yield* tx.run({ table: "document_row_sources", key: pageId }, "DELETE FROM document_row_sources WHERE page_id = ?", [pageId]);
}

/**
 * Row body `pageId` of database `databaseId` became unreadable: held as the trash holds a page, naming itself as the
 * trashed page, when it has unsent work. Its server state goes; its unsent rows stay with their IDs, and a draft's
 * acknowledged rows too, which it is edited on until its body is downloaded again (`holdTrashedDocument`). `catalog`
 * is the catalog write that no longer lists the database; otherwise the stored catalog says where the database is.
 * False when there is nothing unsent to keep.
 */
function* holdRowBody(
  tx: WriteTransaction,
  pageId: string,
  databaseId: string,
  catalog: RowCatalog | undefined,
  now: number,
  deferSearch: boolean,
): Task<boolean> {
  const watermark = catalog?.watermark ?? (yield* readCatalogState(tx))?.watermark;
  if (!watermark) return false;
  const kept = yield* holdTrashedDocument(tx, pageId, {
    root: pageId,
    generation: watermark.incarnation,
    stamp: JSON.stringify(watermark),
    database: databaseId,
  });
  if (!kept) return false;
  yield* recordPlace(tx, pageId, catalog ? catalog.place(databaseId) : yield* listedPlace(tx, databaseId));
  yield* keepTypedBuffer(tx, pageId);
  yield* purgeBody(tx, pageId, false, now, deferSearch, kept === "local" ? kept : true);
  return true;
}

/**
 * A row absent from what decides its access: held when it has unsent work (`holdRowBody`), otherwise ended. A row held
 * already stays held; the place it records follows its database while a catalog lists it, so that it is where the
 * last catalog that listed the database had it. A row with no Document left has no hold either (the
 * `document_row_hold_*` triggers released it in the write that took its last unsent work): its source is forgotten.
 */
function* endAbsentRow(tx: WriteTransaction, row: RowSource & { held: number }, now: number, deferSearch: boolean, catalog?: RowCatalog): Task<void> {
  const { page_id: pageId, database_id: databaseId } = row;
  if (!(yield* holdsDocument(tx, pageId))) {
    yield* tx.run({ table: "document_row_sources", key: pageId }, "DELETE FROM document_row_sources WHERE page_id = ?", [pageId]);
    return;
  }
  if (row.held) return yield* recordPlace(tx, pageId, catalog ? catalog.place(databaseId) : yield* listedPlace(tx, databaseId));
  if (!(yield* holdRowBody(tx, pageId, databaseId, catalog, now, deferSearch))) yield* endRowBody(tx, pageId, now, deferSearch);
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
 * write no longer lists the database (`catalog`), or the database's or the row's projection was refused. With
 * `scope.selection`, a source projection batch of the database was just published, which lists every row the account
 * may read in it: a row it does not list has left the database (deleted, moved out or trashed), and is held or ended
 * (`endAbsentRow`). A row it lists is released from its hold once the stored catalog lets it be read; until then (the
 * catalog that lists its database again comes after this batch) it stays held. A row it lists as another page type has
 * no Document to send its rows to, which is a fact: access ends, as `settleTrash` decides for a page. A row the catalog
 * lists is the catalog's (`purgePage`). A row created on this iPad that no projection has listed yet keeps its draft
 * through a batch: its create command may still be on its way.
 */
export function* endRowBodies(
  tx: WriteTransaction,
  now: number,
  scope: { database?: string; row?: string; selection?: string },
  catalog?: RowCatalog,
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
  // A row the batch lists and the trash does not hold has nothing to settle: the batch is all that changes for it.
  const rows = candidates.filter(({ present, held }) => !present || held);
  for (const row of rows) {
    if (!row.present) yield* endAbsentRow(tx, row, now, rows.length > 1, catalog);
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
  if (yield* readableRow(tx, pageId)) yield* releaseTrashHold(tx, pageId);
}

/**
 * In each catalog write, after its holds are settled: a row body of a database the catalog does not list, which the
 * trash does not hold, ends as the write that stopped listing the database ended those without unsent work
 * (`endAbsentRow`). Such a body is left when its hold is released by its last unsent work going: the
 * `document_row_hold_*` triggers cannot end a body. A row body of a listed database is left to that database's next
 * batch or refusal.
 */
export function* endUnlistedRowBodies(tx: WriteTransaction, now: number): Task<void> {
  if (!(yield* rowSources(tx))) return;
  const rows = yield* tx.all<RowSource & { held: number }>(
    `SELECT s.page_id, s.database_id, 0 AS held FROM document_row_sources s
     WHERE NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || s.database_id)
       AND NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || s.page_id)
       AND NOT EXISTS (SELECT 1 FROM document_trash t WHERE t.page_id = s.page_id)
     ORDER BY s.page_id`,
  );
  for (const row of rows) yield* endAbsentRow(tx, row, now, rows.length > 1);
}

/**
 * This iPad deleted pages for good, in the write in which the server's answer confirms it: page `pages[0]` and the
 * catalog's pages below it (`purgeConfirmedPermanentDelete`), or the pages of space `space` (`removeConfirmedSpace`).
 * That ends every row body, held or not, whose row or database is one of them, and every held row body of a database
 * the catalog no longer lists whose recorded place (`RowPlace`) has one of them above it or is in `space`: its typing
 * is offered once, as for any end of access. A database the catalog lists is where the catalog has it, and its pages
 * below the deleted page are among `pages`. A hold whose place was never recorded (its database was not listed when
 * it was held) stays held: missing a fact only keeps it longer.
 */
export function* endDeletedRowBodies(tx: WriteTransaction, now: number, pages: readonly string[], space?: string): Task<void> {
  if (!(yield* rowSources(tx))) return;
  const deleted = JSON.stringify(pages);
  const rows = yield* tx.all<RowSource>(
    `SELECT c.page_id, c.database_id FROM (
       SELECT page_id, database_id FROM document_row_sources
       UNION SELECT page_id, database_id FROM document_trash WHERE database_id IS NOT NULL
       UNION SELECT page_id, database_id FROM document_drafts WHERE retired = 0 AND database_id IS NOT NULL
     ) c LEFT JOIN document_trash t ON t.page_id = c.page_id
     WHERE NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || c.page_id)
       AND (c.page_id IN (SELECT value FROM json_each(?)) OR c.database_id IN (SELECT value FROM json_each(?))
         OR (NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || c.database_id)
           AND (t.workspace_id = ? OR EXISTS (SELECT 1 FROM json_each(coalesce(t.ancestors, '[]')) a WHERE a.value IN (SELECT value FROM json_each(?))))))
     ORDER BY c.page_id`,
    [deleted, deleted, space ?? null, deleted],
  );
  for (const { page_id } of rows) {
    if (yield* holdsDocument(tx, page_id)) yield* endRowBody(tx, page_id, now, rows.length > 1);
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
