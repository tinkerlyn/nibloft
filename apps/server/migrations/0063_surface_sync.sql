CREATE TABLE `surface_create_keys` (
	`actor` text NOT NULL,
	`op_id` blob NOT NULL,
	`hash` blob NOT NULL,
	`page_id` text NOT NULL,
	PRIMARY KEY(`actor`, `op_id`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE UNIQUE INDEX `surface_create_keys_page_id_unique` ON `surface_create_keys` (`page_id`);--> statement-breakpoint
CREATE TABLE `surface_heads` (
	`pk` integer PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`page_type` text NOT NULL,
	`schema_version` integer DEFAULT 1 NOT NULL,
	`generation` integer DEFAULT 1 NOT NULL,
	`seq` integer DEFAULT 0 NOT NULL,
	`low_water` integer DEFAULT 0 NOT NULL,
	`live_scopes` integer DEFAULT 0 NOT NULL,
	`live_items` integer DEFAULT 0 NOT NULL,
	`retained_bytes` integer DEFAULT 0 NOT NULL,
	`retained_scopes` integer DEFAULT 0 NOT NULL,
	`issued_items` integer DEFAULT 0 NOT NULL,
	`issued_scopes` integer DEFAULT 0 NOT NULL,
	`receipt_count` integer DEFAULT 0 NOT NULL,
	`text_dirty` integer DEFAULT false NOT NULL,
	`text_indexed_at` integer,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "surface_heads_page_type" CHECK("surface_heads"."page_type" IN ('notebook', 'whiteboard')),
	CONSTRAINT "surface_heads_generation" CHECK("surface_heads"."generation" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "surface_heads_seq" CHECK("surface_heads"."seq" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "surface_heads_low_water" CHECK("surface_heads"."low_water" BETWEEN 0 AND "surface_heads"."seq")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `surface_heads_page_id_unique` ON `surface_heads` (`page_id`);--> statement-breakpoint
CREATE INDEX `surface_heads_dirty` ON `surface_heads` (`pk`) WHERE text_dirty = 1;--> statement-breakpoint
CREATE TABLE `surface_items` (
	`head` integer NOT NULL,
	`scope` integer NOT NULL,
	`id` blob NOT NULL,
	`type` text NOT NULL,
	`order_key` text NOT NULL,
	`rev` integer NOT NULL,
	`seq` integer NOT NULL,
	`payload` text,
	`data` blob,
	`min_x` integer,
	`min_y` integer,
	`max_x` integer,
	`max_y` integer,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`head`,`scope`) REFERENCES `surface_scopes`(`head`,`pk`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `surface_items_id` ON `surface_items` (`head`,`id`);--> statement-breakpoint
CREATE INDEX `surface_items_scope_seq` ON `surface_items` (`head`,`scope`,`seq`);--> statement-breakpoint
CREATE INDEX `surface_items_tombstones` ON `surface_items` (`deleted_at`) WHERE deleted_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX `surface_items_author` ON `surface_items` (`created_by`);--> statement-breakpoint
CREATE TABLE `surface_receipts` (
	`head` integer NOT NULL,
	`op_id` blob NOT NULL,
	`actor` text NOT NULL,
	`hash` blob NOT NULL,
	`seq` integer NOT NULL,
	`created_at` integer NOT NULL,
	`duplicate_count` integer,
	FOREIGN KEY (`head`) REFERENCES `surface_heads`(`pk`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `surface_receipts_op` ON `surface_receipts` (`head`,`op_id`);--> statement-breakpoint
CREATE INDEX `surface_receipts_age` ON `surface_receipts` (`created_at`);--> statement-breakpoint
CREATE INDEX `surface_receipts_head_age` ON `surface_receipts` (`head`,`created_at`);--> statement-breakpoint
CREATE TABLE `surface_retired_items` (
	`head` integer NOT NULL,
	`id` blob NOT NULL,
	PRIMARY KEY(`head`, `id`),
	FOREIGN KEY (`head`) REFERENCES `surface_heads`(`pk`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `surface_retired_scopes` (
	`head` integer NOT NULL,
	`id` text NOT NULL,
	PRIMARY KEY(`head`, `id`),
	FOREIGN KEY (`head`) REFERENCES `surface_heads`(`pk`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `surface_scopes` (
	`pk` integer PRIMARY KEY NOT NULL,
	`head` integer NOT NULL,
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`order_key` text NOT NULL,
	`height` real,
	`paper` text,
	`rev` integer NOT NULL,
	`seq` integer NOT NULL,
	`item_seq` integer DEFAULT 0 NOT NULL,
	`restored_seq` integer DEFAULT 0 NOT NULL,
	`live_items` integer DEFAULT 0 NOT NULL,
	`live_bytes` integer DEFAULT 0 NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`head`) REFERENCES `surface_heads`(`pk`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "surface_scopes_kind" CHECK("surface_scopes"."kind" IN ('sheet', 'board'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `surface_scopes_id` ON `surface_scopes` (`head`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `surface_scopes_head_pk` ON `surface_scopes` (`head`,`pk`);--> statement-breakpoint
CREATE INDEX `surface_scopes_tombstones` ON `surface_scopes` (`deleted_at`) WHERE deleted_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX `surface_scopes_author` ON `surface_scopes` (`created_by`);--> statement-breakpoint
CREATE TABLE `sync_instance` (
	`id` integer PRIMARY KEY NOT NULL,
	`incarnation` text NOT NULL,
	`rotate_on_start` integer DEFAULT false NOT NULL,
	`rotated_at` integer NOT NULL,
	CONSTRAINT "sync_instance_singleton" CHECK("sync_instance"."id" = 1)
);
--> statement-breakpoint
INSERT INTO sync_instance (id, incarnation, rotated_at)
VALUES (1, lower(hex(randomblob(16))), CAST(unixepoch('subsec') * 1000 AS INTEGER));
--> statement-breakpoint
CREATE TABLE `surface_retired_pages` (
	`id` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
-- Preserve identity across a permanent delete even for server-assigned IDs.
CREATE TRIGGER surface_retire_page_id BEFORE DELETE ON pages
WHEN OLD.page_type IN ('notebook', 'whiteboard')
  AND NOT EXISTS (SELECT 1 FROM surface_create_keys WHERE page_id = OLD.id)
BEGIN
  INSERT INTO surface_retired_pages (id) VALUES (OLD.id);
END;
--> statement-breakpoint
-- Offline reservations survive page deletion and protect every page creation path.
CREATE TRIGGER surface_reserved_page_id BEFORE INSERT ON pages
WHEN EXISTS (SELECT 1 FROM surface_create_keys WHERE page_id = NEW.id)
  OR EXISTS (SELECT 1 FROM surface_retired_pages WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'page_id_unavailable');
END;
--> statement-breakpoint
CREATE TRIGGER surface_head_matches_pageBEFORE INSERT ON surface_heads
WHEN NOT EXISTS (
  SELECT 1 FROM pages
  WHERE id = NEW.page_id AND kind IN ('page', 'row') AND page_type = NEW.page_type
)
BEGIN
  SELECT RAISE(ABORT, 'invalid_surface_head');
END;
--> statement-breakpoint

CREATE TRIGGER surface_forget_receipts AFTER UPDATE OF generation ON surface_heads
WHEN OLD.generation <> NEW.generation
BEGIN
  DELETE FROM surface_receipts WHERE head = NEW.pk;
  UPDATE surface_heads SET receipt_count = 0 WHERE pk = NEW.pk;
END;
--> statement-breakpoint

-- Detaching deleted accounts changes authenticated read metadata, not content revisions.
CREATE TRIGGER surface_scope_author_removed AFTER UPDATE OF created_by ON surface_scopes
WHEN OLD.created_by IS NOT NULL AND NEW.created_by IS NULL
BEGIN
  UPDATE surface_heads SET seq = seq + 1, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE pk = NEW.head;
  UPDATE surface_scopes SET seq = (SELECT seq FROM surface_heads WHERE pk = NEW.head) WHERE pk = NEW.pk;
END;
--> statement-breakpoint

CREATE TRIGGER surface_item_author_removed AFTER UPDATE OF created_by ON surface_items
WHEN OLD.created_by IS NOT NULL AND NEW.created_by IS NULL AND NEW.deleted_at IS NULL
BEGIN
  UPDATE surface_heads SET seq = seq + 1, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE pk = NEW.head;
  UPDATE surface_items SET seq = (SELECT seq FROM surface_heads WHERE pk = NEW.head)
  WHERE head = NEW.head AND id = NEW.id;
  UPDATE surface_scopes SET item_seq = (SELECT seq FROM surface_heads WHERE pk = NEW.head) WHERE pk = NEW.scope;
END;
--> statement-breakpoint

CREATE TRIGGER surface_page_reach_changed AFTER UPDATE OF deleted_at ON pages
WHEN (OLD.deleted_at IS NULL) <> (NEW.deleted_at IS NULL)
BEGIN
  UPDATE surface_heads SET generation = generation + 1, seq = seq + 1, low_water = seq + 1,
    updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
  WHERE page_id IN (
    WITH RECURSIVE affected(id) AS (
      SELECT NEW.id
      UNION
      SELECT p.id FROM pages p JOIN affected a ON p.parent_id = a.id
    )
    SELECT id FROM affected
  );
END;
