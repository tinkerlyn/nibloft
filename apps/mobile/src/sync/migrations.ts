import type { Migration } from "../storage";

export const syncMigration: Migration = {
  owner: "R02",
  id: 100,
  statements: [
    `CREATE TABLE sync_catalog (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      watermark TEXT NOT NULL,
      cursor TEXT,
      session TEXT NOT NULL,
      reset TEXT
    ) STRICT`,
    `CREATE TABLE sync_frames (
      key TEXT PRIMARY KEY,
      frame TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE sync_outbox (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      command TEXT NOT NULL,
      effect TEXT NOT NULL,
      generation TEXT NOT NULL,
      session TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'sent', 'applied', 'not_sent')),
      reason TEXT,
      receipt TEXT,
      receipt_visible INTEGER NOT NULL DEFAULT 0 CHECK (receipt_visible IN (0, 1))
    ) STRICT`,
    "CREATE INDEX sync_outbox_state ON sync_outbox(state, sequence)",
    `CREATE TABLE sync_detached_updates (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      page_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      bytes BLOB NOT NULL,
      UNIQUE (page_id, operation_id)
    ) STRICT`,
    `CREATE TABLE sync_page_staging (
      page_id TEXT NOT NULL,
      stage_id TEXT NOT NULL,
      PRIMARY KEY (page_id, stage_id)
    ) STRICT`,
    `CREATE TABLE sync_file_purges (
      kind TEXT NOT NULL CHECK (kind IN ('blob', 'stage', 'cache')),
      id TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) STRICT`,
    `CREATE TABLE sync_pause (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      session TEXT NOT NULL,
      reason TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE sync_recovery (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      reason TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('choice', 'confirm', 'purge'))
    ) STRICT`,
  ],
};

export const syncRecoveryMigration: Migration = {
  owner: "R02",
  id: 101,
  statements: [
    "DROP TABLE sync_pause",
    "ALTER TABLE sync_outbox ADD COLUMN wire_command TEXT",
    `CREATE TABLE sync_command_proofs (
      id TEXT PRIMARY KEY,
      wire_id TEXT NOT NULL,
      generation TEXT NOT NULL,
      session TEXT NOT NULL,
      target_id TEXT NOT NULL,
      scope_id TEXT,
      adopted_bases TEXT,
      expires_at INTEGER NOT NULL
    ) STRICT`,
    "CREATE INDEX sync_command_proofs_expiry ON sync_command_proofs(expires_at)",
    `INSERT INTO sync_command_proofs
     SELECT id, id, generation, session, coalesce(json_extract(receipt, '$.target.id'), json_extract(command, '$.payload.id'), ''),
       json_extract(command, '$.payload.databaseId'), NULL, unixepoch() * 1000 + 2592000000
     FROM sync_outbox WHERE state = 'applied'`,
  ],
};

export const syncReauthorizationMigration: Migration = {
  owner: "R02",
  id: 102,
  statements: [
    "ALTER TABLE sync_outbox ADD COLUMN base_values TEXT NOT NULL DEFAULT '{}'",
    "ALTER TABLE sync_outbox ADD COLUMN review_values TEXT NOT NULL DEFAULT '{}'",
  ],
};

export const syncRowReceiptMigration: Migration = {
  owner: "R02",
  id: 103,
  statements: [
    "ALTER TABLE sync_command_proofs ADD COLUMN row_revisions TEXT",
    `UPDATE sync_command_proofs AS proof SET row_revisions = NULLIF((
      SELECT json_group_object(field.key, field.value->>'revision')
      FROM sync_outbox AS entry, json_each(entry.receipt, '$.target.fields') AS field
      WHERE entry.id = proof.id AND entry.generation = proof.generation AND entry.session = proof.session
        AND entry.state = 'applied' AND entry.receipt->>'outcome' = 'applied'
        AND entry.command->>'type' IN ('row.create', 'row.setCells')
    ), '{}') WHERE EXISTS (SELECT 1 FROM sync_outbox WHERE id = proof.id)`,
  ],
};
