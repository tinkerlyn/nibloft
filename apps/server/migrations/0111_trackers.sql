CREATE TABLE `tracker_databases` (
	`database_id` text PRIMARY KEY NOT NULL,
	`tracker_id` text NOT NULL,
	`part` text NOT NULL,
	`ended` text DEFAULT '{}' NOT NULL,
	FOREIGN KEY (`database_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tracker_id`) REFERENCES `trackers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tracker_databases_part_idx` ON `tracker_databases` (`tracker_id`,`part`);--> statement-breakpoint
CREATE TABLE `trackers` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `trackers_workspace_idx` ON `trackers` (`workspace_id`);