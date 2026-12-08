-- The search indexes (pages_fts, attachments_fts, annotations_fts) were kept up to date with
-- `DELETE FROM x_fts WHERE page_id = old.id`: an UNINDEXED column, so every save, rename or re-indexed row read the
-- whole index. Each indexed item now gets the number of its line in the index (its FTS rowid) in a small table of its
-- own, and the triggers find that line by number. The number is an INTEGER PRIMARY KEY we hand out, never the
-- implicit rowid of pages (text ids), which VACUUM may renumber.
-- The triggers write the index the same way for an insert and an update (remove the item's line if any, write it
-- again), so an index that had drifted mends itself on the next change. The number is added with NOT EXISTS rather
-- than INSERT OR IGNORE: in a trigger, an OR REPLACE (or OR ABORT…) of the statement that fired it would win.
DROP TRIGGER `pages_fts_insert`;--> statement-breakpoint
DROP TRIGGER `pages_fts_update`;--> statement-breakpoint
DROP TRIGGER `pages_fts_delete`;--> statement-breakpoint
DROP TABLE `pages_fts`;--> statement-breakpoint
CREATE TABLE `search_page_rowids` (
	`fts_rowid` integer PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL UNIQUE
);
--> statement-breakpoint
INSERT INTO `search_page_rowids` (page_id) SELECT id FROM `pages`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `pages_fts` USING fts5(page_id UNINDEXED, title, body, cells, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
--> statement-breakpoint
INSERT INTO `pages_fts` (rowid, page_id, title, body, cells)
  SELECT r.fts_rowid, p.id, p.title, coalesce(p.content_text, ''), coalesce(p.cells_text, '') FROM `pages` p JOIN `search_page_rowids` r ON r.page_id = p.id;
--> statement-breakpoint
CREATE TRIGGER `pages_fts_insert` AFTER INSERT ON `pages` BEGIN
  INSERT INTO `search_page_rowids` (page_id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM `search_page_rowids` WHERE page_id = new.id);
  DELETE FROM `pages_fts` WHERE rowid = (SELECT fts_rowid FROM `search_page_rowids` WHERE page_id = new.id);
  INSERT INTO `pages_fts` (rowid, page_id, title, body, cells)
    SELECT fts_rowid, new.id, new.title, coalesce(new.content_text, ''), coalesce(new.cells_text, '') FROM `search_page_rowids` WHERE page_id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER `pages_fts_update` AFTER UPDATE OF title, content_text, cells_text ON `pages` BEGIN
  INSERT INTO `search_page_rowids` (page_id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM `search_page_rowids` WHERE page_id = new.id);
  DELETE FROM `pages_fts` WHERE rowid = (SELECT fts_rowid FROM `search_page_rowids` WHERE page_id = new.id);
  INSERT INTO `pages_fts` (rowid, page_id, title, body, cells)
    SELECT fts_rowid, new.id, new.title, coalesce(new.content_text, ''), coalesce(new.cells_text, '') FROM `search_page_rowids` WHERE page_id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER `pages_fts_delete` AFTER DELETE ON `pages` BEGIN
  DELETE FROM `pages_fts` WHERE rowid = (SELECT fts_rowid FROM `search_page_rowids` WHERE page_id = old.id);
  DELETE FROM `search_page_rowids` WHERE page_id = old.id;
  DELETE FROM `search_stale` WHERE page_id = old.id;
END;
--> statement-breakpoint
-- Attached files: the same, by attachment.
DROP TRIGGER `attachments_fts_insert`;--> statement-breakpoint
DROP TRIGGER `attachments_fts_update`;--> statement-breakpoint
DROP TRIGGER `attachments_fts_delete`;--> statement-breakpoint
DROP TABLE `attachments_fts`;--> statement-breakpoint
CREATE TABLE `search_attachment_rowids` (
	`fts_rowid` integer PRIMARY KEY NOT NULL,
	`attachment_id` text NOT NULL UNIQUE
);
--> statement-breakpoint
INSERT INTO `search_attachment_rowids` (attachment_id) SELECT id FROM `attachments`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `attachments_fts` USING fts5(attachment_id UNINDEXED, page_id UNINDEXED, filename, body, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
--> statement-breakpoint
INSERT INTO `attachments_fts` (rowid, attachment_id, page_id, filename, body)
  SELECT r.fts_rowid, a.id, a.page_id, a.filename, coalesce(a.text, '') FROM `attachments` a JOIN `search_attachment_rowids` r ON r.attachment_id = a.id;
--> statement-breakpoint
CREATE TRIGGER `attachments_fts_insert` AFTER INSERT ON `attachments` BEGIN
  INSERT INTO `search_attachment_rowids` (attachment_id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM `search_attachment_rowids` WHERE attachment_id = new.id);
  DELETE FROM `attachments_fts` WHERE rowid = (SELECT fts_rowid FROM `search_attachment_rowids` WHERE attachment_id = new.id);
  INSERT INTO `attachments_fts` (rowid, attachment_id, page_id, filename, body)
    SELECT fts_rowid, new.id, new.page_id, new.filename, coalesce(new.text, '') FROM `search_attachment_rowids` WHERE attachment_id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER `attachments_fts_update` AFTER UPDATE OF filename, text, page_id ON `attachments` BEGIN
  INSERT INTO `search_attachment_rowids` (attachment_id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM `search_attachment_rowids` WHERE attachment_id = new.id);
  DELETE FROM `attachments_fts` WHERE rowid = (SELECT fts_rowid FROM `search_attachment_rowids` WHERE attachment_id = new.id);
  INSERT INTO `attachments_fts` (rowid, attachment_id, page_id, filename, body)
    SELECT fts_rowid, new.id, new.page_id, new.filename, coalesce(new.text, '') FROM `search_attachment_rowids` WHERE attachment_id = new.id;
END;
--> statement-breakpoint
CREATE TRIGGER `attachments_fts_delete` AFTER DELETE ON `attachments` BEGIN
  DELETE FROM `attachments_fts` WHERE rowid = (SELECT fts_rowid FROM `search_attachment_rowids` WHERE attachment_id = old.id);
  DELETE FROM `search_attachment_rowids` WHERE attachment_id = old.id;
END;
--> statement-breakpoint
-- Annotations: the same, by annotation; deleted ones (tombstones) keep their number but leave the index.
DROP TRIGGER `annotations_fts_insert`;--> statement-breakpoint
DROP TRIGGER `annotations_fts_update`;--> statement-breakpoint
DROP TRIGGER `annotations_fts_delete`;--> statement-breakpoint
DROP TABLE `annotations_fts`;--> statement-breakpoint
CREATE TABLE `search_annotation_rowids` (
	`fts_rowid` integer PRIMARY KEY NOT NULL,
	`annotation_id` text NOT NULL UNIQUE
);
--> statement-breakpoint
INSERT INTO `search_annotation_rowids` (annotation_id) SELECT id FROM `file_annotations`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `annotations_fts` USING fts5(annotation_id UNINDEXED, attachment_id UNINDEXED, body, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
--> statement-breakpoint
INSERT INTO `annotations_fts` (rowid, annotation_id, attachment_id, body)
  SELECT r.fts_rowid, n.id, n.attachment_id, trim(coalesce(n.quote, '') || char(10) || coalesce(n.comment, ''))
    FROM `file_annotations` n JOIN `search_annotation_rowids` r ON r.annotation_id = n.id WHERE n.deleted_at IS NULL;
--> statement-breakpoint
CREATE TRIGGER `annotations_fts_insert` AFTER INSERT ON `file_annotations` BEGIN
  INSERT INTO `search_annotation_rowids` (annotation_id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM `search_annotation_rowids` WHERE annotation_id = new.id);
  DELETE FROM `annotations_fts` WHERE rowid = (SELECT fts_rowid FROM `search_annotation_rowids` WHERE annotation_id = new.id);
  INSERT INTO `annotations_fts` (rowid, annotation_id, attachment_id, body)
    SELECT fts_rowid, new.id, new.attachment_id, trim(coalesce(new.quote, '') || char(10) || coalesce(new.comment, ''))
      FROM `search_annotation_rowids` WHERE annotation_id = new.id AND new.deleted_at IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `annotations_fts_update` AFTER UPDATE OF quote, comment, deleted_at ON `file_annotations` BEGIN
  INSERT INTO `search_annotation_rowids` (annotation_id) SELECT new.id WHERE NOT EXISTS (SELECT 1 FROM `search_annotation_rowids` WHERE annotation_id = new.id);
  DELETE FROM `annotations_fts` WHERE rowid = (SELECT fts_rowid FROM `search_annotation_rowids` WHERE annotation_id = new.id);
  INSERT INTO `annotations_fts` (rowid, annotation_id, attachment_id, body)
    SELECT fts_rowid, new.id, new.attachment_id, trim(coalesce(new.quote, '') || char(10) || coalesce(new.comment, ''))
      FROM `search_annotation_rowids` WHERE annotation_id = new.id AND new.deleted_at IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `annotations_fts_delete` AFTER DELETE ON `file_annotations` BEGIN
  DELETE FROM `annotations_fts` WHERE rowid = (SELECT fts_rowid FROM `search_annotation_rowids` WHERE annotation_id = old.id);
  DELETE FROM `search_annotation_rowids` WHERE annotation_id = old.id;
END;
