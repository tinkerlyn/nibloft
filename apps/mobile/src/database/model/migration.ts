import type { Migration } from "../../storage/migrations";

export const databaseMigration: Migration = {
  owner: "D02",
  id: 500,
  statements: [
    `CREATE TABLE database_selections (
      registration INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, database_id TEXT NOT NULL, owner_page TEXT, row_scope TEXT,
      session TEXT, generation TEXT, position TEXT, state TEXT,
      fence INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0
    ) STRICT`,
    "CREATE INDEX database_selection_source ON database_selections(database_id, row_scope)",
    `CREATE TABLE database_frames (
      selection TEXT NOT NULL REFERENCES database_selections(key) ON DELETE CASCADE,
      key TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
      source TEXT NOT NULL, predecessor TEXT, body TEXT NOT NULL, bytes INTEGER NOT NULL,
      PRIMARY KEY (selection, key)
    ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX database_frame_subject ON database_frames(selection, kind, subject)",
    "CREATE INDEX database_frame_source ON database_frames(source, kind, subject)",
    `CREATE TRIGGER database_frame_insert AFTER INSERT ON database_frames BEGIN
      UPDATE database_selections SET bytes = bytes + NEW.bytes WHERE key = NEW.selection;
    END`,
    `CREATE TRIGGER database_frame_update AFTER UPDATE ON database_frames BEGIN
      UPDATE database_selections SET bytes = bytes + NEW.bytes - OLD.bytes WHERE key = NEW.selection;
    END`,
    `CREATE TRIGGER database_frame_delete AFTER DELETE ON database_frames BEGIN
      UPDATE database_selections SET bytes = bytes - OLD.bytes WHERE key = OLD.selection;
    END`,
    `CREATE TABLE database_receipt_coverage (
      selection TEXT NOT NULL REFERENCES database_selections(key) ON DELETE CASCADE,
      receipt TEXT NOT NULL REFERENCES sync_outbox(id) ON DELETE CASCADE,
      PRIMARY KEY (selection, receipt)
    ) STRICT, WITHOUT ROWID`,
    `CREATE INDEX database_row_commands ON sync_outbox(
      json_extract(command, '$.payload.databaseId'), json_extract(command, '$.payload.id'), sequence
    ) WHERE json_extract(command, '$.type') IN ('row.create', 'row.setCells')`,
  ],
};

export const databaseViewingMigration: Migration = {
  owner: "D02",
  id: 501,
  statements: ["ALTER TABLE database_selections ADD COLUMN viewed_order INTEGER NOT NULL DEFAULT 0"],
};

export const rowPropertiesMigration: Migration = {
  owner: "D02",
  id: 502,
  statements: [
    `CREATE TABLE database_row_properties (
      workspace_id TEXT NOT NULL, database_id TEXT NOT NULL,
      view TEXT NOT NULL CHECK (view IN ('all', 'filled', 'hidden')),
      PRIMARY KEY (database_id, workspace_id)
    ) STRICT, WITHOUT ROWID`,
  ],
};
