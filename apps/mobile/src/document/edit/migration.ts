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
