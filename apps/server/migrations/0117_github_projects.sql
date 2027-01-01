CREATE TABLE `github_projects` (
	`connection_id` text NOT NULL,
	`project_id` text NOT NULL,
	`opened` text,
	`merged` text,
	`looked` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`connection_id`, `project_id`),
	FOREIGN KEY (`connection_id`) REFERENCES `github_connections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `github_projects_project_idx` ON `github_projects` (`project_id`);