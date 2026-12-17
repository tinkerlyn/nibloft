import type { Migration } from "../storage/migrations";

export const downloadsMigration: Migration = {
  owner: "R04",
  id: 300,
  statements: [
    `CREATE TABLE download_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      automatic INTEGER NOT NULL DEFAULT 1 CHECK (automatic IN (0, 1)),
      wifi INTEGER NOT NULL DEFAULT 1 CHECK (wifi IN (0, 1)),
      budget INTEGER CHECK (budget >= 0)
    ) STRICT`,
    "INSERT INTO download_settings(singleton) VALUES (1)",
    `CREATE TABLE download_pins (
      kind TEXT NOT NULL CHECK (kind IN ('space', 'page')),
      id TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) STRICT`,
    `CREATE TABLE download_visits (
      page_id TEXT PRIMARY KEY,
      opened_at INTEGER NOT NULL,
      removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1))
    ) STRICT`,
    `CREATE TABLE download_pages (
      page_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      generation TEXT NOT NULL,
      version TEXT,
      wanted_version TEXT,
      body BLOB,
      bytes INTEGER NOT NULL DEFAULT 0,
      dependencies TEXT NOT NULL DEFAULT '[]',
      required_assets TEXT NOT NULL DEFAULT '[]',
      manifest INTEGER NOT NULL DEFAULT 0 CHECK (manifest IN (0, 1)),
      checked_at INTEGER,
      manifest_attempts INTEGER NOT NULL DEFAULT 0,
      manifest_retry_at INTEGER NOT NULL DEFAULT 0,
      manifest_reason TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      reason TEXT
    ) STRICT`,
    `CREATE TABLE download_assets (
      page_id TEXT NOT NULL REFERENCES download_pages(page_id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL,
      hash TEXT,
      size INTEGER NOT NULL CHECK (size >= 0),
      stage TEXT,
      staged_bytes INTEGER NOT NULL DEFAULT 0 CHECK (staged_bytes >= 0),
      verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      PRIMARY KEY (page_id, asset_id)
    ) STRICT`,
    `CREATE TABLE download_gc (
      kind TEXT NOT NULL CHECK (kind IN ('blob', 'stage')),
      id TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) STRICT`,
  ],
};

export const downloadNetworkMigration: Migration = {
  owner: "R04",
  id: 306,
  statements: ["ALTER TABLE download_settings DROP COLUMN wifi"],
};

export const downloadRowMigration: Migration = {
  owner: "R04",
  id: 305,
  statements: [
    "ALTER TABLE download_pages ADD COLUMN properties_checked_at INTEGER",
    "ALTER TABLE download_pages ADD COLUMN properties_attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_pages ADD COLUMN properties_retry_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_pages ADD COLUMN properties_reason TEXT",
    "ALTER TABLE download_pages ADD COLUMN properties_estimate INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE database_selections ADD COLUMN download_owned INTEGER NOT NULL DEFAULT 0 CHECK (download_owned IN (0, 1))",
    "CREATE INDEX database_row_subject ON database_frames(subject) WHERE kind = 'row'",
  ],
};
