import type { Migration } from "../../storage/migrations";

/**
 * Notebook and Whiteboard ink (docs/SURFACE_SYNC.md). Confirmed items mirror the server; pending operations are the
 * durable gesture journal. The local view is the confirmed items with the pending operations applied in order.
 */
export const surfaceInkMigration: Migration = {
  owner: "Surface",
  id: 700,
  statements: [
    `CREATE TABLE surface_ink_items (
      page_id TEXT NOT NULL,
      id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      type TEXT NOT NULL,
      ord TEXT NOT NULL,
      rev INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (page_id, id)
    ) STRICT`,
    `CREATE TABLE surface_ink_heads (
      page_id TEXT PRIMARY KEY,
      manifest TEXT NOT NULL,
      etag TEXT
    ) STRICT`,
    `CREATE TABLE surface_ink_cursors (
      page_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      incarnation TEXT NOT NULL,
      generation INTEGER NOT NULL,
      PRIMARY KEY (page_id, scope_id)
    ) STRICT`,
    `CREATE TABLE surface_ink_ops (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      op_id TEXT NOT NULL UNIQUE,
      page_id TEXT NOT NULL,
      mutations TEXT NOT NULL,
      frozen TEXT,
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'failed')),
      error TEXT,
      created_at INTEGER NOT NULL
    ) STRICT`,
    "CREATE INDEX surface_ink_ops_page ON surface_ink_ops(page_id, state, sequence)",
  ],
};

/** File (PDF) ink annotations (docs/READER.md, apps/server/src/mobile/annotations). */
export const fileInkMigration: Migration = {
  owner: "Annotations",
  id: 1400,
  statements: [
    `CREATE TABLE file_ink_annotations (
      page_id TEXT NOT NULL,
      id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (page_id, id)
    ) STRICT`,
    `CREATE TABLE file_ink_reads (
      page_id TEXT PRIMARY KEY,
      incarnation TEXT NOT NULL,
      cursor TEXT,
      file_id TEXT NOT NULL,
      file_sha256 TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE file_ink_commands (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      page_id TEXT NOT NULL,
      annotation_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('create', 'change', 'delete')),
      value TEXT,
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'failed')),
      error TEXT,
      created_at INTEGER NOT NULL
    ) STRICT`,
    "CREATE INDEX file_ink_commands_page ON file_ink_commands(page_id, state, sequence)",
  ],
};

export const pendingSurfaceInk = {
  owner: "Surface",
  query: "SELECT 1 FROM surface_ink_ops WHERE state = 'queued' LIMIT 1",
  salvage: [{ table: "surface_ink_ops", columns: ["op_id", "page_id", "mutations", "frozen", "state", "error", "created_at"] }],
};

export const pendingFileInk = {
  owner: "Annotations",
  query: "SELECT 1 FROM file_ink_commands WHERE state = 'queued' LIMIT 1",
  salvage: [{ table: "file_ink_commands", columns: ["id", "page_id", "annotation_id", "type", "value", "state", "error", "created_at"] }],
};
