CREATE TABLE `notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`page_id` text NOT NULL,
	`actor_id` text,
	`content` text NOT NULL,
	`group_key` text NOT NULL,
	`created_at` integer NOT NULL,
	`ready_at` integer NOT NULL,
	`delivered_at` integer,
	`read_at` integer,
	`later_until` integer,
	`done_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notifications_waiting` ON `notifications` (`user_id`,`group_key`) WHERE "notifications"."delivered_at" IS NULL;--> statement-breakpoint
CREATE INDEX `notifications_ready` ON `notifications` (`ready_at`) WHERE "notifications"."delivered_at" IS NULL;--> statement-breakpoint
CREATE INDEX `notifications_user` ON `notifications` (`user_id`,`delivered_at`);--> statement-breakpoint
CREATE INDEX `notifications_page` ON `notifications` (`page_id`);--> statement-breakpoint
CREATE TABLE `page_watches` (
	`page_id` text NOT NULL,
	`user_id` text NOT NULL,
	`watching` integer NOT NULL,
	`reason` text NOT NULL,
	`at` integer NOT NULL,
	PRIMARY KEY(`page_id`, `user_id`),
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `page_watches_user` ON `page_watches` (`user_id`);--> statement-breakpoint
ALTER TABLE `comment_notifications` ADD `later_until` integer;--> statement-breakpoint
ALTER TABLE `page_mentions` ADD `later_until` integer;--> statement-breakpoint
ALTER TABLE `reminders` ADD `later_until` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `watch_prefs` text DEFAULT '{}' NOT NULL;