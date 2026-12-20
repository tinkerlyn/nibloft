import type { Migration } from "../storage";

export const documentDraftMigration: Migration = {
  owner: "Document",
  id: 600,
  statements: [`CREATE TABLE document_drafts (
    page_id TEXT PRIMARY KEY, create_id TEXT NOT NULL, session TEXT NOT NULL, generation TEXT NOT NULL,
    database_id TEXT, blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0,1))
  ) STRICT`],
};

export const documentDraftLifecycleMigration: Migration = {
  owner: "Document",
  id: 601,
  statements: [
    "ALTER TABLE document_drafts ADD COLUMN retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0,1))",
    "ALTER TABLE document_drafts ADD COLUMN refusal TEXT",
    "ALTER TABLE document_drafts ADD COLUMN refused_catalog TEXT",
    "ALTER TABLE document_drafts ADD COLUMN recovery_text TEXT",
  ],
};

/**
 * The text each draft save typed, for the draft rows not yet acknowledged: what the person keeps as recovery text when
 * access to the page ends, instead of the rows' bytes, which can carry copies of other people's text. And, per draft,
 * whether its page's recovery text was typed before access ended, which the reader says.
 */
export const documentDraftTypedMigration: Migration = {
  owner: "Document",
  id: 604,
  statements: [
    `CREATE TABLE document_draft_edits (
      operation_id TEXT PRIMARY KEY,
      page_id TEXT NOT NULL,
      typed TEXT NOT NULL
    ) STRICT`,
    "CREATE INDEX document_draft_edits_page ON document_draft_edits(page_id)",
    // Whether the page's recovery update holds text typed into its draft before access to the page ended.
    "ALTER TABLE document_drafts ADD COLUMN access_ended INTEGER NOT NULL DEFAULT 0",
  ],
};
