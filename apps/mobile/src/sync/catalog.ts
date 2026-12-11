import { removeSavedSearchAuthority } from "../library/savedSearchCommands";
import { clearLibraryLinks, fenceLibraryScope, removeLibraryPage } from "../library/links";
import { propertyCommandSql } from "../database/schema/definition";
import { viewCommandSql } from "../database/view-config/command";
import { clearDatabaseProjections, purgeDatabasePage, revokeDatabaseGrants } from "../database/model/purge";
import { hasDocumentBody } from "../reuse/sidebar";
import { finishSearchPurges, indexCatalogTitle, refreshLinkedDocuments, removeEntries } from "../search/indexing";
import { lifecycleKey } from "../page-actions/commands";
import { pruneTrashRevisions, saveDeltaRevisions } from "../page-actions/revisions";
import { fencePersonal, removePersonalPage } from "./personal/store";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  MOBILE_CATALOG_MAX_BASELINE_FRAMES,
  mobileCatalogFingerprintInput,
  type MobileCatalogEntry,
  type MobileCatalogWatermark,
} from "../reuse/contracts";
import { ConnectionError } from "../connection/errors";
import { purgePageData, type ReadTransaction, type Replica, type Task, type WriteTransaction } from "../storage";
import type { CatalogCursor, CatalogState, CompleteChanges, SyncServices } from "./types";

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

export function* markReset(tx: WriteTransaction, reason: string): Task<void> {
  if (reason === "generation_changed") yield* clearLibraryLinks(tx);
  else if (reason === "access_changed" || reason === "grants_changed") yield* fenceLibraryScope(tx);
  if (reason === "grants_changed") yield* revokeDatabaseGrants(tx);
  else if (reason === "generation_changed") yield* clearDatabaseProjections(tx);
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

function* putFrame(tx: WriteTransaction, entry: MobileCatalogEntry): Task<void> {
  const key = frameKey(entry);
  yield* tx.run({ table: "sync_frames", key }, "INSERT INTO sync_frames VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET frame = excluded.frame", [
    key,
    JSON.stringify(entry),
  ]);
  if (entry.type === "page") {
    yield* indexCatalogTitle(tx, entry);
    if (!hasDocumentBody(entry)) yield* removeEntries(tx, { pageId: entry.id, kind: "document" });
  }
}

type FilePurge = { kind: "blob" | "stage" | "cache"; id: string };

function* schedulePurge(tx: WriteTransaction, kind: FilePurge["kind"], id: string): Task<void> {
  yield* tx.run({ table: "sync_file_purges" }, "INSERT OR IGNORE INTO sync_file_purges VALUES (?, ?)", [kind, id]);
}

function* purgePage(tx: WriteTransaction, pageId: string, removed: boolean, now: number, deferSearch: boolean): Task<void> {
  if (removed)
    yield* tx.run(
      { table: "sync_detached_updates", key: pageId },
      `INSERT OR IGNORE INTO sync_detached_updates(page_id, operation_id, bytes)
     SELECT page_id, operation_id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0`,
      [pageId],
    );
  if (removed) {
    yield* removeLibraryPage(tx, pageId);
    yield* removeSavedSearchAuthority(tx, "databaseId", pageId);
    yield* purgeDatabasePage(tx, pageId);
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
  for (const hash of yield* purgePageData(tx, pageId, !removed, now, deferSearch)) yield* schedulePurge(tx, "blob", hash);
  const stages = yield* tx.all<{ stage_id: string }>("SELECT stage_id FROM sync_page_staging WHERE page_id = ?", [pageId]);
  for (const { stage_id } of stages) yield* schedulePurge(tx, "stage", stage_id);
  yield* tx.run({ table: "sync_page_staging", key: pageId }, "DELETE FROM sync_page_staging WHERE page_id = ?", [pageId]);
  yield* schedulePurge(tx, "cache", "");
}

export function* purgeConfirmedPermanentDelete(tx: WriteTransaction, id: string, now: number): Task<void> {
  const pages = yield* tx.all<{ id: string }>(
    `WITH RECURSIVE descendants(id) AS (
      SELECT ? UNION SELECT json_extract(frame, '$.id') FROM sync_frames JOIN descendants ON json_extract(frame, '$.parentId') = descendants.id
    ) SELECT id FROM descendants`,
    [id],
  );
  for (const page of pages) {
    yield* tx.run(
      { table: "page_cover_drafts", key: page.id },
      `DELETE FROM page_cover_drafts WHERE command_id IN (
        SELECT id FROM sync_outbox WHERE json_extract(command, '$.type') = 'page.setCover' AND json_extract(command, '$.payload.id') = ?
      )`, [page.id],
    );
    yield* purgePage(tx, page.id, true, now, pages.length > 1);
  }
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
            yield* tx.run({ table: "space_departed_pages", key }, "INSERT OR REPLACE INTO space_departed_pages VALUES (?, ?)", [key, JSON.stringify(frame)]);
          } else {
            yield* tx.run({ table: "space_departed_pages", key }, "DELETE FROM space_departed_pages WHERE key = ?", [key]);
            yield* purgePage(tx, frame.id, true, now, pages.size > 1);
          }
        }
      }
    }
    yield* removeSavedSearchAuthority(tx, "workspaceId", id);
    yield* pruneSpaceMembership(tx, state.session, generation);
    yield* refreshLinkedDocuments(tx, [...pages]);
    yield* markReset(tx, state.reset ?? "access_changed");
  });
  await finishFilePurges(replica);
}

