CREATE TABLE `annotation_references` (
	`page_id` text NOT NULL,
	`position` integer NOT NULL,
	`attachment_id` text NOT NULL,
	`annotation_id` text,
	`block_id` text,
	`page` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`page_id`, `position`),
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `annotation_references_file_idx` ON `annotation_references` (`attachment_id`);--> statement-breakpoint
CREATE TABLE `annotation_references_stale` (
	`page_id` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `counters` (
	`name` text PRIMARY KEY NOT NULL,
	`value` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `file_annotations` (
	`id` text PRIMARY KEY NOT NULL,
	`attachment_id` text NOT NULL,
	`kind` text NOT NULL,
	`color` text NOT NULL,
	`page` integer NOT NULL,
	`anchor` text NOT NULL,
	`quote` text,
	`comment` text,
	`file_sha` text,
	`rev` integer DEFAULT 1 NOT NULL,
	`seq` integer NOT NULL,
	`created_by` text,
	`updated_by` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `file_annotations_page_idx` ON `file_annotations` (`attachment_id`,`page`);--> statement-breakpoint
CREATE INDEX `file_annotations_seq_idx` ON `file_annotations` (`attachment_id`,`seq`);--> statement-breakpoint
CREATE TABLE `reading_states` (
	`user_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`page` integer NOT NULL,
	`offset` real NOT NULL,
	`zoom` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`user_id`, `attachment_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `attachments` ADD `sha256` text;--> statement-breakpoint
ALTER TABLE `attachments` ADD `page_count` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `reader_settings` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- Search in annotations (their quote and comment), kept by triggers; deleted ones (tombstones) leave the index.
CREATE VIRTUAL TABLE `annotations_fts` USING fts5(annotation_id UNINDEXED, attachment_id UNINDEXED, body, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3');
--> statement-breakpoint
CREATE TRIGGER `annotations_fts_insert` AFTER INSERT ON `file_annotations` WHEN new.deleted_at IS NULL BEGIN
  INSERT INTO `annotations_fts` (annotation_id, attachment_id, body) VALUES (new.id, new.attachment_id, trim(coalesce(new.quote, '') || char(10) || coalesce(new.comment, '')));
END;
--> statement-breakpoint
CREATE TRIGGER `annotations_fts_update` AFTER UPDATE OF quote, comment, deleted_at ON `file_annotations` BEGIN
  DELETE FROM `annotations_fts` WHERE annotation_id = old.id;
  INSERT INTO `annotations_fts` (annotation_id, attachment_id, body)
    SELECT new.id, new.attachment_id, trim(coalesce(new.quote, '') || char(10) || coalesce(new.comment, '')) WHERE new.deleted_at IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER `annotations_fts_delete` AFTER DELETE ON `file_annotations` BEGIN
  DELETE FROM `annotations_fts` WHERE annotation_id = old.id;
END;
--> statement-breakpoint
-- Pages whose quotes of files (fileQuote blocks) must be read again: every way of changing content is caught.
CREATE TRIGGER `annotation_references_stale_insert` AFTER INSERT ON `pages` WHEN instr(coalesce(new.content_json, ''), '"fileQuote"') > 0 BEGIN
  INSERT OR IGNORE INTO `annotation_references_stale` (page_id) VALUES (new.id);
END;
--> statement-breakpoint
CREATE TRIGGER `annotation_references_stale_update` AFTER UPDATE OF content_json ON `pages`
  WHEN instr(coalesce(new.content_json, ''), '"fileQuote"') > 0 OR instr(coalesce(old.content_json, ''), '"fileQuote"') > 0 BEGIN
  INSERT OR IGNORE INTO `annotation_references_stale` (page_id) VALUES (new.id);
END;
--> statement-breakpoint
CREATE TRIGGER `annotation_references_stale_delete` AFTER DELETE ON `pages` BEGIN
  DELETE FROM `annotation_references_stale` WHERE page_id = old.id;
END;
