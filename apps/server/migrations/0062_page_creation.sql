CREATE TABLE `page_creation_keys` (
	`user_id` text NOT NULL,
	`key` text NOT NULL,
	`fingerprint` text NOT NULL,
	`page_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`user_id`, `key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_creation_keys_created_idx` ON `page_creation_keys` (`created_at`);--> statement-breakpoint
CREATE TABLE `row_creation_events` (
	`row_id` text PRIMARY KEY NOT NULL,
	`database_id` text NOT NULL,
	`automation_ids` text NOT NULL,
	FOREIGN KEY (`row_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`database_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