export async function replaceCatalog(
  replica: Replica,
  session: string,
  watermark: MobileCatalogWatermark,
  frames: MobileCatalogEntry[],
  now: number,
  reauthenticated = false,
) {
  const kept = new Set(frames.map(frameKey));
  if (frames.length !== watermark.frameCount || kept.size !== frames.length || !kept.has("sidebar")) throw new ConnectionError("malformed");
  await replica.write(function* (tx) {
    const previous = yield* readCatalogState(tx);
    const changedGeneration = previous && previous.watermark.incarnation !== watermark.incarnation;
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
          ('page.deletePermanently', 'page.setIcon', 'page.setCover', 'row.duplicate')`);
    }
    const departed = yield* tx.all<{ frame: string }>("SELECT frame FROM space_departed_pages");
    const hidden = new Set(departed.map(({ frame }) => (JSON.parse(frame) as { id: string }).id));
    const previousFrames = yield* readFrames(tx);
    const before = [...previousFrames, ...departed.map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry)].filter((frame) => frame.type === "page");
    const after = frames.filter((frame) => frame.type === "page");
    const lost = before.filter((frame) => !kept.has(frameKey(frame)));
    const purge = changedGeneration || replica.restoredFromBackup ? before : lost;
    for (const frame of purge) {
      yield* purgePage(tx, frame.id, !kept.has(frameKey(frame)), now, purge.length > 1);
    }
    yield* tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames");
    yield* tx.run({ table: "space_departed_pages" }, "DELETE FROM space_departed_pages");
    for (const frame of frames) yield* putFrame(tx, frame);
    const lostSpaces = previousFrames.flatMap((frame) => (frame.type === "space" && !kept.has(frameKey(frame)) ? [frame.id] : []));
    for (const id of lostSpaces) yield* removeSavedSearchAuthority(tx, "workspaceId", id);
    if (lost.length || lostSpaces.length) yield* fenceLibraryScope(tx);
    yield* pruneSpaceMembership(tx, session, watermark.incarnation);
    yield* pruneTrashRevisions(tx);
    const priorTitles = new Map(before.map(({ id, title }) => [id, title]));
    yield* refreshLinkedDocuments(tx, [
      ...lost.map(({ id }) => id),
      ...after.filter(({ id, title }) => hidden.has(id) || priorTitles.get(id) !== title).map(({ id }) => id),
    ]);
    yield* saveCatalogState(tx, session, watermark, null, now);
    yield* clearVisibleReceipts(tx);
    if (reauthenticated) {
      yield* tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery WHERE reason IN ('session_expired', 'needs_sign_in')");
    }
  });
}

function* clearVisibleReceipts(tx: WriteTransaction): Task<void> {
  // Database and personal receipts are covered by their own projections.
  const other = `(json_extract(command, '$.type') IN ('row.create', 'row.setCells') OR (json_extract(command, '$.type') = 'page.deletePermanently' AND EXISTS (
      SELECT 1 FROM sync_frames, json_each(frame, '$.trash.pages') AS entry
      WHERE sync_frames.key = 'sidebar' AND json_extract(entry.value, '$.id') = json_extract(command, '$.payload.id')
    )) OR ${viewCommandSql} OR ${propertyCommandSql}
    OR json_extract(command, '$.type') GLOB 'savedSearch.*'
    OR json_extract(effect, '$.personal.pageId') IS NOT NULL)`;
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE state = 'applied' AND NOT ${other}`);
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

export async function applyChanges(replica: Replica, session: string, frames: MobileCatalogEntry[], batch: CompleteChanges, now: number): Promise<boolean> {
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
  const keys = new Set(frames.map(frameKey));
  for (const key of removed.keys()) keys.delete(key);
  for (const key of upserts.keys()) keys.add(key);
  if (keys.size !== batch.watermark.frameCount || !keys.has("sidebar")) throw new ConnectionError("malformed");

  // A page replacement in the same batch is an update. A missing page or an
  // explicit role change can signal grant loss and calls for revalidation.
  let verifyGrants = false;
  const toPurge = [...removed].filter(([key, frame]) => frame.type === "page" && !upserts.has(key)).length;
  await replica.write(function* (tx) {
    const previous = yield* readCatalogState(tx);
    if (previous && previous.session !== session) {
      yield* clearLibraryLinks(tx);
      yield* fencePersonal(tx);
    }
    const titlesChanged: string[] = [];
    for (const [key, frame] of removed) {
      const replacement = upserts.get(key);
      if (replacement) {
        if ((frame.type === "page" || frame.type === "space") && replacement.type === frame.type && frame.role !== replacement.role) verifyGrants = true;
        continue;
      }
      yield* tx.run({ table: "sync_frames", key }, "DELETE FROM sync_frames WHERE key = ?", [key]);
      if (frame.type === "page") {
        yield* purgePage(tx, frame.id, true, now, toPurge > 1);
        titlesChanged.push(frame.id);
      }
      if (frame.type === "space") yield* removeSavedSearchAuthority(tx, "workspaceId", frame.id);
      if (frame.type === "page" || frame.type === "space") verifyGrants = true;
    }
    for (const [key, frame] of upserts) {
      if (frame.type === "page") {
        const old = removed.get(key);
        if (old?.type !== "page" || old.title !== frame.title) titlesChanged.push(frame.id);
      }
      yield* putFrame(tx, frame);
    }
    yield* pruneSpaceMembership(tx, session, batch.watermark.incarnation);
    yield* refreshLinkedDocuments(tx, titlesChanged);
    yield* saveCatalogState(tx, session, batch.watermark, batch.cursor, now);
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
