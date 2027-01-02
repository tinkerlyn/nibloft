CREATE TABLE `row_task_lists` (
	`database_id` text PRIMARY KEY NOT NULL,
	`columns` text NOT NULL,
	FOREIGN KEY (`database_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `row_tasks` (
	`row_id` text NOT NULL,
	`user_id` text NOT NULL,
	`done` integer NOT NULL,
	`due` text,
	`done_at` integer,
	PRIMARY KEY(`row_id`, `user_id`),
	FOREIGN KEY (`row_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `row_tasks_user_idx` ON `row_tasks` (`user_id`,`done`,`done_at`);--> statement-breakpoint
CREATE TABLE `row_tasks_stale` (
	`page_id` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
-- Rows of task lists to read again, whatever wrote them (web, API, iPad, imports, automations, many at once).
CREATE TRIGGER `row_tasks_stale_row_insert` AFTER INSERT ON `pages`
WHEN new.kind = 'row' AND EXISTS (SELECT 1 FROM row_task_lists WHERE database_id = new.parent_id)
BEGIN
  INSERT OR IGNORE INTO `row_tasks_stale` (page_id) VALUES (new.id);
END;
--> statement-breakpoint
CREATE TRIGGER `row_tasks_stale_row_update` AFTER UPDATE OF props, parent_id, kind, template ON `pages`
WHEN EXISTS (SELECT 1 FROM row_task_lists WHERE database_id IN (old.parent_id, new.parent_id))
BEGIN
  INSERT OR IGNORE INTO `row_tasks_stale` (page_id) VALUES (new.id);
END;
--> statement-breakpoint
-- Databases whose task list may have begun, changed or ended: a column says by its meaning that it is one of the three.
CREATE TRIGGER `row_tasks_stale_column_insert` AFTER INSERT ON `database_properties`
WHEN instr(new.config, '"task.') > 0
BEGIN
  INSERT OR IGNORE INTO `row_tasks_stale` (page_id) VALUES (new.database_id);
END;
--> statement-breakpoint
CREATE TRIGGER `row_tasks_stale_column_update` AFTER UPDATE OF type, config ON `database_properties`
WHEN instr(old.config, '"task.') > 0 OR instr(new.config, '"task.') > 0
BEGIN
  INSERT OR IGNORE INTO `row_tasks_stale` (page_id) VALUES (new.database_id);
END;
--> statement-breakpoint
CREATE TRIGGER `row_tasks_stale_column_delete` AFTER DELETE ON `database_properties`
WHEN instr(old.config, '"task.') > 0
BEGIN
  INSERT OR IGNORE INTO `row_tasks_stale` (page_id) VALUES (old.database_id);
END;
--> statement-breakpoint
-- The task lists there are already are read once, in the background of the first start or when somebody opens Tasks.
INSERT INTO `row_tasks_stale` (page_id) SELECT DISTINCT database_id FROM `database_properties` WHERE instr(config, '"task.') > 0;
