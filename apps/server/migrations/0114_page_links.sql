CREATE TABLE `page_links` (
	`page_id` text NOT NULL,
	`target_id` text NOT NULL,
	`created_by` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`page_id`, `target_id`),
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`target_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "page_links_two_pages" CHECK("page_links"."page_id" <> "page_links"."target_id")
);
--> statement-breakpoint
CREATE INDEX `page_links_target` ON `page_links` (`target_id`);