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
 * A row body held because a source batch dropped it while it had unsent work records what decides it next (`pending`):
 * a catalog fetched after that batch (`batch`); then a batch fetched after that catalog, which ends access if it does
 * not list the row, when that catalog's trash would have shown the row (`catalog`), or only a listing or the
 * database's end when it would not have (`unresolved`). The `document_row_hold_*` triggers release a row body's hold
 * in the write in which it has nothing left to keep, as `holdTrashedDocument` decides what to keep: its draft retires
 * and no unsent row is left, or its last unsent row is sent or deleted and it has no draft.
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
    "ALTER TABLE document_trash ADD COLUMN pending TEXT CHECK (pending IN ('batch', 'catalog', 'unresolved'))",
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
