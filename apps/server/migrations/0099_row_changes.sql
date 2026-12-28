CREATE TABLE `row_change_starts` (
	`database_id` text PRIMARY KEY NOT NULL,
	`since` integer NOT NULL,
	FOREIGN KEY (`database_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `row_changes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`operation` blob NOT NULL,
	`kind` integer NOT NULL,
	`source` integer NOT NULL,
	`depth` integer NOT NULL,
	`cause` integer,
	`actor_id` text,
	`executor` text,
	`database_id` text NOT NULL,
	`row_id` text NOT NULL,
	`cells` text,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`row_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `row_changes_row` ON `row_changes` (`row_id`,`id`);--> statement-breakpoint
CREATE INDEX `row_changes_database` ON `row_changes` (`database_id`,`id`);--> statement-breakpoint
-- What was changed in the databases there already is known from now on. For one added later a trigger writes this line.
INSERT INTO `row_change_starts` (`database_id`, `since`) SELECT `id`, CAST(unixepoch('subsec') * 1000 AS INTEGER) FROM `pages` WHERE `kind` = 'database';
