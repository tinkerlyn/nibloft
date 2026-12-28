CREATE TABLE `database_presentations` (
	`database_id` text PRIMARY KEY NOT NULL,
	`version` integer NOT NULL,
	`document` text,
	`changed_by` text,
	`changed_at` integer NOT NULL,
	FOREIGN KEY (`database_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`changed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
