import { partlyGranted } from "../policy/copies";
import { fenceCatalogEdits } from "../policy/pending";
import { confirmsPersonalOrigin, documentEditsHeld, fenceCatalogDocuments, fenceDocumentsForGrantReset, personalDocumentInCatalog } from "../policy/document-access";
import { acceptCatalogInk, invalidateInk, purgeInk, purgeSourceInk } from "../ink/sync/cache";
import { removeSavedSearchAuthority } from "../library/savedSearchCommands";
import { clearLibraryLinks, fenceLibraryScope, removeLibraryPage } from "../library/links";
import { presentationCommandSql } from "../database/presentation/command";
import { propertyCommandSql } from "../database/schema/definition";
import { viewCommandSql } from "../database/view-config/command";
import { clearDatabaseProjections, clearParts, purgeDatabasePage, revokeDatabaseGrants } from "../database/model/purge";
import { atLeast } from "../reuse/sharing";
import { hasDocumentBody } from "../reuse/sidebar";
import { finishSearchPurges, indexCatalogTitle, refreshLinkedDocuments, removeEntries } from "../search/indexing";
import { lifecycleKey } from "../page-actions/commands";
import { pruneTrashRevisions, saveDeltaRevisions } from "../page-actions/revisions";
import { fencePersonal, removePersonalPage } from "./personal/store";
import { forgetPageLinks } from "../pageLinks/store";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  MOBILE_CATALOG_MAX_BASELINE_FRAMES,
  mobileCatalogFingerprintInput,
  type MobileCatalogEntry,
  type MobileCatalogWatermark,
} from "../reuse/contracts";
import { ConnectionError } from "../connection/errors";
import { purgePageData, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../storage";
import {
  endDocumentAccess,
  endDocumentBody,
  endDraftAccess,
  holdTrashedDocument,
  readTrashHolds,
  releaseTrashHold,
  settleDrafts,
  unsentWork,
} from "../document/edit/access";
import {
  endDeletedRowBodies,
  endRowBodies,
  endRowBodyGeneration,
  endUnlistedRowBodies,
  forgetListedPageSources,
  knownRowDatabase,
  listedRowsOf,
  recordRowSource,
  rowDatabase,
  settleDroppedRows,
  settleHeldRow,
  type DroppedRow,
} from "../document/edit/rows";
import { purgePageDownloads } from "../downloads/purge";
import type { CatalogCursor, CatalogState, CompleteChanges, PageFrame, SyncServices } from "./types";

export function frameKey(frame: MobileCatalogEntry): string {
  switch (frame.type) {
    case "page":
    case "space":
      return frame.type + ":" + frame.id;
    case "favorite":
    case "recent":
      return frame.type + ":" + frame.pageId;
    case "sidebar":
      return frame.type;
  }
}

export function* readCatalogState(tx: ReadTransaction): Task<CatalogState | undefined> {
  const [row] = yield* tx.all<{ watermark: string; cursor: string | null; session: string; reset: string | null }>("SELECT * FROM sync_catalog");
  if (row) {
    // Older replicas have a watermark without a local observation time.
    const { readAt, extendedRevisions, ...watermark } = JSON.parse(row.watermark) as MobileCatalogWatermark &
      Pick<CatalogState, "readAt" | "extendedRevisions">;
    return { ...row, watermark, readAt, extendedRevisions, cursor: row.cursor ? JSON.parse(row.cursor) : null };
  }
}

export function* readFrames(tx: ReadTransaction): Task<MobileCatalogEntry[]> {
  const rows = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames ORDER BY key");
  return rows.map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry);
}

export function isGenerationReset(reason: string | null): boolean {
  return reason !== null && ["generation_changed", "incarnation_changed", "mobile_generation_changed", "commands_reset"].includes(reason);
}

export function* markReset(tx: WriteTransaction, reason: string): Task<void> {
  if (isGenerationReset(reason)) yield* purgeInk(tx);
  if (reason === "grants_changed") invalidateInk(tx);
  if (reason === "generation_changed") yield* clearLibraryLinks(tx);
  else if (reason === "access_changed" || reason === "grants_changed") yield* fenceLibraryScope(tx);
  if (reason === "grants_changed") {
    const state = yield* readCatalogState(tx);
    yield* fenceDocumentsForGrantReset(tx, yield* readFrames(tx), state?.watermark.incarnation);
  }
  if (reason === "grants_changed") yield* revokeDatabaseGrants(tx);
  else if (reason === "generation_changed") yield* clearDatabaseProjections(tx);
  // What was read of the section "Links" says what this account could read then.
  if (reason === "grants_changed" || reason === "access_changed") yield* forgetPageLinks(tx);
  yield* tx.run({ table: "sync_catalog", key: "reset" }, "UPDATE sync_catalog SET reset = ?", [reason]);
  if (reason === "generation_changed") yield* fencePersonal(tx);
}

