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
