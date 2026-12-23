import type { Migration } from "../../storage";

/** The editor's journal index and per-page head. Local update bytes stay in `document_updates`. */
export const documentEditMigration: Migration = {
  owner: "Document",
  id: 602,
  statements: [
    `CREATE TABLE document_edits (
      operation_id TEXT PRIMARY KEY,
      page_id TEXT NOT NULL,
      session TEXT NOT NULL,
      generation TEXT NOT NULL,
      dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1)),
      typed TEXT NOT NULL DEFAULT ''
    ) STRICT`,
    "CREATE INDEX document_edits_page ON document_edits(page_id)",
    `CREATE TABLE document_heads (
      page_id TEXT PRIMARY KEY,
      generation TEXT NOT NULL,
      sequence TEXT NOT NULL,
      revision TEXT NOT NULL,
      blocked TEXT,
      blocked_catalog TEXT
    ) STRICT`,
  ],
};

/** Pages in the trash whose unacknowledged rows are kept, with the trashed page that took them along. */
export const documentTrashMigration: Migration = {
  owner: "Document",
  id: 603,
  statements: [
    `CREATE TABLE document_trash (
      page_id TEXT PRIMARY KEY,
      root TEXT NOT NULL
    ) STRICT`,
  ],
};

/**
 * Marks the editor rows that carry server state rather than the person's typing: what the server lost and the session
 * sends again, and the sender's repair for `document_dependencies_missing`. Such a row belongs to the restore generation
 * it was made in: reconciliation drops it instead of sending it into a later one.
 */
export const documentServerStateMigration: Migration = {
  owner: "Document",
  id: 605,
  statements: ["ALTER TABLE document_edits ADD COLUMN server INTEGER NOT NULL DEFAULT 0 CHECK (server IN (0, 1))"],
};

/**
 * The database a row with a Document body on this iPad belongs to, kept once the row's projection frame is deleted:
 * the source projection grants a row body's access (`readableRows`), so once its frame goes nothing else says which
 * database's projection or catalog entry decides whether access to it ended (`endRowBodies`). The trigger records a
 * row whose frame is deleted while the replica holds its Document rows, snapshot, downloaded body or unretired draft;
 * the last statement records the rows that already have such data, from their frames and row projections.
 *
 * A row body's trash hold records its database (`document_trash.database_id`; a catalog page's hold has none), so a
 * catalog write settles it against that database (`settleHeldRow`) and never with the catalog's purge of its own pages.
 * The `document_row_hold_*` triggers release a row body's hold in the write in which it has nothing left to keep, as
 * `holdTrashedDocument` decides what to keep: its draft retires and no unsent row is left, or its last unsent row is
 * sent or deleted and it has no draft.
 */
