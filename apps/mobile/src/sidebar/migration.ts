import type { Migration } from "../storage";

export const sidebarRevisionMigration: Migration = {
  owner: "R03",
  id: 200,
  statements: [
    `CREATE TABLE sidebar_revisions (
      page_id TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      generation TEXT NOT NULL,
      observation TEXT NOT NULL
    ) STRICT`,
    `CREATE TRIGGER sidebar_revisions_lineage AFTER UPDATE OF session, watermark ON sync_catalog
     WHEN old.session != new.session OR json_extract(old.watermark, '$.incarnation') != json_extract(new.watermark, '$.incarnation')
     BEGIN
       DELETE FROM sidebar_revisions;
     END`,
    `CREATE TRIGGER sidebar_revisions_recovery AFTER INSERT ON sync_recovery
     BEGIN
       DELETE FROM sidebar_revisions;
     END`,
  ],
};
