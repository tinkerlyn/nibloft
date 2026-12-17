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
