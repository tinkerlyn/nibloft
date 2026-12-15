import type { Migration } from "../storage";

// File creation has a server-assigned page ID and a multipart receipt. It cannot
// be serialized in the JSON command batch or acquire dependents before replay.
export const fileCreateMigration: Migration = {
  owner: "R03",
  id: 203,
  statements: [
    `CREATE TABLE file_page_outbox (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      generation TEXT NOT NULL,
      intent TEXT NOT NULL,
      sent_at INTEGER,
      receipt TEXT,
      failure TEXT
    ) STRICT`,
  ],
};

export const fileRetryMigration: Migration = {
  owner: "R03",
  id: 204,
  statements: [
    "ALTER TABLE file_page_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE file_page_outbox ADD COLUMN retry_at INTEGER",
  ],
};