function* saveCatalogState(tx: WriteTransaction, session: string, watermark: MobileCatalogWatermark, cursor: CatalogCursor | null, readAt: number): Task<void> {
  yield* tx.run(
    { table: "sync_catalog" },
    `INSERT INTO sync_catalog VALUES (1, ?, ?, ?, NULL)
     ON CONFLICT(singleton) DO UPDATE SET watermark = excluded.watermark, cursor = excluded.cursor, session = excluded.session, reset = NULL`,
    [JSON.stringify({ ...watermark, readAt }), cursor ? JSON.stringify(cursor) : null, session],
  );
}

// Observe the entire request, including continuations and the wait for the
// SQLite writer. Every committed denial invalidates even an already fenced
// row. The restriction itself survives restart in ink_sources.
type CatalogRead = { superseded: boolean; invalidated: Set<string | undefined> };
export async function withCatalogRead<T>(replica: Replica, work: (read: CatalogRead) => Promise<T>): Promise<T> {
  const read: CatalogRead = { superseded: false, invalidated: new Set() };
  const stop = replica.subscribe(({ changes }) => {
    for (const { table, key } of changes) {
      if (table === "sync_catalog") read.superseded = true;
      if (table === "ink_access") read.invalidated.add(key);
    }
  });
  try {
    return await work(read);
  } finally {
    stop();
    read.superseded = true;
  }
}

function* putFrame(tx: WriteTransaction, entry: MobileCatalogEntry, read?: CatalogRead): Task<void> {
  const key = frameKey(entry);
  yield* tx.run({ table: "sync_frames", key }, "INSERT INTO sync_frames VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET frame = excluded.frame", [
    key,
    JSON.stringify(entry),
  ]);
  if (entry.type === "page") {
    if (entry.kind === "row" && read) {
      const current = !read.invalidated.has(undefined) && !read.invalidated.has(entry.id);
      if (!(yield* acceptCatalogInk(tx, entry.id, current))) throw new ConnectionError("cancelled");
    }
    yield* indexCatalogTitle(tx, entry);
    if (!hasDocumentBody(entry)) yield* removeEntries(tx, { pageId: entry.id, kind: "document" });
  }
}

type FilePurge = { kind: "blob" | "stage" | "cache"; id: string };

function* schedulePurge(tx: WriteTransaction, kind: FilePurge["kind"], id: string): Task<void> {
  yield* tx.run({ table: "sync_file_purges" }, "INSERT OR IGNORE INTO sync_file_purges VALUES (?, ?)", [kind, id]);
}

// A favorite or recent can leave the catalog while its database remains.
// In that case the next source projection decides row access.
function omittedRowSource(frame: PageFrame, kept: ReadonlyMap<string, MobileCatalogEntry>) {
  if (frame.kind !== "row" || !frame.parentId || !["file", "notebook", "whiteboard"].includes(frame.pageType ?? "")) return;
  const parent = kept.get("page:" + frame.parentId);
  if (parent?.type === "page" && parent.kind === "database" && parent.workspaceId === frame.workspaceId) return parent.id;
}

/** A page that left the catalog for the trash: the trashed page that took it along, and the catalog that showed it. */
type TrashHold = { root: string; generation: string; stamp: string; workspace: string };

function trashedPages(frames: Iterable<MobileCatalogEntry>): Set<string> {
  for (const frame of frames) if (frame.type === "sidebar") return new Set(frame.trash?.pages.map(({ id }) => id));
  return new Set();
}

/**
 * The trashed page that took `frame` to the trash: the page itself or its nearest ancestor that the sidebar's trash
 * lists. The trash lists the first 50 trashed pages to readers with full access, so a page it cannot confirm is
 * treated as removed.
 */
function trashHold(frame: PageFrame, previous: ReadonlyMap<string, PageFrame>, trash: ReadonlySet<string>, watermark: MobileCatalogWatermark) {
  let current: PageFrame | undefined = frame;
  for (let depth = 0; current && depth < 1000; depth++) {
    if (trash.has(current.id)) return { root: current.id, generation: watermark.incarnation, stamp: JSON.stringify(watermark), workspace: frame.workspaceId } satisfies TrashHold;
    current = current.parentId ? previous.get(current.parentId) : undefined;
  }
}

/** A page that stops being a Document: access ends for its editor rows, and its Document body goes. */
function* endDocumentPage(tx: WriteTransaction, replica: Replica, pageId: string, now: number): Task<void> {
  if (yield* documentEditsHeld(tx, pageId)) {
    yield* purgeHeldDocumentCaches(tx, [pageId], now);
    return;
  }
  const catalog = yield* readCatalogState(tx);
  const personal = !!catalog &&
    (yield* confirmsPersonalOrigin(tx, replica, pageId, { session: catalog.session, generation: catalog.watermark.incarnation }));
  if (yield* endDocumentBody(tx, pageId, personal)) yield* purgePageDownloads(tx, pageId, true, now);
}

