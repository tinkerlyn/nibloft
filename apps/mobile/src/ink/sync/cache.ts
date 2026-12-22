import { holdEdit } from "../../policy/pending";
import type { Change, Migration, ReadTransaction, Task, WriteTransaction } from "../../storage";
import { storageTransaction } from "../../storage/transaction";

// A catalog row has its own grant. A row outside the catalog needs the current
// unscoped source projection (never a linked view or a related label).
const sources = `FROM database_selections s
  JOIN sync_catalog c ON c.session = s.session AND c.watermark->>'incarnation' = s.generation
  JOIN sync_frames db ON db.key = 'page:' || s.database_id AND db.frame->>'kind' = 'database'
  CROSS JOIN database_frames r ON r.selection = s.key AND r.kind = 'row' AND r.source = s.database_id
  WHERE s.owner_page IS NULL AND s.row_scope IS NULL AND s.state IS NOT NULL`;

export type InkGrant = {
  session: string;
  generation: string;
  type: string;
  source: string | null;
  selection: string | null;
  registration: number | null;
  fence: number | null;
};

export function* inkGrant(tx: ReadTransaction, id: string): Task<InkGrant | undefined> {
  const [grant] = yield* tx.all<InkGrant>(
    `SELECT c.session, c.watermark->>'incarnation' AS generation, f.frame->>'pageType' AS type,
       NULL AS source, NULL AS selection, NULL AS registration, NULL AS fence
     FROM sync_catalog c JOIN sync_frames f ON f.key = 'page:' || ?
     WHERE f.frame->>'id' = ? AND NOT EXISTS (SELECT 1 FROM ink_sources i WHERE i.page_id = f.frame->>'id')
       AND coalesce(c.reset, '') NOT IN ('generation_changed','incarnation_changed','mobile_generation_changed','commands_reset','grants_changed')
       AND NOT EXISTS (SELECT 1 FROM sync_recovery)
     UNION ALL SELECT c.session, s.generation, r.body->>'$.row.pageType', s.database_id, s.key, s.registration, s.fence
       ${sources} AND r.subject = ? AND r.body->>'$.row.id' = r.subject AND db.frame->>'id' = s.database_id
       AND c.reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)
       AND NOT EXISTS (SELECT 1 FROM ink_sources i WHERE i.page_id = r.subject AND i.database_id <> s.database_id)
     LIMIT 1`,
    [id, id, id],
  );
  return grant;
}

// Preserve identity evidence alongside the untouched journal. An observation
// at detachment is NOT a command base. Never synthesize a revision from it.
const fileProof = `INSERT OR IGNORE INTO ink_recovery(kind, sequence, page_id, proof)
  SELECT 'file', j.sequence, j.page_id, json_object('incarnation', f.incarnation, 'fileId', f.file_id, 'sha256', f.file_sha256, 'observedRevision', a.revision)
  FROM file_ink_commands j LEFT JOIN file_ink_reads f USING(page_id)
  LEFT JOIN file_ink_annotations a ON a.page_id = j.page_id AND a.id = j.annotation_id`;
const surfaceProof = `INSERT OR IGNORE INTO ink_recovery(kind, sequence, page_id, proof)
  SELECT 'surface', j.sequence, j.page_id, CASE WHEN json_valid(h.manifest) THEN h.manifest->'epoch' END
  FROM surface_ink_ops j LEFT JOIN surface_ink_heads h USING(page_id)`;
const confirmed = ["file_ink_annotations", "file_ink_reads", "surface_ink_items", "surface_ink_heads", "surface_ink_cursors", "ink_sources"];

// Build 6 could leave confirmed reads behind after a purge. Keep the existing
// journal on its usual path only where the corresponding target survives.
// A temporary account lock does not revoke a page or change its identity.
function orphan(alias: string, incarnation: string, type: string) {
  return `NOT EXISTS (SELECT 1 FROM sync_catalog c
    WHERE c.watermark->>'incarnation' = ${incarnation}
      AND coalesce(c.reset, '') NOT IN ('generation_changed','incarnation_changed','mobile_generation_changed','commands_reset')
      AND (EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || ${alias}.page_id AND frame->>'pageType' = ${type})
        OR EXISTS (SELECT 1 FROM ink_sources WHERE page_id = ${alias}.page_id)))`;
}
const missingFile = orphan("f", "f.incarnation", "'file'");
const missingSurface = orphan(
  "h",
  "CASE WHEN json_valid(h.manifest) THEN h.manifest->>'$.epoch.incarnation' END",
  "CASE WHEN json_valid(h.manifest) THEN h.manifest->>'pageType' END",
);

