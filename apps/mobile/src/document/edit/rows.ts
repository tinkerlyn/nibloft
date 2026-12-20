import { readableRows } from "../../downloads/store";
import { purgePageData, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../../storage";
import { readCatalogState } from "../../sync/catalog";
import { endDocumentAccess, endDraftAccess, holdTrashedDocument, releaseTrashHold } from "./access";

/**
 * A database row's Document body: a row page the catalog does not list, readable through its database's source
 * projection (`readableRows`). What ends access to it, and what a restore generation change deletes, as the catalog's
 * purge does for its own pages (`purgePage` in sync/catalog.ts), in the same write: unsent editor rows become recovery
 * text (`endDocumentAccess`), a row created on this iPad keeps only what was typed into it (`endDraftAccess`), and the
 * downloaded body, remote and acknowledged rows, snapshot, head, search entries and page files go. A row in the trash
 * keeps its unsent rows with their IDs (`holdTrashedDocument`) until it is listed again or deleted for good.
 *
 * Once a row's projection frame is deleted, `document_row_sources` (migration 606) says which database it belongs to.
 * Access ends where the replica learns it for certain, where ink retires a row's source (`purgeSourceInk`): the catalog
 * write that removes the database, deletes it for good or deletes its space, a source projection batch without the
 * row, and a refusal of the database's or the row's projection. A projection the replica drops to save space, or
 * clears while it checks grants again, ends nothing: the row's next projection decides. This module reads and writes
 * storage only.
 *
 * A source batch alone never ends a row body with unsent work (an unretired draft or unsent editor rows): a row
 * trashed on the web leaves its database's projection before the catalog's trash shows it. Unless the stored catalog's
 * trash shows it already, the batch holds it as the trash does (`document_trash`, its server state purged, its unsent
 * rows kept with their IDs, nothing sent) and marks the hold `pending = 'batch'`. A catalog fetched after that batch's
 * write decides: its trash shows the row (an ordinary trash hold), its database is gone (access ends), or neither. The
 * trash lists only the pages the account has full access to in its own spaces, and only the first 50 of them: when
 * that catalog's trash would have shown the row (`trashShowsRows`), neither is a restore or a deletion for good
 * (`pending = 'catalog'`), and a source batch fetched after that catalog's write releases the row if it lists it and
 * ends access if it does not. Otherwise the row may still be in the trash (`pending = 'unresolved'`): it stays held
 * until a batch lists it, its database goes or is refused, a later catalog's trash shows it or would have, the account
 * is scrubbed, or the person discards the draft. A batch that lists the row releases it at any time. "Fetched after a
 * write": no write that changed the hold committed while the catalog or the batch was being fetched
 * (`observeRowHolds`, `CatalogRead.rowHolds`); after a relaunch every fetch is. A batch published without that watch
 * (the download queue's) counts as fetched before every hold.
 *
 * A row body's hold records its database (`document_trash.database_id`): a catalog write settles it here and never
 * purges it as a catalog page (`settleTrash`), and it is released in the write in which nothing is left to keep, by
 * the `document_row_hold_*` triggers of migration 606: Discard, the draft retiring otherwise, its last unsent row sent
 * or deleted.
 */

/** The trashed page that took a row to the trash, and the catalog that showed it (`holdTrashedDocument`). */
export type RowTrashHold = { root: string; generation: string; stamp: string };

/** The trashed page that holds row `pageId` of database `databaseId`, if the catalog's trash shows one. */
export type RowTrash = (pageId: string, databaseId: string) => RowTrashHold | undefined;

/** For a database deleted for good, or a deleted space: nothing of it is in the trash. */
export const noRowTrash: RowTrash = () => undefined;

type RowSource = { page_id: string; database_id: string };

/**
 * What a row hold waits for: a catalog fetched after the batch that dropped the row (`batch`), then a batch fetched
 * after that catalog (`catalog`), or, when that catalog's trash could not have shown the row, a listing or its
 * database's end (`unresolved`). Null for a hold the trash's listing set.
 */
type Pending = "batch" | "catalog" | "unresolved" | null;

const holdChange = "row-hold:";

/** The page whose row hold `change` moved to another pending decision, if it did. */
export function rowHoldChanged(change: { table: string; key?: string }): string | undefined {
  return change.table === "document_trash" && change.key?.startsWith(holdChange) ? change.key.slice(holdChange.length) : undefined;
}

/**
 * The pages whose row hold moved on while a catalog or a source projection was being fetched, from now until `stop`:
 * that fetch may be older than the move, so it decides nothing that the move asked a newer fetch to decide.
 */
export function observeRowHolds(replica: Replica): { changed: ReadonlySet<string>; stop: () => void } {
  const changed = new Set<string>();
  const stop = replica.subscribe(({ changes }) => {
    for (const change of changes) {
      const pageId = rowHoldChanged(change);
      if (pageId !== undefined) changed.add(pageId);
    }
  });
  return { changed, stop };
}

function* markRowHold(tx: WriteTransaction, pageId: string, pending: Exclude<Pending, null>): Task<void> {
  yield* tx.run({ table: "document_trash", key: holdChange + pageId }, "UPDATE document_trash SET pending = ? WHERE page_id = ? AND pending IS NOT ?", [
    pending,
    pageId,
    pending,
  ]);
}

function* rowHold(tx: ReadTransaction, pageId: string): Task<Pending> {
  const [hold] = yield* tx.all<{ pending: Pending }>("SELECT pending FROM document_trash WHERE page_id = ?", [pageId]);
  return hold?.pending ?? null;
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

/** Whether the replica keeps unsent work of the page: what `holdTrashedDocument` holds, an unretired draft or unsent rows. */
function* holdsUnsent(tx: ReadTransaction, pageId: string): Task<boolean> {
  const rows = yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0)
       OR EXISTS (SELECT 1 FROM document_drafts WHERE page_id = ? AND retired = 0)`,
    [pageId, pageId],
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

/** The database is in the catalog, or in a space being left whose remaining grants the next catalog confirms. */
function* listedDatabase(tx: ReadTransaction, databaseId: string): Task<boolean> {
  const rows = yield* tx.all("SELECT 1 FROM sync_frames WHERE key = 'page:' || ? UNION ALL SELECT 1 FROM space_departed_pages WHERE key = 'page:' || ?", [
    databaseId,
    databaseId,
  ]);
  return rows.length > 0;
}

/**
 * Whether the stored catalog's trash would show a row of database `databaseId` that is in the trash. The trash lists
 * the pages the account has full access to in the spaces it is a member of, and only the first 50 (`more`). A row of a
 * database the catalog lists can be in the trash only by itself: listed when the account is a member of the
 * database's space with full access to the database. A row with full access of its own and not through its database
 * is listed too; it is taken not to be, which only keeps it held longer.
 */
function* trashShowsRows(tx: ReadTransaction, databaseId: string): Task<boolean> {
  const rows = yield* tx.all(
    `SELECT 1 FROM sync_frames s JOIN sync_frames d ON d.key = 'page:' || ? JOIN sync_frames w ON w.key = 'space:' || (d.frame->>'workspaceId')
     WHERE s.key = 'sidebar' AND s.frame->>'$.trash.more' = 0 AND d.frame->>'role' = 'full'`,
    [databaseId],
  );
  return rows.length > 0;
}

/**
 * The trashed page that holds the row in the stored catalog's trash: the row itself, its database or one of the
 * database's ancestors, as `trashHold` in sync/catalog.ts walks a catalog page's ancestors.
 */
function* storedTrashHold(tx: ReadTransaction, pageId: string, databaseId: string): Task<RowTrashHold | undefined> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog) return;
  const [found] = yield* tx.all<{ root: string }>(
    `WITH RECURSIVE up(id, depth) AS (
       SELECT column1, column2 FROM (VALUES (?, 0), (?, 1))
       UNION ALL SELECT f.frame->>'parentId', up.depth + 1 FROM up JOIN sync_frames f ON f.key = 'page:' || up.id
         WHERE up.depth >= 1 AND up.depth < 1000 AND f.frame->>'parentId' IS NOT NULL
     )
     SELECT up.id AS root FROM up JOIN sync_frames s ON s.key = 'sidebar' JOIN json_each(s.frame, '$.trash.pages') t ON t.value->>'id' = up.id
     ORDER BY up.depth LIMIT 1`,
    [pageId, databaseId],
  );
  return found && { root: found.root, generation: catalog.watermark.incarnation, stamp: JSON.stringify(catalog.watermark) };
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
 * Access to a row's Document body ended, in the caller's write. With `hold`, the row of database `hold.database` went
 * to the trash: its unsent rows stay with their IDs as a catalog page's do, and the rest of its server state goes.
 * Otherwise its editor rows become recovery text, a draft of it keeps only what was typed (`endDraftAccess`), and the
 * row's source is forgotten.
 */
function* endRowBody(tx: WriteTransaction, pageId: string, now: number, deferSearch: boolean, hold?: RowTrashHold & { database: string }): Task<void> {
  const kept = hold ? yield* holdTrashedDocument(tx, pageId, hold) : false;
  if (!kept) {
    yield* endDocumentAccess(tx, pageId);
    yield* endDraftAccess(tx, pageId);
  }
  yield* purgeBody(tx, pageId, false, now, deferSearch, kept === "local" ? kept : !!kept);
  if (!kept && (yield* rowSources(tx))) {
    yield* tx.run({ table: "document_row_sources", key: pageId }, "DELETE FROM document_row_sources WHERE page_id = ?", [pageId]);
  }
}

/** The trash still holds the row, maybe through another trashed page than before (its database, say), or now. */
function* moveTrashHold(tx: WriteTransaction, pageId: string, root: string): Task<void> {
  yield* tx.run(
    { table: "document_trash", key: pageId },
    "UPDATE document_trash SET root = ?, pending = NULL WHERE page_id = ? AND (root <> ? OR pending IS NOT NULL)",
    [root, pageId, root],
  );
}

/**
 * A source batch dropped the row while no trash shows it: held as the trash holds a row, naming itself as the trashed
 * page, until a catalog fetched after this write decides. False when it has no unsent work to keep.
 */
function* holdDroppedRow(tx: WriteTransaction, { page_id: pageId, database_id: database }: RowSource, now: number, deferSearch: boolean): Task<boolean> {
  const catalog = yield* readCatalogState(tx);
  if (!catalog) return false;
  const kept = yield* holdTrashedDocument(tx, pageId, {
    root: pageId,
    generation: catalog.watermark.incarnation,
    stamp: JSON.stringify(catalog.watermark),
    database,
  });
  if (!kept) return false;
  yield* markRowHold(tx, pageId, "batch");
  yield* purgeBody(tx, pageId, false, now, deferSearch, kept === "local" ? kept : true);
  return true;
}

/** A source batch, with the rows whose hold moved on while it was being fetched (`observeRowHolds`), if they were watched. */
type SourceBatch = { fetched: ReadonlySet<string> | undefined };

/**
 * A row absent from what decides its access: kept in the trash while the trash shows it, otherwise ended. From a source
 * batch (`batch`), a row with unsent work is held instead until a catalog decides, and a row a catalog fetched after the
 * batch that dropped it showed outside a trash that would have shown it (`pending = 'catalog'`) ends once a batch
 * fetched after that catalog still does not list it. A row with no Document left has no hold either (the
 * `document_row_hold_*` triggers released it in the write that took its last unsent work): its source is forgotten.
 */
function* endAbsentRow(
  tx: WriteTransaction,
  row: RowSource & { held: number; pending: Pending },
  now: number,
  deferSearch: boolean,
  trash: RowTrash | undefined,
  batch: SourceBatch | undefined,
): Task<void> {
  const { page_id: pageId, database_id: databaseId } = row;
  if (!(yield* holdsDocument(tx, pageId))) {
    yield* tx.run({ table: "document_row_sources", key: pageId }, "DELETE FROM document_row_sources WHERE page_id = ?", [pageId]);
    return;
  }
  const hold = trash ? trash(pageId, databaseId) : yield* storedTrashHold(tx, pageId, databaseId);
  if (hold) {
    if (row.held) yield* moveTrashHold(tx, pageId, hold.root);
    else yield* endRowBody(tx, pageId, now, deferSearch, { ...hold, database: databaseId });
    return;
  }
  if (batch) {
    const fetchedAfter = batch.fetched !== undefined && !batch.fetched.has(pageId);
    if (row.held && !(row.pending === "catalog" && fetchedAfter)) {
      // Held, and this batch is not the one that decides: a row the trash held that no trash shows now waits as if
      // this batch had dropped it, and an `unresolved` row waits for a listing or its database's end.
      if (!row.pending) yield* markRowHold(tx, pageId, "batch");
      return;
    }
    if (!row.held && (yield* holdDroppedRow(tx, row, now, deferSearch))) return;
  }
  yield* endRowBody(tx, pageId, now, deferSearch);
}

/**
 * Access ended for the row bodies of `scope.database`, or for row `scope.row`, in the caller's write. With
 * `scope.selection`, a source projection batch of the database was just published, which lists every row the account
 * may read in it: a row it does not list has left the database (deleted, moved out or trashed) and its access ends,
 * unless the trash shows it, and a row it lists again is released from the trash. A row the catalog lists is the
 * catalog's (`purgePage`). A row created on this iPad that no projection has listed yet keeps its draft until its
 * database goes: its create command may still be on its way. `trash` says which trashed page holds a row; without it,
 * the stored catalog's trash does. A batch never ends a row with unsent work by itself (the module comment); `fetched`
 * are the rows whose hold moved on while the batch was being fetched (`observeRowHolds`), and without it the batch is
 * taken to be older than every hold.
 */
export function* endRowBodies(
  tx: WriteTransaction,
  now: number,
  scope: { database?: string; row?: string; selection?: string },
  trash?: RowTrash,
  fetched?: ReadonlySet<string>,
): Task<void> {
  if (!(yield* rowSources(tx))) return;
  const filter = [scope.database ?? null, scope.database ?? null, scope.row ?? null, scope.row ?? null];
  const drafts =
    scope.selection === undefined
      ? `UNION SELECT page_id, database_id FROM document_drafts WHERE retired = 0 AND database_id IS NOT NULL
           AND (? IS NULL OR database_id = ?) AND (? IS NULL OR page_id = ?)`
      : "";
  const candidates = yield* tx.all<RowSource & { present: number; held: number; pending: Pending }>(
    `SELECT c.page_id, c.database_id,
       EXISTS (SELECT 1 FROM database_frames r WHERE r.selection = ? AND r.kind = 'row' AND r.subject = c.page_id) AS present,
       EXISTS (SELECT 1 FROM document_trash t WHERE t.page_id = c.page_id) AS held,
       (SELECT t.pending FROM document_trash t WHERE t.page_id = c.page_id) AS pending
     FROM (SELECT page_id, database_id FROM document_row_sources WHERE (? IS NULL OR database_id = ?) AND (? IS NULL OR page_id = ?) ${drafts}) c
     WHERE NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || c.page_id)
     ORDER BY c.page_id`,
    [scope.selection ?? null, ...filter, ...(drafts ? filter : [])],
  );
  // A row the batch lists and the trash does not hold has nothing to settle: the batch is all that changes for it.
  const rows = candidates.filter(({ present, held }) => !present || held);
  const batch = scope.selection === undefined ? undefined : { fetched };
  for (const row of rows) {
    if (!row.present) {
      yield* endAbsentRow(tx, row, now, rows.length > 1, trash, batch);
      continue;
    }
    // Back in its database: a row restored from the trash sends its rows once a newer catalog lets it. Back as
    // something other than a Document, it has no Document to send them to, as `settleTrash` decides for a page.
    if (yield* readableRow(tx, row.page_id)) yield* releaseTrashHold(tx, row.page_id);
    else yield* endRowBody(tx, row.page_id, now, rows.length > 1);
  }
}

/**
 * In each catalog write, for the hold of row body `pageId` of database `databaseId` that the catalog does not list
 * (`settleTrash`), with the catalog's frames written. A row body is never purged as a catalog page, whatever its hold
 * waits for: it is released once its database's current source projection lists it as a Document, its access ends if
 * nothing unsent is left to hold, and it stays held while the trash shows the trashed page that holds it, or another
 * one that does (its database, say). Once the trash shows none, access ends if its database is gone. Otherwise the row
 * was restored or deleted for good, or it is in the trash where this catalog's trash cannot show it: the trash lists
 * only pages the account has full access to in its own spaces, the first 50 of them. When this catalog's trash would
 * have shown the row (`trashShowsRows`), its database's next source batch fetched after this write, changes or not,
 * releases the row or ends its access (`endRowBodies`, `pending = 'catalog'`); otherwise only a listing or its
 * database's end does (`pending = 'unresolved'`), and each later catalog decides again. For a row a batch dropped
 * (`pending = 'batch'`), only a catalog fetched after that batch's write decides: `fetched` are the rows whose hold
 * moved on while this catalog was being fetched (`CatalogRead.rowHolds`). A restored row's rows are sent, as before
 * rows had a trash hold.
 */
export function* settleHeldRow(
  tx: WriteTransaction,
  pageId: string,
  databaseId: string,
  root: string,
  trash: ReadonlySet<string>,
  now: number,
  deferSearch: boolean,
  fetched?: ReadonlySet<string>,
): Task<void> {
  if (yield* readableRow(tx, pageId)) return yield* releaseTrashHold(tx, pageId);
  // Nothing unsent is left to hold (the triggers release such a hold in the write that leaves it empty): what is left
  // of the row's own body goes, and nothing of its database.
  if (!(yield* holdsUnsent(tx, pageId))) return yield* endRowBody(tx, pageId, now, deferSearch);
  const pending = yield* rowHold(tx, pageId);
  if (pending === null && trash.has(root)) return;
  const moved = yield* storedTrashHold(tx, pageId, databaseId);
  if (moved) yield* moveTrashHold(tx, pageId, moved.root);
  else if (!(yield* listedDatabase(tx, databaseId))) yield* endRowBody(tx, pageId, now, deferSearch);
  // Restored or deleted for good, or in the trash where it is not shown: a catalog fetched while the batch that dropped
  // the row was being written may predate the trash, so it waits for the next one.
  else if (pending !== "batch" || !fetched?.has(pageId)) yield* markRowHold(tx, pageId, (yield* trashShowsRows(tx, databaseId)) ? "catalog" : "unresolved");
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