/**
 * Pages whose unsent rows the trash holds: released once a newer catalog lists the page again, and access ends once
 * the trashed page that holds them no longer shows in the trash (deleted for good, or out of view). A page listed
 * again as something other than a Document (a restore can bring back an older page type) has no Document to send its
 * rows to: access ends for it as the hold is released. The type check of the catalog's own pages misses it, because
 * the previous catalog did not list it. A database row's body the catalog does not list, whose hold records its
 * database, is released once its database's projection lets it be read (`settleHeldRow`), and never purged as a
 * catalog page: that purge would clear the database's projections. A row body its hold no longer holds ends once
 * the catalog does not list its database (`endUnlistedRowBodies`).
 *
 * An earlier build held a row the catalog listed itself as a catalog page when the trash showed it, recording no
 * database. Such a hold becomes a row hold here when the replica knows the row's database (`knownRowDatabase`: a frame
 * a projection dropped, or its draft), and keeps the catalog page's rule when it does not. A page the catalog lists as
 * no row has no recorded database (`forgetListedPageSources`), so its hold keeps the catalog page's rule.
 */
function* settleTrash(tx: WriteTransaction, replica: Replica, trash: ReadonlySet<string>, now: number, previous: readonly MobileCatalogEntry[]): Task<void> {
  yield* forgetListedPageSources(tx);
  const holds = yield* readTrashHolds(tx);
  for (const { page_id, root, database_id } of holds) {
    if (yield* documentEditsHeld(tx, page_id)) continue;
    const [listed] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + page_id]);
    if (listed) {
      yield* releaseTrashHold(tx, page_id);
      if (!hasDocumentBody(JSON.parse(listed.frame) as PageFrame)) yield* endDocumentPage(tx, replica, page_id, now);
      continue;
    }
    const database = database_id ?? (yield* knownRowDatabase(tx, page_id));
    if (database !== undefined) {
      if (database_id === null) {
        yield* tx.run({ table: "document_trash", key: page_id }, "UPDATE document_trash SET database_id = ? WHERE page_id = ?", [database, page_id]);
      }
      yield* settleHeldRow(tx, page_id);
    } else if (!trash.has(root)) {
      yield* purgePage(tx, page_id, true, now, holds.length > 1, undefined, undefined, personalDocumentInCatalog(previous, root));
    }
  }
  yield* endUnlistedRowBodies(tx, now, previous);
}

function* purgePage(
  tx: WriteTransaction,
  pageId: string,
  removed: boolean,
  now: number,
  deferSearch: boolean,
  rowSource?: string,
  trash?: TrashHold,
  knownPersonal = false,
): Task<void> {
  // A page in the trash keeps its unsent rows, with their IDs, until it is restored or deleted for good.
  const locked = yield* documentEditsHeld(tx, pageId);
  const held = removed && trash && !locked ? yield* holdTrashedDocument(tx, pageId, trash) : false;
  if (removed && !held && !locked) {
    // Access ends: editor rows and draft rows become recovery text, the text typed into them, and their bytes are
    // kept nowhere: a row can carry copies of other people's text.
    yield* endDocumentAccess(tx, pageId, knownPersonal);
    yield* endDraftAccess(tx, pageId, "access", knownPersonal);
  }
  if (removed) yield* forgetCatalogPage(tx, pageId, rowSource);
  const keepUnsent = !removed || locked || (held === "local" ? held : !!held);
  yield* purgeCachedPage(tx, pageId, !removed, now, deferSearch, keepUnsent, rowSource);
}

function* purgeCachedPage(tx: WriteTransaction, pageId: string, keepSelection: boolean, now: number, deferSearch: boolean,
  keepUnsent: boolean | "local", rowSource?: string): Task<void> {
  for (const hash of yield* purgePageData(tx, pageId, keepSelection, now, deferSearch, rowSource, keepUnsent)) yield* schedulePurge(tx, "blob", hash);
  const stages = yield* tx.all<{ stage_id: string }>("SELECT stage_id FROM sync_page_staging WHERE page_id = ?", [pageId]);
  for (const { stage_id } of stages) yield* schedulePurge(tx, "stage", stage_id);
  yield* tx.run({ table: "sync_page_staging", key: pageId }, "DELETE FROM sync_page_staging WHERE page_id = ?", [pageId]);
  yield* schedulePurge(tx, "cache", "");
}

/** Cached bodies and their files can go while the original local journal stays intact. */
export function* purgeHeldDocumentCaches(tx: WriteTransaction, pages: readonly string[], now: number): Task<void> {
  for (const id of pages) yield* purgeCachedPage(tx, id, false, now, pages.length > 1, true);
}

/**
 * What the catalog kept of a page it no longer lists: its library entry, saved-search authority, sidebar revisions,
 * personal page, outbox receipts and proofs, and the database projections that show it (`purgeDatabasePage`), but the
 * source selections of `keepSource`.
 */