export const inkCacheMigration: Migration = {
  owner: "R01",
  id: 3,
  statements: [
    `CREATE TABLE ink_recovery (
      kind TEXT NOT NULL, sequence INTEGER NOT NULL, page_id TEXT NOT NULL, proof TEXT,
      PRIMARY KEY(kind, sequence)
    ) STRICT`,
    "CREATE TABLE ink_sources (page_id TEXT PRIMARY KEY, database_id TEXT NOT NULL) STRICT",
    "CREATE INDEX ink_source_database ON ink_sources(database_id)",
    `INSERT OR IGNORE INTO ink_sources SELECT r.subject, s.database_id ${sources}
       AND (EXISTS (SELECT 1 FROM file_ink_reads WHERE page_id = r.subject AND r.body->>'$.row.pageType' = 'file')
         OR EXISTS (SELECT 1 FROM surface_ink_heads WHERE page_id = r.subject
           AND r.body->>'$.row.pageType' = CASE WHEN json_valid(manifest) THEN manifest->>'pageType' END))
       AND NOT EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || r.subject)`,
    fileProof + " WHERE " + missingFile,
    surfaceProof + " WHERE " + missingSurface,
    "DELETE FROM file_ink_reads AS f WHERE " + missingFile,
    "DELETE FROM surface_ink_heads AS h WHERE " + missingSurface,
    "DELETE FROM file_ink_annotations WHERE page_id NOT IN (SELECT page_id FROM file_ink_reads)",
    "DELETE FROM surface_ink_items WHERE page_id NOT IN (SELECT page_id FROM surface_ink_heads)",
    "DELETE FROM surface_ink_cursors WHERE page_id NOT IN (SELECT page_id FROM surface_ink_heads)",
  ],
};

/** The change key that tells an open File page its refused commands changed elsewhere (Changes not sent's Discard). */
export const failedKey = (pageId: string) => `failed:${pageId}`;
export const activeFileInk = "sequence NOT IN (SELECT sequence FROM ink_recovery WHERE kind = 'file')";
export const activeSurfaceInk = "sequence NOT IN (SELECT sequence FROM ink_recovery WHERE kind = 'surface')";

export function inkInvalidated({ table, key }: Change, pageId: string) {
  return table === "ink_access" && (key === undefined || key === pageId);
}

export function invalidateInk(tx: WriteTransaction, pageId?: string) {
  // A first pull can already be in flight when no cache row exists yet.
  storageTransaction(tx).invalidate({ table: "ink_access", key: pageId });
}

// The source is a constraint on future reads, never a grant. Preserve the
// physical target alongside its journal while the row cannot be verified.
export function* suspendRowInk(tx: WriteTransaction, pageId: string, databaseId: string): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_sources'")).length) return;
  invalidateInk(tx, pageId);
  yield* tx.run(
    { table: "ink_sources", key: pageId },
    `INSERT OR IGNORE INTO ink_sources SELECT ?, ?
       WHERE EXISTS (SELECT 1 FROM file_ink_reads WHERE page_id = ?)
          OR EXISTS (SELECT 1 FROM surface_ink_heads WHERE page_id = ?)`,
    [pageId, databaseId, pageId, pageId],
  );
}

