CREATE TABLE `access_columns` (
	`database_id` text PRIMARY KEY NOT NULL,
	`property_id` text NOT NULL,
	`scope_database_id` text NOT NULL,
	FOREIGN KEY (`database_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `database_properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`scope_database_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `access_columns_property_id_unique` ON `access_columns` (`property_id`);--> statement-breakpoint
CREATE TABLE `row_scope_past` (
	`row_id` text NOT NULL,
	`until` integer NOT NULL,
	`since` integer NOT NULL,
	`scope_row_id` text NOT NULL,
	PRIMARY KEY(`row_id`, `until`),
	FOREIGN KEY (`row_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `row_scopes` (
	`row_id` text PRIMARY KEY NOT NULL,
	`database_id` text NOT NULL,
	`scope_row_id` text NOT NULL,
	`scope_database_id` text NOT NULL,
	`since` integer NOT NULL,
	FOREIGN KEY (`row_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX `row_scopes_scope_idx` ON `row_scopes` (`scope_row_id`,`database_id`);
--> statement-breakpoint
-- What row_scopes must hold: the rows whose access column names exactly one row. The only definition of it.
CREATE VIEW row_scope_source AS
  SELECT p.id AS row_id, p.parent_id AS database_id,
    json_extract(p.props, '$."' || a.property_id || '"[0]') AS scope_row_id, a.scope_database_id
  FROM pages p JOIN access_columns a ON a.database_id = p.parent_id
  WHERE p.kind = 'row'
    AND json_type(p.props, '$."' || a.property_id || '"') = 'array'
    AND json_array_length(p.props, '$."' || a.property_id || '"') = 1
    AND json_type(p.props, '$."' || a.property_id || '"[0]') = 'text';
--> statement-breakpoint
-- What is shared itself (the view of 0087), and the rows reached through their access column: with the role somebody has on
-- the row it points to by a share of that row, not of its database or a page above. At most editor, and viewer on a row
-- template. Nothing through a row that is a template, elsewhere than the column says, in another space or in the trash.
CREATE VIEW effective_page_access AS
  SELECT page_id, user_id, role, local_only FROM effective_page_permissions
  UNION ALL
  SELECT s.row_id, g.user_id, CASE WHEN i.template = 1 THEN 'viewer' WHEN g.role = 'full' THEN 'editor' ELSE g.role END, g.local_only
  FROM row_scopes s
  JOIN effective_page_permissions g ON g.page_id = s.scope_row_id
  JOIN pages t ON t.id = s.scope_row_id AND t.kind = 'row' AND t.template = 0 AND t.deleted_at IS NULL AND t.parent_id = s.scope_database_id
  JOIN pages d ON d.id = s.scope_database_id AND d.kind = 'database' AND d.deleted_at IS NULL
  JOIN pages i ON i.id = s.row_id AND i.parent_id = s.database_id AND i.workspace_id = t.workspace_id
  WHERE NOT EXISTS (
    WITH RECURSIVE above(parent_id, deleted_at, depth) AS (
      SELECT x.parent_id, x.deleted_at, 0 FROM pages x WHERE x.id = d.parent_id
      UNION ALL
      SELECT p.parent_id, p.deleted_at, above.depth + 1 FROM above JOIN pages p ON p.id = above.parent_id WHERE above.depth < 1000
    )
    SELECT 1 FROM above WHERE deleted_at IS NOT NULL
  );
--> statement-breakpoint
-- The triggers are the ones of src/db/row-scopes.ts, which puts them back should they ever be lost.
CREATE TRIGGER row_scope_pages_insert AFTER INSERT ON pages
WHEN NEW.kind = 'row' AND EXISTS (SELECT 1 FROM access_columns WHERE database_id = NEW.parent_id)
BEGIN
  INSERT INTO row_scopes (row_id, database_id, scope_row_id, scope_database_id, since)
  SELECT row_id, database_id, scope_row_id, scope_database_id, 0 FROM row_scope_source WHERE row_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER row_scope_pages_update AFTER UPDATE OF props, parent_id, kind ON pages
WHEN EXISTS (SELECT 1 FROM access_columns WHERE database_id IN (OLD.parent_id, NEW.parent_id))
BEGIN
  DELETE FROM row_scopes WHERE row_id = NEW.id AND NOT EXISTS (
    SELECT 1 FROM row_scope_source s WHERE s.row_id = NEW.id AND s.database_id = row_scopes.database_id
      AND s.scope_row_id = row_scopes.scope_row_id AND s.scope_database_id = row_scopes.scope_database_id
  );
  INSERT INTO row_scopes (row_id, database_id, scope_row_id, scope_database_id, since)
  SELECT s.row_id, s.database_id, s.scope_row_id, s.scope_database_id,
    max(CAST(unixepoch('subsec') * 1000 AS integer), coalesce((SELECT max(until) FROM row_scope_past WHERE row_id = s.row_id), 0) + (changes() = 0))
  FROM row_scope_source s WHERE s.row_id = NEW.id AND NOT EXISTS (SELECT 1 FROM row_scopes x WHERE x.row_id = s.row_id);
END;
--> statement-breakpoint
CREATE TRIGGER row_scope_left AFTER DELETE ON row_scopes
WHEN EXISTS (SELECT 1 FROM pages WHERE id = OLD.row_id)
BEGIN
  INSERT INTO row_scope_past (row_id, until, since, scope_row_id)
  VALUES (OLD.row_id, max(CAST(unixepoch('subsec') * 1000 AS integer), OLD.since + 1, coalesce((SELECT max(until) FROM row_scope_past WHERE row_id = OLD.row_id), 0) + 1), OLD.since, OLD.scope_row_id);
END;
--> statement-breakpoint
CREATE TRIGGER row_scope_column_insert AFTER INSERT ON access_columns
BEGIN
  DELETE FROM row_scopes WHERE database_id = NEW.database_id;
  INSERT INTO row_scopes (row_id, database_id, scope_row_id, scope_database_id, since)
  SELECT s.row_id, s.database_id, s.scope_row_id, s.scope_database_id, max(CAST(unixepoch('subsec') * 1000 AS integer), coalesce((SELECT max(until) FROM row_scope_past WHERE row_id = s.row_id), 0) + 1)
  FROM row_scope_source s WHERE s.database_id = NEW.database_id;
END;
--> statement-breakpoint
CREATE TRIGGER row_scope_column_update BEFORE UPDATE ON access_columns
BEGIN
  SELECT RAISE(ABORT, 'remove the access column and add the other one');
END;
--> statement-breakpoint
CREATE TRIGGER row_scope_column_delete AFTER DELETE ON access_columns
BEGIN
  DELETE FROM row_scopes WHERE database_id = OLD.database_id;
END;
