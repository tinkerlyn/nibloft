import type { Migration } from "../../storage";

export const personalMigration: Migration = {
  owner: "Personal",
  id: 1200,
  statements: [
    `CREATE TABLE personal_sync (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      session TEXT NOT NULL,
      cursor TEXT NOT NULL,
      limited TEXT NOT NULL
    ) STRICT`,
    `CREATE TABLE personal_frames (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      frame TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) STRICT`,
    "CREATE INDEX personal_frames_page ON personal_frames(page_id, kind)",
    `CREATE TABLE personal_comment_pages (
      page_id TEXT PRIMARY KEY,
      retained INTEGER NOT NULL DEFAULT 0 CHECK (retained IN (0, 1)),
      unavailable INTEGER NOT NULL DEFAULT 0 CHECK (unavailable IN (0, 1)),
      sequence TEXT,
      session TEXT,
      generation TEXT
    ) STRICT`,
    `CREATE TABLE personal_comment_threads (
      page_id TEXT NOT NULL REFERENCES personal_comment_pages(page_id) ON DELETE CASCADE,
      id TEXT NOT NULL,
      thread TEXT NOT NULL,
      PRIMARY KEY (page_id, id)
    ) STRICT`,
    "CREATE INDEX sync_outbox_personal_page ON sync_outbox(json_extract(effect, '$.personal.pageId'))",
  ],
};