// A source denial can arrive before the catalog removes its favorites and
// recents. They may also have an independent share. Until either stream
// confirms access, require a current source row even for those old frames.
export function* fenceReferencedInk(tx: WriteTransaction, databaseId: string, rowId?: string, selection?: string): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_sources'")).length) return;
  const rows = yield* tx.all<{ id: string }>(
    `SELECT frame->>'id' AS id FROM sync_frames WHERE key IN (
       SELECT 'page:' || (frame->>'pageId') FROM sync_frames WHERE key GLOB 'favorite:*' OR key GLOB 'recent:*'
       UNION SELECT 'page:' || value FROM sync_frames, json_each(frame)
         WHERE sync_frames.key = 'sidebar' AND json_each.key IN ('homePageId','inboxPageId','captureTargetPageId')
     ) AND frame->>'kind' = 'row' AND frame->>'parentId' = ? AND frame->>'pageType' IN ('file','notebook','whiteboard')
       AND (? IS NULL OR frame->>'id' = ?)
       AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM database_frames r WHERE r.selection = ? AND r.kind = 'row' AND r.subject = sync_frames.frame->>'id'))`,
    [databaseId, rowId ?? null, rowId ?? null, selection ?? null, selection ?? null],
  );
  for (const { id } of rows) {
    invalidateInk(tx, id);
    yield* tx.run({ table: "ink_sources", key: id }, "INSERT OR IGNORE INTO ink_sources VALUES (?, ?)", [id, databaseId]);
  }
}

// A delta can leave a row byte-for-byte unchanged. Ask for explicit row
// evidence on the next pull instead of treating a cached frame as a grant.
export function* needsInkSnapshot(tx: ReadTransaction): Task<boolean> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_sources'")).length) return false;
  return !!(yield* tx.all("SELECT 1 FROM ink_sources i JOIN sync_frames f ON f.key = 'page:' || i.page_id WHERE f.frame->>'kind' = 'row' LIMIT 1")).length;
}

export function* acceptCatalogInk(tx: WriteTransaction, pageId: string, current: boolean): Task<boolean> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_sources'")).length) return true;
  // A stale frame can update metadata only behind a surviving restriction.
  // If a purge removed even that, publishing it would create a new grant.
  if (!current) return !!(yield* tx.all("SELECT 1 FROM ink_sources WHERE page_id = ?", [pageId])).length;
  yield* tx.run({ table: "ink_sources", key: pageId }, "DELETE FROM ink_sources WHERE page_id = ?", [pageId]);
  return true;
}

export function* purgeInk(tx: WriteTransaction, pageId?: string): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_recovery'")).length) return;
  invalidateInk(tx, pageId);
  // An admitted gesture must remember a destructive purge even if a fresh
  // checkpoint for the same original is installed before its write starts.
  storageTransaction(tx).invalidate({ table: "ink_purge", key: pageId });
  const args = pageId === undefined ? [] : [pageId];
  // Most catalog removals have no ink. Still signal any in-flight first
  // read, but avoid running all the journal and cache mutations for them.
  if (
    pageId !== undefined &&
    !(yield* tx.all(
      "SELECT 1 WHERE " +
        [...confirmed, "file_ink_commands", "surface_ink_ops"].map((table) => "EXISTS (SELECT 1 FROM " + table + " WHERE page_id = ?)").join(" OR "),
      Array(confirmed.length + 2).fill(pageId),
    )).length
  )
    return;
  const where = args.length ? " WHERE j.page_id = ?" : "";
  for (const proof of [fileProof, surfaceProof]) yield* tx.run({ table: "ink_recovery", key: pageId }, proof + where, args);
  for (const table of confirmed) yield* tx.run({ table, key: pageId }, "DELETE FROM " + table + (args.length ? " WHERE page_id = ?" : ""), args);
}

// Remember the source even if the view is later trimmed. An explicit denial
// or completed source snapshot, unlike eviction, can retire that grant.
export function* purgeSourceInk(tx: WriteTransaction, databaseId?: string, selection?: string, rowId?: string): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'ink_sources'")).length) return;
  const rows = yield* tx.all<{ page_id: string }>(
    `SELECT page_id FROM ink_sources i WHERE (? IS NULL OR database_id = ?)
       AND (? IS NULL OR i.page_id = ?)
       AND NOT EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || i.page_id)
       AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM database_frames r WHERE selection = ? AND kind = 'row' AND subject = i.page_id))`,
    [databaseId ?? null, databaseId ?? null, rowId ?? null, rowId ?? null, selection ?? null, selection ?? null],
  );
  for (const { page_id } of rows) {
    if (databaseId && (yield* tx.all(
      "SELECT 1 FROM file_ink_commands WHERE page_id = ? UNION ALL SELECT 1 FROM surface_ink_ops WHERE page_id = ? LIMIT 1", [page_id, page_id],
    )).length) yield* holdEdit(tx, "ink", page_id);
    yield* purgeInk(tx, page_id);
  }
}
