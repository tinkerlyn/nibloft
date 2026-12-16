import type { Migration } from "../storage/migrations";

// These kinds had no adapter in the released app. Preserve the refusal and
// backoff until a selected page actually has a downloader. From now on the
// worker records provenance explicitly, including after a later registration.
export const downloadAdapterMigration: Migration = {
  owner: "R04",
  id: 303,
  statements: [
    "ALTER TABLE download_pages ADD COLUMN missing_adapter INTEGER NOT NULL DEFAULT 0 CHECK (missing_adapter IN (0, 1))",
    `UPDATE download_pages SET missing_adapter = 1
     WHERE kind IN ('notebook', 'whiteboard', 'database') AND version IS NULL AND wanted_version IS NULL
       AND body IS NULL AND bytes = 0 AND body_estimate = 0 AND attempts = 1
       AND reason = 'body_unavailable' AND retry_at = 9007199254740991`,
  ],
};