function* forgetCatalogPage(tx: WriteTransaction, pageId: string, rowSource?: string, keepSource?: string): Task<void> {
  yield* removeLibraryPage(tx, pageId);
  yield* removeSavedSearchAuthority(tx, "databaseId", pageId);
  yield* purgeDatabasePage(tx, pageId, undefined, rowSource, keepSource);
  yield* tx.run({ table: "sidebar_revisions", key: pageId }, "DELETE FROM sidebar_revisions WHERE page_id IN (?, ?)", [pageId, lifecycleKey(pageId)]);
  yield* removePersonalPage(tx, pageId);
  yield* tx.run(
    { table: "sync_outbox", key: pageId },
    `UPDATE sync_outbox SET receipt = NULL, receipt_visible = 0, base_values = '{}', review_values = '{}' WHERE
       json_extract(receipt, '$.target.id') = ? OR json_extract(receipt, '$.current.id') = ? OR
       json_extract(command, '$.payload.id') = ? OR json_extract(command, '$.payload.databaseId') = ?`,
    [pageId, pageId, pageId, pageId],
  );
  yield* tx.run({ table: "sync_command_proofs", key: pageId }, "DELETE FROM sync_command_proofs WHERE target_id = ? OR scope_id = ?", [pageId, pageId]);
  yield* tx.run(
    { table: "sync_outbox", key: pageId },
    `DELETE FROM sync_outbox WHERE state = 'applied' AND (
      json_extract(command, '$.payload.id') = ? OR json_extract(command, '$.payload.databaseId') = ?
    )`,
    [pageId, pageId],
  );
}

/**
 * A page the catalog stopped listing in this write that is a database row with unsent work (`unsentWork`): a row it
 * listed itself, as a favourite, one of the recents, shared directly, the home page or the capture target. Its access
 * is its database's to decide from now on (`dropRowPage`, then `settleDroppedRows`), as for any row with unsent work:
 * being dropped from those lists ends nothing. Its database is its parent in the catalog that listed it, or, with no
 * parent there (shared directly, its database not listed), as the replica recorded it (`rowDatabase`). A row without
 * unsent work, and a page that is no row or no Document, keeps the catalog's rule (`purgePage`), and so does a row this
 * write locked because the account lost access (`fenceCatalogDocuments`): nothing of it may stay readable.
 */
function* droppedRow(tx: ReadTransaction, frame: PageFrame, previous: ReadonlyMap<string, PageFrame>): Task<DroppedRow | undefined> {
  if (frame.kind !== "row" || !hasDocumentBody(frame) || (yield* documentEditsHeld(tx, frame.id)) || !(yield* unsentWork(tx, frame.id))) return;
  const parent = frame.parentId ? previous.get(frame.parentId) : undefined;
  return { page: frame.id, database: parent?.kind === "database" ? parent.id : yield* rowDatabase(tx, frame.id) };
}

/**
 * The catalog's part of dropping row page `row.page` (`droppedRow`), in its purge: what it kept of the page goes
 * (`forgetCatalogPage`), and so do the page's ink, as for any page it drops, and its title entry in the search index,
 * which takes its row out of the page index (`search_pages`). What decides the row's access stays: its database's
 * source projection, its body and its rows. The row's database is recorded (`document_row_sources`), so that its
 * database's batches and catalog writes find it, and the write decides once its state is saved (`settleDroppedRows`):
 * readable through its database's projection, nothing more happens; otherwise it is held, and the hold purges its body.
 */
function* dropRowPage(tx: WriteTransaction, row: DroppedRow): Task<void> {
  yield* forgetCatalogPage(tx, row.page, undefined, row.database);
  yield* purgeInk(tx, row.page);
  yield* removeEntries(tx, { pageId: row.page, kind: "catalog" });
  yield* recordRowSource(tx, row.page, row.database);
}

export function* purgeConfirmedPermanentDelete(tx: WriteTransaction, id: string, now: number): Task<void> {
  const pages = yield* tx.all<{ id: string }>(
    `WITH RECURSIVE descendants(id) AS (
      SELECT ? UNION SELECT json_extract(frame, '$.id') FROM sync_frames JOIN descendants ON json_extract(frame, '$.parentId') = descendants.id
    ) SELECT id FROM descendants`,
    [id],
  );
  // Before the purge clears the deleted databases' projections: the rows they list that the catalog lists alone.
  const ids = pages.map((page) => page.id);
  const listed = yield* listedRowsOf(tx, ids);
  for (const page of pages) {
    yield* tx.run(
      { table: "page_cover_drafts", key: page.id },
      `DELETE FROM page_cover_drafts WHERE command_id IN (
        SELECT id FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.setCover' AND json_extract(command, '$.payload.id') = ?
      )`, [page.id],
    );
    yield* purgePage(tx, page.id, true, now, pages.length > 1);
    yield* purgeSourceInk(tx, page.id);
  }
  yield* endDeletedRowBodies(tx, now, ids, listed);
}

export async function finishFilePurges(replica: Replica) {
  await finishSearchPurges(replica);
  const jobs = await replica.read<FilePurge>("SELECT kind, id FROM sync_file_purges ORDER BY kind, id");
  for (const { kind, id } of jobs) {
    if (kind === "blob") await replica.collectBlob(id);
    else if (kind === "stage") await replica.discardDownloadedStaging(id);
    else await replica.removeCaches();
    await replica.write(function* (tx) {
      yield* tx.run({ table: "sync_file_purges" }, "DELETE FROM sync_file_purges WHERE kind = ? AND id = ?", [kind, id]);
    });
  }
}