export const documentRowSourceMigration: Migration = {
  owner: "Document",
  id: 606,
  statements: [
    `CREATE TABLE document_row_sources (
      page_id TEXT PRIMARY KEY,
      database_id TEXT NOT NULL
    ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX document_row_source_database ON document_row_sources(database_id)",
    "ALTER TABLE document_trash ADD COLUMN database_id TEXT",
    `CREATE TRIGGER document_row_hold_draft_retired AFTER UPDATE OF retired ON document_drafts WHEN new.retired = 1 BEGIN
      DELETE FROM document_trash WHERE page_id = new.page_id AND database_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM document_updates WHERE page_id = new.page_id AND origin = 'local' AND acknowledged = 0);
    END`,
    `CREATE TRIGGER document_row_hold_row_sent AFTER UPDATE OF acknowledged ON document_updates
      WHEN old.origin = 'local' AND old.acknowledged = 0 AND new.acknowledged = 1 BEGIN
      DELETE FROM document_trash WHERE page_id = new.page_id AND database_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM document_updates WHERE page_id = new.page_id AND origin = 'local' AND acknowledged = 0)
        AND NOT EXISTS (SELECT 1 FROM document_drafts WHERE page_id = new.page_id AND retired = 0);
    END`,
    `CREATE TRIGGER document_row_hold_row_deleted AFTER DELETE ON document_updates WHEN old.origin = 'local' AND old.acknowledged = 0 BEGIN
      DELETE FROM document_trash WHERE page_id = old.page_id AND database_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM document_updates WHERE page_id = old.page_id AND origin = 'local' AND acknowledged = 0)
        AND NOT EXISTS (SELECT 1 FROM document_drafts WHERE page_id = old.page_id AND retired = 0);
    END`,
    `CREATE TRIGGER document_row_source_kept AFTER DELETE ON database_frames WHEN old.kind = 'row' BEGIN
      INSERT OR IGNORE INTO document_row_sources(page_id, database_id) SELECT old.subject, old.source
      WHERE EXISTS (SELECT 1 FROM document_updates WHERE page_id = old.subject)
        OR EXISTS (SELECT 1 FROM download_pages WHERE page_id = old.subject AND kind = 'document')
        OR EXISTS (SELECT 1 FROM document_snapshots WHERE page_id = old.subject)
        OR EXISTS (SELECT 1 FROM document_drafts WHERE page_id = old.subject AND retired = 0);
    END`,
    `INSERT OR IGNORE INTO document_row_sources(page_id, database_id)
      SELECT c.page_id, c.database_id FROM (
        SELECT subject AS page_id, source AS database_id FROM database_frames WHERE kind = 'row'
        UNION ALL SELECT row_scope, database_id FROM database_selections WHERE row_scope IS NOT NULL
      ) c WHERE EXISTS (SELECT 1 FROM document_updates u WHERE u.page_id = c.page_id)
        OR EXISTS (SELECT 1 FROM download_pages p WHERE p.page_id = c.page_id AND p.kind = 'document')
        OR EXISTS (SELECT 1 FROM document_snapshots s WHERE s.page_id = c.page_id)
        OR EXISTS (SELECT 1 FROM document_drafts d WHERE d.page_id = c.page_id AND d.retired = 0)`,
  ],
};

/**
 * Marks a draft made on this iPad whose page's downloaded body was deleted while the draft lasted (`body_removed`):
 * the catalog's purge of a page in the trash or of a held row body, Remove downloads, eviction, a body replaced across
 * a restore generation. Its rows can then build on, or show lines that, the iPad no longer holds as the server has
 * them, so until a body is downloaded again the reader offers no text and saves are refused (`inspect` in drafts.ts).
 * A draft that never had a body, such as a page made offline, is never marked, and neither is one whose page only had
 * the queue's placeholder row (no body yet) removed. A body stored but not readable needs no mark: the draft read
 * compares the two. The last statement marks the drafts an earlier build may have left that way: no body, and a row
 * the server acknowledged. It cannot tell a draft that never had a body from one that lost it, so a sent draft never
 * downloaded is marked too, and waits for its body after the upgrade; its unsent rows are still sent once.
 */
export const documentDraftBodyMigration: Migration = {
  owner: "Document",
  id: 607,
  statements: [
    "ALTER TABLE document_drafts ADD COLUMN body_removed INTEGER NOT NULL DEFAULT 0 CHECK (body_removed IN (0, 1))",
    `CREATE TRIGGER document_draft_body_removed AFTER DELETE ON download_pages WHEN old.kind = 'document' AND old.body IS NOT NULL BEGIN
      UPDATE document_drafts SET body_removed = 1 WHERE page_id = old.page_id AND retired = 0;
    END`,
    `UPDATE document_drafts SET body_removed = 1 WHERE retired = 0
      AND NOT EXISTS (SELECT 1 FROM download_pages p WHERE p.page_id = document_drafts.page_id AND p.kind = 'document' AND p.body IS NOT NULL)
      AND EXISTS (SELECT 1 FROM document_updates u WHERE u.page_id = document_drafts.page_id AND u.origin = 'local' AND u.acknowledged = 1)`,
  ],
};

/**
 * `document_updates.written`: what the units an editor row inserted are, as the edit itself knew it (`record.ts`), by ID
 * and with no text. NULL on every other row, and on an editor row of an earlier build: a row without a record. It sits
 * beside the bytes it describes, so it lasts and goes with them. Nothing decides by it yet (the README, "Records of
 * edits").
 *
 * `sync_detached_updates.ended`: whether the recovery text holds text kept when access to its page ended. Nothing sets
 * or reads it yet.
 */
export const documentRecordMigration: Migration = {
  owner: "Document",
  id: 608,
  statements: [
    "ALTER TABLE document_updates ADD COLUMN written BLOB",
    "ALTER TABLE sync_detached_updates ADD COLUMN ended INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0, 1))",
  ],
};
