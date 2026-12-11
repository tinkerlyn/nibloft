import type { Migration } from "../storage/migrations";

export const downloadRecheckMigration: Migration = {
  owner: "R04",
  id: 301,
  statements: [
    "ALTER TABLE download_pages ADD COLUMN body_estimate INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_pages ADD COLUMN manifest_due INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_pages ADD COLUMN check_attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_pages ADD COLUMN check_retry_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_assets ADD COLUMN grant_pending INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_pins ADD COLUMN dormant_at INTEGER",
    "ALTER TABLE download_visits ADD COLUMN budget_evicted INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE download_settings ADD COLUMN audit_at INTEGER",
    "ALTER TABLE download_settings ADD COLUMN grant_epoch INTEGER NOT NULL DEFAULT 0",
    "CREATE INDEX download_assets_identity ON download_assets(asset_id)",
    `CREATE TABLE download_fingerprints (
      hash TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL
    ) STRICT`,
  ],
};
