import type { Migration } from "../../storage/migrations";

/**
 * Files added to a database's file cell on this iPad. A row keeps the chosen file's bytes in the replica's file store
 * until the server has the attachment and the cell edit that names it has left the outbox.
 *
 * - `start_request` and `finalize_request` are the UUIDv7 request IDs of the device upload routes. They are written
 *   with the row, before anything is sent, so a retry after a lost reply is recognised by the server as the same upload.
 * - `stage_id` is the server's upload stage, kept so an interrupted upload resumes at the server's offset.
 * - `attachment_id` is the reserved attachment ID from private finalization.
 * - `command_id` is the queued `row.setCells` that adds the attachment to the cell. It is set in the transaction that
 *   queues the edit, at most once (UNIQUE, and only while it is NULL), so the attachment reaches the cell exactly once.
 *   When the edit leaves the outbox (accepted and settled, or discarded) the row goes with it and the bytes are released.
 * - `failure` holds a refusal for Changes not sent. A refused file never reaches the cell.
 */
export const fileCellUploadMigration: Migration = {
  owner: "D02",
  id: 503,
  statements: [
    `CREATE TABLE database_file_uploads (
      id TEXT PRIMARY KEY,
      selection TEXT NOT NULL,
      database_id TEXT NOT NULL,
      row_id TEXT NOT NULL,
      property_id TEXT NOT NULL,
      row_title TEXT NOT NULL,
      property_name TEXT NOT NULL,
      hash TEXT NOT NULL,
      size INTEGER NOT NULL CHECK (size > 0),
      filename TEXT NOT NULL,
      media_type TEXT NOT NULL,
      start_request TEXT NOT NULL,
      finalize_request TEXT NOT NULL,
      stage_id TEXT,
      attachment_id TEXT,
      command_id TEXT UNIQUE REFERENCES sync_outbox(id) ON DELETE CASCADE,
      failure TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0
    ) STRICT`,
    "CREATE INDEX database_file_upload_cells ON database_file_uploads(database_id, row_id, property_id)",
    `CREATE TRIGGER release_database_file_upload AFTER DELETE ON database_file_uploads BEGIN
      DELETE FROM replica_blob_holds WHERE hash = OLD.hash AND holder_kind = 'upload'
        AND holder_id = OLD.id AND reason = 'pending_upload';
      DELETE FROM replica_blob_owners WHERE hash = OLD.hash AND owner = 'file-cell:' || OLD.id;
      INSERT OR IGNORE INTO sync_file_purges VALUES ('blob', OLD.hash);
    END`,
  ],
};