function* pruneSpaceMembership(tx: WriteTransaction, session: string, generation: string): Task<void> {
  yield* tx.run(
    { table: "space_admin_membership" },
    `DELETE FROM space_admin_membership
    WHERE session <> ? OR generation <> ? OR NOT EXISTS (
      SELECT 1 FROM sync_frames WHERE key = 'space:' || space AND json_extract(frame, '$.role') = space_admin_membership.role
    )`,
    [session, generation],
  );
}

/** A leave hides pages until the server confirms any remaining group or page grants. */
export async function removeConfirmedSpace(replica: Replica, id: string, generation: string, now: number, kind: "delete" | "leave" = "delete") {
  await replica.write(function* (tx) {
    const state = yield* readCatalogState(tx);
    if (!state || state.watermark.incarnation !== generation) return;
    const departed = yield* tx.all<{ frame: string }>("SELECT frame FROM space_departed_pages");
    const frames = [...(yield* readFrames(tx)), ...(kind === "delete" ? departed.map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry) : [])];
    const pages = new Set(frames.flatMap((frame) => (frame.type === "page" && frame.workspaceId === id ? [frame.id] : [])));
    const retained = frames.filter((frame) => !(frame.type === "space" && frame.id === id) && !(frame.type === "page" && pages.has(frame.id)));
    yield* fenceCatalogEdits(tx, frames, retained);
    if (kind === "leave") {
      const fenced = yield* fenceCatalogDocuments(tx, frames, retained, generation);
      yield* purgeHeldDocumentCaches(tx, fenced, now);
    }
    for (const frame of frames) {
      if (
        (frame.type === "space" && frame.id === id) ||
        (frame.type === "page" && pages.has(frame.id)) ||
        ((frame.type === "favorite" || frame.type === "recent") && pages.has(frame.pageId))
      ) {
        const key = frameKey(frame);
        yield* tx.run({ table: "sync_frames", key }, "DELETE FROM sync_frames WHERE key = ?", [key]);
        if (frame.type === "page") {
          if (kind === "leave") {
            invalidateInk(tx, frame.id);
            yield* tx.run({ table: "space_departed_pages", key }, "INSERT OR REPLACE INTO space_departed_pages VALUES (?, ?)", [key, JSON.stringify(frame)]);
          } else {
            yield* tx.run({ table: "space_departed_pages", key }, "DELETE FROM space_departed_pages WHERE key = ?", [key]);
            yield* purgePage(tx, frame.id, true, now, pages.size > 1);
            if (frame.kind === "database") yield* purgeSourceInk(tx, frame.id);
          }
        }
      }
    }
    if (kind === "delete") yield* endDeletedRowBodies(tx, now, [...pages]);
    yield* removeSavedSearchAuthority(tx, "workspaceId", id);
    yield* pruneSpaceMembership(tx, state.session, generation);
    yield* refreshLinkedDocuments(tx, [...pages]);
    yield* markReset(tx, state.reset ?? "access_changed");
  });
  await finishFilePurges(replica);
}

/**
 * In each catalog write, for databases of which somebody has, or edits, some projects or items only. A project that the catalog doesn't
 * list any more, or with a lower role, changes that of its items, and only a new copy tells which those are. So does a database that
 * they had as a whole until now. An item that the catalog lists itself ends alone.
 */
function* endLostParts(tx: WriteTransaction, previous: readonly MobileCatalogEntry[], current: ReadonlyMap<string, MobileCatalogEntry>): Task<void> {
  const pages = (frames: Iterable<MobileCatalogEntry>) => [...frames].filter((frame) => frame.type === "page");
  const now = (id: string) => pages([current.get("page:" + id)].filter((frame) => !!frame))[0];
  const before = new Map(pages(previous).map((frame) => [frame.id, frame]));
  const parts = new Set([...before.values(), ...pages(current.values())].flatMap((frame) => (frame.partial ? [frame.id] : [])));
  // A part that is the whole from now on hides nothing.
  const smaller = [...parts].some((id) => before.has(id) && (!now(id) || (!before.get(id)!.partial && now(id)!.partial)));
  const lowered = [...before.values()].filter((frame) => {
    if (frame.kind !== "row" || parts.has(frame.parentId ?? "")) return false;
    const next = now(frame.id);
    if (next) return !atLeast(next.role, frame.role);
    // One of a database that they can open anyway can also have left the favorites or the recents.
    const parent = now(frame.parentId ?? "");
    return !parent || parent.partial || !atLeast(parent.role, frame.role);
  });
  if (!smaller && !lowered.length) return;
  const items = new Set([...parts, ...(lowered.length ? yield* partlyGranted(tx) : [])]);
  if (!items.size) return;
  // An item that is still listed has its role there, and needs no new copy.
  if (smaller || lowered.some(({ id, parentId }) => !now(id) || !items.has(parentId ?? ""))) yield* clearParts(tx, [...items]);
}

