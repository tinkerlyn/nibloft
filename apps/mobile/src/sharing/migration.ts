import type { Migration } from "../storage/migrations";

export const sharingMigration: Migration = {
  owner: "Sharing",
  id: 1300,
  statements: [
    `CREATE TABLE sharing_snapshots (
      page_id TEXT PRIMARY KEY NOT NULL,
      role TEXT NOT NULL,
      session TEXT NOT NULL,
      generation TEXT NOT NULL,
      read_at INTEGER NOT NULL,
      share_list TEXT NOT NULL
    ) STRICT`,
    // The catalog writer replaces frames before committing its watermark. Prune
    // against the final catalog so a retained page survives a full refresh.
    `CREATE TRIGGER sharing_prune_after_catalog_update AFTER UPDATE ON sync_catalog
    BEGIN
      DELETE FROM sharing_snapshots
      WHERE session <> NEW.session OR generation <> json_extract(NEW.watermark, '$.incarnation')
         OR NOT EXISTS (
           SELECT 1 FROM sync_frames WHERE key = 'page:' || sharing_snapshots.page_id
             AND json_extract(frame, '$.role') = sharing_snapshots.role
         );
    END`,
    `CREATE TRIGGER sharing_prune_after_catalog_clear AFTER DELETE ON sync_catalog
    BEGIN
      DELETE FROM sharing_snapshots;
    END`,
  ],
};
