CREATE TABLE `comment_links` (
	`comment_id` text NOT NULL,
	`target_id` text NOT NULL,
	PRIMARY KEY(`comment_id`, `target_id`),
	FOREIGN KEY (`comment_id`) REFERENCES `comments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `comment_links_target_idx` ON `comment_links` (`target_id`);--> statement-breakpoint
ALTER TABLE `comments` ADD `format` text DEFAULT 'plain' NOT NULL;