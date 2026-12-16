import type { Migration } from "../storage/migrations";

// checked_at drives the refresh schedule and may precede the last asset by
// days. No backfill can infer when an older copy actually finished.
export const downloadCompletionMigration: Migration = {
  owner: "R04",
  id: 304,
  statements: [
    "ALTER TABLE download_pages ADD COLUMN completed_at INTEGER",
    "ALTER TABLE download_pages ADD COLUMN copy_pending INTEGER NOT NULL DEFAULT 0 CHECK (copy_pending IN (0, 1))",
  ],
};
