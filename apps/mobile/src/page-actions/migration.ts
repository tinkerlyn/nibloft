import type { Migration } from "../storage";

export const preloadBudgetMigration: Migration = {
  owner: "R03",
  id: 201,
  statements: [
    `CREATE TABLE sidebar_revision_preload (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      session TEXT NOT NULL,
      observations TEXT NOT NULL,
      retry_at INTEGER NOT NULL
    ) STRICT`,
  ],
};

export const coverDraftMigration: Migration = {
  owner: "R03",
  id: 202,
  statements: [
    `CREATE TABLE page_cover_drafts (
      command_id TEXT PRIMARY KEY REFERENCES sync_outbox(id) ON DELETE CASCADE,
      hash TEXT,
      upload_id TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      filename TEXT,
      content_type TEXT,
      prepared TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0
    ) STRICT`,
    `CREATE TRIGGER release_page_cover_file AFTER DELETE ON page_cover_drafts WHEN OLD.hash IS NOT NULL BEGIN
      DELETE FROM replica_blob_holds WHERE hash = OLD.hash AND holder_kind = 'upload'
        AND holder_id = OLD.upload_id AND reason = 'pending_upload';
      DELETE FROM replica_blob_owners WHERE hash = OLD.hash AND owner = 'cover:' || OLD.upload_id;
      INSERT OR IGNORE INTO sync_file_purges VALUES ('blob', OLD.hash);
    END`,
  ],
};
