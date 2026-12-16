import type { Migration } from "../storage/migrations";

// Only copies already on disk qualify for the upgrade cache. Never reconstruct
// this bit from recents on startup, or persist an in-progress reader request.
export const downloadSelectionMigration: Migration = {
  owner: "R04",
  id: 302,
  statements: [
    "ALTER TABLE download_settings DROP COLUMN automatic",
    "ALTER TABLE download_pages ADD COLUMN cached INTEGER NOT NULL DEFAULT 0 CHECK (cached IN (0, 1))",
    `UPDATE download_pages SET cached = 1
     WHERE (version IS NOT NULL OR EXISTS (SELECT 1 FROM download_assets a WHERE a.page_id = download_pages.page_id AND verified = 1))
       AND NOT EXISTS (SELECT 1 FROM download_pins WHERE kind = 'page' AND id = download_pages.page_id)
       AND NOT EXISTS (SELECT 1 FROM sync_frames f JOIN download_pins p ON p.kind = 'space' AND p.id = f.frame->>'workspaceId'
                       WHERE f.key = 'page:' || download_pages.page_id)`,
  ],
};
