import type { Migration } from "../storage/migrations";

/**
 * Pictures and files of comments, kept on this iPad once they were seen here.
 *
 * - A row is one copy of a file: `width` 0 is the file itself, any other the server's smaller copy of a picture. The bytes are
 *   a replica original owned by `comment-file:<id>:<width>`.
 * - A copy is only kept for as long as this iPad has the comment: it goes with the page's comments (loss of access, sign-in as
 *   somebody else, clean-up), and with the comment (`replaceCommentPage`).
 *
 * The comments that an older version of the app has kept lack what it didn't know, such as reactions. A sequence that no
 * server gives has them read again, and until then they are shown as they are.
 */
export const commentFilesMigration: Migration = {
  owner: "D02",
  id: 514,
  statements: [
    `CREATE TABLE comment_files (
      id TEXT NOT NULL,
      width INTEGER NOT NULL CHECK (width >= 0),
      page_id TEXT NOT NULL REFERENCES personal_comment_pages(page_id) ON DELETE CASCADE,
      hash TEXT NOT NULL,
      size INTEGER NOT NULL,
      media_type TEXT NOT NULL,
      used_at INTEGER NOT NULL,
      PRIMARY KEY (id, width)
    ) STRICT, WITHOUT ROWID`,
    "CREATE INDEX comment_files_page ON comment_files(page_id)",
    `CREATE TRIGGER release_comment_file AFTER DELETE ON comment_files BEGIN
      DELETE FROM replica_blob_owners WHERE hash = OLD.hash AND owner = 'comment-file:' || OLD.id || ':' || OLD.width;
      INSERT OR IGNORE INTO sync_file_purges VALUES ('blob', OLD.hash);
    END`,
    `CREATE TRIGGER comment_files_unread AFTER UPDATE ON personal_comment_pages WHEN NEW.sequence IS NULL BEGIN
      DELETE FROM comment_files WHERE page_id = NEW.page_id;
    END`,
    "UPDATE personal_comment_pages SET sequence = 'AAAAAAAAAAAAAAAAAAAAAA' WHERE sequence IS NOT NULL",
  ],
};

/**
 * Pictures and files of comments that are written on this iPad, until their comment has arrived.
 *
 * - `id` is the file's id on the server too. This iPad works it out from `key` (`commentFileIdOf`), so that the comment can say
 *   where its files go before any of them is sent.
 * - `command_id` is the comment's command in the outbox. It goes with it: sent, changed or put aside, the files are the
 *   comment's. Without one, the file is in a comment that is still being written, which nothing keeps when the app ends.
 * - `uploaded`: it waits on the server, which lets it do so for a day. `missed` counts how often it waited in vain and is sent again.
 * - The requests are kept before anything is sent, so that an answer that was lost is given again (as in `database_file_uploads`).
 *
 * When the comment has arrived with the file, its bytes stay as the copy of the file (`comment_files`).
 */
export const commentUploadsMigration: Migration = {
  owner: "D02",
  id: 515,
  statements: [
    `CREATE TABLE comment_uploads (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL,
      page_id TEXT NOT NULL,
      command_id TEXT REFERENCES sync_outbox(id) ON DELETE CASCADE,
      hash TEXT NOT NULL,
      size INTEGER NOT NULL CHECK (size > 0),
      filename TEXT NOT NULL,
      media_type TEXT NOT NULL,
      width INTEGER,
      height INTEGER,
      start_request TEXT NOT NULL,
      finalize_request TEXT NOT NULL,
      stage_id TEXT,
      uploaded INTEGER NOT NULL DEFAULT 0 CHECK (uploaded IN (0, 1)),
      missed INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT`,
    "CREATE INDEX comment_uploads_command ON comment_uploads(command_id)",
    "CREATE INDEX comment_uploads_page ON comment_uploads(page_id)",
    `CREATE TRIGGER release_comment_upload AFTER DELETE ON comment_uploads BEGIN
      INSERT OR IGNORE INTO comment_files (id, width, page_id, hash, size, media_type, used_at)
        SELECT OLD.id, 0, t.page_id, OLD.hash, OLD.size, OLD.media_type, unixepoch() * 1000
        FROM personal_comment_threads t, json_each(t.thread, '$.comments') c, json_each(c.value, '$.files') f
        WHERE t.page_id = OLD.page_id AND f.value ->> 'id' = OLD.id LIMIT 1;
      INSERT OR IGNORE INTO replica_blob_owners (hash, owner)
        SELECT hash, 'comment-file:' || id || ':0' FROM comment_files WHERE id = OLD.id AND width = 0 AND hash = OLD.hash;
      DELETE FROM replica_blob_holds WHERE hash = OLD.hash AND holder_kind = 'upload'
        AND holder_id = OLD.id AND reason = 'pending_upload';
      DELETE FROM replica_blob_owners WHERE hash = OLD.hash AND owner = 'comment-upload:' || OLD.id;
      INSERT OR IGNORE INTO sync_file_purges VALUES ('blob', OLD.hash);
    END`,
    // Where somebody may not read any more, what they were about to add goes too.
    `CREATE TRIGGER comment_uploads_unread AFTER UPDATE ON personal_comment_pages WHEN NEW.unavailable = 1 BEGIN
      DELETE FROM comment_uploads WHERE page_id = NEW.page_id AND command_id IS NULL;
    END`,
    `CREATE TRIGGER comment_uploads_gone AFTER DELETE ON personal_comment_pages BEGIN
      DELETE FROM comment_uploads WHERE page_id = OLD.page_id AND command_id IS NULL;
    END`,
  ],
};
