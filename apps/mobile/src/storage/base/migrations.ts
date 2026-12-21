import type { Migration } from "../migrations";

export const baseMigration: Migration = {
  owner: "R01",
  id: 1,
  statements: [
    `CREATE TABLE replica_metadata (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      canonical_origin TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      install_id TEXT NOT NULL,
      server_contract_version INTEGER CHECK (server_contract_version > 0),
      restore_generation TEXT,
      surface_incarnation TEXT
    ) STRICT`,
    `CREATE TABLE replica_cursors (
      stream TEXT NOT NULL,
      scope TEXT NOT NULL,
      cursor TEXT,
      position INTEGER CHECK (position >= 0),
      restore_generation TEXT,
      epoch_incarnation TEXT,
      epoch_generation INTEGER,
      CHECK ((epoch_incarnation IS NULL) = (epoch_generation IS NULL)),
      CHECK ((cursor IS NULL) = (position IS NULL)),
      PRIMARY KEY (stream, scope)
    ) STRICT`,
    `CREATE TABLE document_snapshots (
      page_id TEXT PRIMARY KEY,
      snapshot BLOB NOT NULL,
      state_vector BLOB NOT NULL,
      through_sequence INTEGER NOT NULL CHECK (through_sequence >= 0)
    ) STRICT`,
    `CREATE TABLE document_updates (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      page_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      bytes BLOB NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('local', 'remote')),
      acknowledged INTEGER NOT NULL CHECK (acknowledged IN (0, 1)),
      CHECK (origin = 'local' OR acknowledged = 1),
      UNIQUE (page_id, operation_id)
    ) STRICT`,
    `CREATE INDEX document_updates_page_sequence ON document_updates(page_id, sequence)`,
    `CREATE TABLE replica_blobs (
      hash TEXT PRIMARY KEY CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
      size INTEGER NOT NULL CHECK (size >= 0),
      verified INTEGER NOT NULL CHECK (verified = 1),
      backed_up INTEGER NOT NULL CHECK (backed_up IN (0, 1))
    ) STRICT`,
    `CREATE TABLE replica_blob_owners (
      hash TEXT NOT NULL REFERENCES replica_blobs(hash) ON DELETE RESTRICT,
      owner TEXT NOT NULL,
      PRIMARY KEY (hash, owner)
    ) STRICT`,
    `CREATE TABLE replica_blob_holds (
      hash TEXT NOT NULL REFERENCES replica_blobs(hash) ON DELETE RESTRICT,
      holder_kind TEXT NOT NULL,
      holder_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('offline_pin', 'recent', 'pending_upload')),
      PRIMARY KEY (hash, holder_kind, holder_id, reason)
    ) STRICT`,
    `CREATE TABLE replica_blob_upload_receipts (
      hash TEXT NOT NULL,
      upload_id TEXT NOT NULL,
      receipt TEXT NOT NULL,
      PRIMARY KEY (hash, upload_id)
    ) STRICT`,
    `CREATE TABLE replica_blob_publications (
      stage_id TEXT PRIMARY KEY,
      hash TEXT NOT NULL REFERENCES replica_blobs(hash) ON DELETE CASCADE
    ) STRICT`,
    `CREATE VIEW replica_blob_status AS
      SELECT b.*,
        (SELECT count(*) FROM replica_blob_owners o WHERE o.hash = b.hash) AS refcount,
        (SELECT count(*) FROM replica_blob_holds h WHERE h.hash = b.hash) AS hold_count
      FROM replica_blobs b`,
    `CREATE TABLE replica_search_entries (
      id INTEGER PRIMARY KEY,
      page_id TEXT NOT NULL,
      entry_key TEXT NOT NULL,
      text TEXT NOT NULL,
      UNIQUE (page_id, entry_key)
    ) STRICT`,
    `CREATE VIRTUAL TABLE replica_search USING fts5(
      text, content='replica_search_entries', content_rowid='id',
      tokenize='trigram case_sensitive 0 remove_diacritics 1'
    )`,
    `INSERT INTO replica_search(replica_search, rank) VALUES ('secure-delete', 1)`,
    `CREATE TRIGGER replica_search_insert AFTER INSERT ON replica_search_entries BEGIN
      INSERT INTO replica_search(rowid, text) VALUES (new.id, new.text);
    END`,
    `CREATE TRIGGER replica_search_delete AFTER DELETE ON replica_search_entries BEGIN
      INSERT INTO replica_search(replica_search, rowid, text) VALUES ('delete', old.id, old.text);
    END`,
    `CREATE TRIGGER replica_search_update AFTER UPDATE ON replica_search_entries BEGIN
      INSERT INTO replica_search(replica_search, rowid, text) VALUES ('delete', old.id, old.text);
      INSERT INTO replica_search(rowid, text) VALUES (new.id, new.text);
    END`,
  ],
};

export const abandonedUploadsMigration: Migration = {
  owner: "R01",
  id: 2,
  statements: [
    `CREATE TABLE replica_blob_upload_abandonments (
      hash TEXT NOT NULL,
      upload_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (length(reason) > 0),
      PRIMARY KEY (hash, upload_id)
    ) STRICT`,
  ],
};

/**
 * A truncating checkpoint is owed (`oweLogScrub`, `Replica.scrubLog`): a write deleted text of a page whose access
 * ended or whose download was removed, and the write-ahead log keeps earlier versions of the database pages that held
 * it until the log is folded into the database and truncated. One row while owed.
 */
export const logScrubMigration: Migration = {
  owner: "R01",
  id: 4,
  statements: ["CREATE TABLE replica_log_scrub (owed INTEGER PRIMARY KEY CHECK (owed = 1)) STRICT"],
};