export async function replaceCatalog(
  replica: Replica,
  session: string,
  watermark: MobileCatalogWatermark,
  frames: MobileCatalogEntry[],
  now: number,
  reauthenticated = false,
  read?: CatalogRead,
) {
  const kept = new Map(frames.map((frame) => [frameKey(frame), frame]));
  if (frames.length !== watermark.frameCount || kept.size !== frames.length || !kept.has("sidebar")) throw new ConnectionError("malformed");
  await replica.write(function* (tx) {
    if (read?.superseded) throw new ConnectionError("cancelled");
    const previous = yield* readCatalogState(tx);
    const changedGeneration = previous && previous.watermark.incarnation !== watermark.incarnation;
    if (changedGeneration || replica.restoredFromBackup) yield* purgeInk(tx);
    else if (previous && previous.session !== session) invalidateInk(tx);
    if (changedGeneration || (previous && previous.session !== session) || replica.restoredFromBackup) {
      yield* clearDatabaseProjections(tx);
      yield* clearLibraryLinks(tx);
      yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox WHERE state = 'applied' AND (session <> ? OR generation <> ?)", [
        session,
        watermark.incarnation,
      ]);
      yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET receipt_visible = 0 WHERE receipt_visible = 1 AND (session <> ? OR generation <> ?)", [
        session,
        watermark.incarnation,
      ]);
      yield* fencePersonal(tx);
    }
    if (replica.restoredFromBackup) {
      // The backup may predate a receipt observed by the previous installation, even on the same session.
      yield* tx.run({ table: "sync_outbox" }, `UPDATE sync_outbox SET state = 'not_sent', receipt_visible = 0,
        reason = CASE WHEN wire_command IS NOT NULL AND receipt IS NULL THEN 'delivery_unconfirmed_after_reset' ELSE 'edit_base_requires_review' END
        WHERE state IN ('queued', 'sent') AND json_extract(command, '$.type') IN
          ('page.deletePermanently', 'page.setIcon', 'page.setCover', 'row.duplicate', 'gallery.create')`);
    }
    const departed = yield* tx.all<{ frame: string }>("SELECT frame FROM space_departed_pages");
    const hidden = new Set(departed.map(({ frame }) => (JSON.parse(frame) as { id: string }).id));
    const previousFrames = yield* readFrames(tx);
    const before = [...previousFrames, ...departed.map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry)].filter((frame) => frame.type === "page");
    const after = frames.filter((frame) => frame.type === "page");
    yield* fenceCatalogEdits(tx, [...previousFrames, ...before], frames);
    const fencedDocuments = yield* fenceCatalogDocuments(tx, [...previousFrames, ...before], frames, previous?.watermark.incarnation);
    const previousPages = new Map(before.map((frame) => [frame.id, frame]));
    for (const frame of after) {
      const previousPage = previousPages.get(frame.id);
      if (previousPage && previousPage.pageType !== frame.pageType) yield* purgeInk(tx, frame.id);
      if (previousPage && hasDocumentBody(previousPage) && !hasDocumentBody(frame)) yield* endDocumentPage(tx, replica, frame.id, now);
    }
    const lost = before.filter((frame) => !kept.has(frameKey(frame)));
    const purge = changedGeneration || replica.restoredFromBackup ? before : lost;
    const purged = new Set(purge.map(({ id }) => id));
    yield* purgeHeldDocumentCaches(tx, fencedDocuments.filter((id) => !purged.has(id)), now);
    const trash = trashedPages(frames);
    const dropped: DroppedRow[] = [];
    for (const frame of purge) {
      const source = changedGeneration || replica.restoredFromBackup ? undefined : omittedRowSource(frame, kept);
      const removed = !kept.has(frameKey(frame));
      const row = removed ? yield* droppedRow(tx, frame, previousPages) : undefined;
      if (row) {
        yield* dropRowPage(tx, row);
        dropped.push(row);
        continue;
      }
      yield* purgePage(tx, frame.id, removed, now, purge.length > 1, source, removed ? trashHold(frame, previousPages, trash, watermark) : undefined);
    }
    if (changedGeneration || replica.restoredFromBackup) {
      // A row page dropped with unsent work is a row body from now on: its old generation goes as any row body's.
      const rows = new Set(dropped.map(({ page }) => page));
      yield* endRowBodyGeneration(tx, now, new Set(before.flatMap(({ id }) => (rows.has(id) ? [] : [id]))));
    }
    yield* tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames");
    yield* tx.run({ table: "space_departed_pages" }, "DELETE FROM space_departed_pages");
    for (const frame of frames) yield* putFrame(tx, frame, read);
    // A row can receive its own grant in the same snapshot that drops its database.
    for (const frame of lost) {
      if (frame.kind !== "database") continue;
      yield* purgeSourceInk(tx, frame.id);
      yield* endRowBodies(tx, now, { database: frame.id }, watermark, previousFrames);
    }
    yield* endLostParts(tx, previousFrames, kept);
    const lostSpaces = previousFrames.flatMap((frame) => (frame.type === "space" && !kept.has(frameKey(frame)) ? [frame.id] : []));
    for (const id of lostSpaces) yield* removeSavedSearchAuthority(tx, "workspaceId", id);
    if (lost.length || lostSpaces.length) yield* fenceLibraryScope(tx);
    yield* pruneSpaceMembership(tx, session, watermark.incarnation);
    yield* pruneTrashRevisions(tx);
    // Indexed passages hold the titles of the pages they link to: access changes and renames rebuild them.
    yield* refreshLinkedDocuments(tx, [...lost.map(({ id }) => id), ...after.filter(({ id, title }) => hidden.has(id) || previousPages.get(id)?.title !== title).map(({ id }) => id)]);
    yield* settleTrash(tx, replica, trash, now, previousFrames);
    yield* settleDrafts(tx, session, watermark.incarnation);
    yield* saveCatalogState(tx, session, watermark, null, now);
    yield* settleDroppedRows(tx, now, dropped, watermark, [...previousFrames, ...before]);
    yield* clearVisibleReceipts(tx);
    if (reauthenticated) {
      // The connection lets a deleted account sign in again only once its cleanup has settled (`settledAtLockedChoice`).
      yield* tx.run(
        { table: "sync_recovery" },
        `DELETE FROM sync_recovery WHERE reason IN
          ('session_expired', 'needs_sign_in', 'session_revoked', 'sign_out', 'account_deleted', 'account_deleted_recovered')`,
      );
    }
  });
}

