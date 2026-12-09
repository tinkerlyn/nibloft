CREATE TABLE `file_page_bodies` (
	`page_id` text PRIMARY KEY NOT NULL,
	`attachment_id` text NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`attachment_id`) REFERENCES `attachments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `file_page_bodies_attachment_id_unique` ON `file_page_bodies` (`attachment_id`);--> statement-breakpoint
ALTER TABLE `pages` ADD `page_type` text;
--> statement-breakpoint
-- A File body belongs to a File page and to an attachment owned by that same page.
CREATE TRIGGER file_page_bodies_insert BEFORE INSERT ON file_page_bodies
WHEN (SELECT page_type FROM pages WHERE id = NEW.page_id AND kind IN ('page', 'row')) IS NOT 'file'
  OR (SELECT page_id FROM attachments WHERE id = NEW.attachment_id) IS NOT NEW.page_id
BEGIN
  SELECT RAISE(ABORT, 'invalid_file_page_body');
END;
--> statement-breakpoint
CREATE TRIGGER file_page_bodies_update BEFORE UPDATE ON file_page_bodies
BEGIN
  SELECT RAISE(ABORT, 'immutable_file_page_body');
END;
--> statement-breakpoint
CREATE TRIGGER file_page_attachment_owner BEFORE UPDATE OF page_id ON attachments
WHEN OLD.page_id IS NOT NEW.page_id AND EXISTS (SELECT 1 FROM file_page_bodies WHERE attachment_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable_file_page_attachment_owner');
END;
--> statement-breakpoint
CREATE TRIGGER page_type_immutable BEFORE UPDATE OF page_type, kind ON pages
WHEN OLD.page_type IS NOT NEW.page_type OR (OLD.page_type IS NOT NULL AND OLD.page_type <> 'document' AND OLD.kind IS NOT NEW.kind)
BEGIN
  SELECT RAISE(ABORT, 'page_type_immutable');
END;
--> statement-breakpoint
CREATE TRIGGER typed_page_insert BEFORE INSERT ON pages
WHEN NEW.page_type IS NOT NULL AND (
  NEW.kind NOT IN ('page', 'row') OR
  (NEW.page_type <> 'document' AND (NEW.content_state IS NOT NULL OR NEW.content_json IS NOT NULL OR NEW.template))
)
BEGIN
  SELECT RAISE(ABORT, 'unsupported_page_type');
END;
--> statement-breakpoint
-- `content_text` stays writable: a Notebook or Whiteboard keeps the plain text of its text items there, for search.
CREATE TRIGGER typed_page_content BEFORE UPDATE OF content_state, content_json, template ON pages
WHEN NEW.page_type <> 'document' AND (NEW.content_state IS NOT NULL OR NEW.content_json IS NOT NULL OR NEW.template)
BEGIN
  SELECT RAISE(ABORT, 'unsupported_page_type');
END;
--> statement-breakpoint
CREATE TRIGGER typed_page_child_insert BEFORE INSERT ON pages
WHEN EXISTS (SELECT 1 FROM pages WHERE id = NEW.parent_id AND page_type <> 'document')
BEGIN
  SELECT RAISE(ABORT, 'page_type_leaf');
END;
--> statement-breakpoint
CREATE TRIGGER typed_page_child_move BEFORE UPDATE OF parent_id ON pages
WHEN NEW.parent_id IS NOT OLD.parent_id AND EXISTS (SELECT 1 FROM pages WHERE id = NEW.parent_id AND page_type <> 'document')
BEGIN
  SELECT RAISE(ABORT, 'page_type_leaf');
END;
