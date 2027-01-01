CREATE TABLE `external_links` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`url` text NOT NULL,
	`address` text NOT NULL,
	`title` text,
	`name` text,
	`provider` text,
	`kind` text,
	`state` text,
	`data` text,
	`checked_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `external_links_page_address` ON `external_links` (`page_id`,`address`);--> statement-breakpoint
CREATE INDEX `external_links_address` ON `external_links` (`address`);