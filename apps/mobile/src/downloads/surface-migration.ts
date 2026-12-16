import type { Migration } from "../storage";

// The one-byte download body is a claim on the exact confirmed projection.
// A foreground acknowledgement need not advance either the head or a cursor.
// Invalidate even for REPLACE, and even when an ID or revision is reused.
// This avoids keeping a second copy of every stroke just to compare at eviction.
const tables = ["surface_ink_heads", "surface_ink_cursors", "surface_ink_items"];
const owned = "kind IN ('notebook','whiteboard') AND version GLOB 'surface:*' AND body = x'01'";
export const surfaceDownloadMigration: Migration = {
  owner: "Surface",
  id: 701,
  statements: [
    ...tables.flatMap((table) =>
      ["INSERT", "UPDATE", "DELETE"].map((event) => {
        const pages = event === "UPDATE" ? "IN (OLD.page_id, NEW.page_id)" : "= " + (event === "INSERT" ? "NEW" : "OLD") + ".page_id";
        return `CREATE TRIGGER ${table}_release_${event} AFTER ${event} ON ${table} BEGIN
          UPDATE download_pages SET body = x'00' WHERE page_id ${pages} AND ${owned};
        END`;
      }),
    ),
    `CREATE TRIGGER surface_download_evict AFTER DELETE ON download_pages
      WHEN OLD.kind IN ('notebook','whiteboard') AND OLD.version GLOB 'surface:*' AND OLD.body = x'01'
        AND NOT EXISTS (SELECT 1 FROM surface_ink_ops WHERE page_id = OLD.page_id)
      BEGIN
        DELETE FROM surface_ink_items WHERE page_id = OLD.page_id;
        DELETE FROM surface_ink_cursors WHERE page_id = OLD.page_id;
        DELETE FROM surface_ink_heads WHERE page_id = OLD.page_id;
      END`,
  ],
};