function* clearVisibleReceipts(tx: WriteTransaction): Task<void> {
  // Database and personal receipts are covered by their own projections.
  const other = `(json_extract(command, '$.type') IN ('row.create', 'row.setCells', 'rows.setCells') OR (json_extract(command, '$.type') = 'page.deletePermanently' AND EXISTS (
      SELECT 1 FROM sync_frames, json_each(frame, '$.trash.pages') AS entry
      WHERE sync_frames.key = 'sidebar' AND json_extract(entry.value, '$.id') = json_extract(command, '$.payload.id')
    )) OR ${viewCommandSql} OR ${propertyCommandSql} OR ${presentationCommandSql}
    OR json_extract(command, '$.type') GLOB 'savedSearch.*'
    OR json_extract(effect, '$.personal.pageId') IS NOT NULL)`;
  // Keep the single gallery acknowledgment until explicitly dismissed. It has no optimistic page.
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE state = 'applied' AND json_extract(command, '$.type') <> 'gallery.create' AND NOT ${other}`);
  yield* tx.run({ table: "sync_outbox" }, `UPDATE sync_outbox SET receipt_visible = 0 WHERE receipt_visible = 1 AND NOT ${other}`);
}

/** Associate staging with the authorization boundary before adding bytes to it. */
export function* linkPageStaging(tx: WriteTransaction, pageId: string, stageId: string): Task<void> {
  if (!/^[a-f0-9]{32}$/.test(stageId)) throw new TypeError("Expected a replica stage ID.");
  yield* tx.run({ table: "sync_page_staging", key: pageId }, "INSERT OR IGNORE INTO sync_page_staging VALUES (?, ?)", [pageId, stageId]);
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function base64url(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let result = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      result += alphabet[(value >>> bits) & 63];
    }
  }
  if (bits) result += alphabet[(value << (6 - bits)) & 63];
  return result;
}

export function decodeBase64url(encoded: string, size: number): Uint8Array {
  if (encoded.length !== Math.ceil((size * 4) / 3)) throw new ConnectionError("malformed");
  const bytes = new Uint8Array(size);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of encoded) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new ConnectionError("malformed");
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      if (index >= bytes.length) throw new ConnectionError("malformed");
      bits -= 8;
      bytes[index++] = (value >>> bits) & 255;
    }
  }
  if (index !== size || base64url(bytes) !== encoded) throw new ConnectionError("malformed");
  return bytes;
}

export function removedPositions(mask: string, count: number): number[] {
  const bytes = decodeBase64url(mask, Math.ceil(count / 8));
  if (count % 8 && bytes[bytes.length - 1]! >>> (count % 8)) throw new ConnectionError("malformed");
  const removed: number[] = [];
  for (let i = 0; i < count; i++) if (bytes[i >> 3]! & (1 << (i % 8))) removed.push(i);
  return removed;
}

export async function applyChanges(
  replica: Replica,
  session: string,
  frames: MobileCatalogEntry[],
  batch: CompleteChanges,
  now: number,
  read?: CatalogRead,
): Promise<boolean> {
  const upserts = new Map<string, MobileCatalogEntry>();
  const removed = new Map<string, MobileCatalogEntry>();
  for (const change of batch.changes) {
    if (change.type === "remove") {
      if (upserts.size || removed.size) throw new ConnectionError("malformed");
      for (const i of removedPositions(change.mask, frames.length)) removed.set(frameKey(frames[i]!), frames[i]!);
      if (!removed.size) throw new ConnectionError("malformed");
    } else {
      const key = frameKey(change.entry);
      if (upserts.has(key)) throw new ConnectionError("malformed");
      upserts.set(key, change.entry);
    }
  }
  const kept = new Map(frames.map((frame) => [frameKey(frame), frame]));
  for (const key of removed.keys()) kept.delete(key);
  for (const [key, frame] of upserts) kept.set(key, frame);
  if (kept.size !== batch.watermark.frameCount || !kept.has("sidebar")) throw new ConnectionError("malformed");

  // A page replacement in the same batch is an update. A missing page or an
  // explicit role change can signal grant loss and calls for revalidation.
  let verifyGrants = false;
  const toPurge = [...removed].filter(([key, frame]) => frame.type === "page" && !upserts.has(key)).length;
  await replica.write(function* (tx) {
    if (read?.superseded) throw new ConnectionError("cancelled");
    const previous = yield* readCatalogState(tx);
    if (previous && previous.watermark.incarnation !== batch.watermark.incarnation) yield* purgeInk(tx);
    if (previous && previous.session !== session) {
      invalidateInk(tx);
      yield* clearLibraryLinks(tx);
      yield* fencePersonal(tx);
    }
    if (removed.size || [...upserts.values()].some((frame) => frame.type === "page" || frame.type === "space")) {
      yield* fenceCatalogEdits(tx, frames, [...kept.values()]);
      const fenced = yield* fenceCatalogDocuments(tx, frames, [...kept.values()], previous?.watermark.incarnation);
      yield* purgeHeldDocumentCaches(tx, fenced.filter((id) => !removed.has("page:" + id) || upserts.has("page:" + id)), now);
    }
    const accessChanged: string[] = [];
    const dropped: DroppedRow[] = [];
    const trash = trashedPages(kept.values());
    const previousPages = new Map(frames.flatMap((frame) => (frame.type === "page" ? [[frame.id, frame] as const] : [])));
    for (const [key, frame] of removed) {
      const replacement = upserts.get(key);
      if (replacement) {
        if ((frame.type === "page" || frame.type === "space") && replacement.type === frame.type && frame.role !== replacement.role) verifyGrants = true;
        continue;
      }
      if (frame.type === "page") {
        const row = yield* droppedRow(tx, frame, previousPages);
        if (row) {
          yield* dropRowPage(tx, row);
          dropped.push(row);
        } else {
          yield* purgePage(tx, frame.id, true, now, toPurge > 1, omittedRowSource(frame, kept), trashHold(frame, previousPages, trash, batch.watermark));
        }
        accessChanged.push(frame.id);
      }
      yield* tx.run({ table: "sync_frames", key }, "DELETE FROM sync_frames WHERE key = ?", [key]);
      if (frame.type === "space") yield* removeSavedSearchAuthority(tx, "workspaceId", frame.id);
      if (frame.type === "page" || frame.type === "space") verifyGrants = true;
    }
    for (const [key, frame] of upserts) {
      if (frame.type === "page") {
        const old = removed.get(key);
        if (old?.type === "page" && old.pageType !== frame.pageType) yield* purgeInk(tx, frame.id);
        if (old?.type === "page" && hasDocumentBody(old) && !hasDocumentBody(frame)) yield* endDocumentPage(tx, replica, frame.id, now);
        // Indexed passages hold the titles of the pages they link to.
        if (old?.type !== "page" || old.title !== frame.title) accessChanged.push(frame.id);
      }
      yield* putFrame(tx, frame, read);
    }
    for (const [key, frame] of removed) {
      if (frame.type !== "page" || frame.kind !== "database" || upserts.has(key)) continue;
      yield* purgeSourceInk(tx, frame.id);
      yield* endRowBodies(tx, now, { database: frame.id }, batch.watermark, frames);
    }
    yield* endLostParts(tx, frames, kept);
    yield* pruneSpaceMembership(tx, session, batch.watermark.incarnation);
    yield* refreshLinkedDocuments(tx, accessChanged);
    yield* settleTrash(tx, replica, trash, now, frames);
    yield* settleDrafts(tx, session, batch.watermark.incarnation);
    yield* saveCatalogState(tx, session, batch.watermark, batch.cursor, now);
    yield* settleDroppedRows(tx, now, dropped, batch.watermark, frames);
    yield* saveDeltaRevisions(tx, batch, session);
    if (upserts.has("sidebar")) yield* pruneTrashRevisions(tx);
    yield* clearVisibleReceipts(tx);
    if (verifyGrants) yield* markReset(tx, "access_changed");
  });
  return verifyGrants;
}

export async function fingerprints(frames: MobileCatalogEntry[], digest: SyncServices["digest"]): Promise<string | undefined> {
  if (frames.length > MOBILE_CATALOG_MAX_BASELINE_FRAMES) return undefined;
  const bytes = new Uint8Array(frames.length * 32);
  // Limit concurrent native calls while preserving the exact baseline order.
  for (let i = 0; i < frames.length; i += 64) {
    const digests = await Promise.all(frames.slice(i, i + 64).map((frame) => digest(mobileCatalogFingerprintInput(frame))));
    digests.forEach((value, j) => {
      if (value.byteLength !== 32) throw new Error("Expected a SHA-256 digest.");
      bytes.set(value, (i + j) * 32);
    });
  }
  return base64url(bytes);
}

export const fingerprintVersion = MOBILE_CATALOG_FINGERPRINT_VERSION;
