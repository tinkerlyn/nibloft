CREATE TABLE `github_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`repository_id` integer NOT NULL,
	`name` text NOT NULL,
	`former_names` text DEFAULT '[]' NOT NULL,
	`default_branch` text NOT NULL,
	`private` integer NOT NULL,
	`titles` integer NOT NULL,
	`read_until` integer,
	`etag` text,
	`reading` text DEFAULT '{}' NOT NULL,
	`open_checked_at` integer,
	`asked_at` integer,
	`answered_at` integer,
	`problem` text,
	`failures` integer DEFAULT 0 NOT NULL,
	`paused_until` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `github_connections_repository_idx` ON `github_connections` (`workspace_id`,`repository_id`);--> statement-breakpoint
CREATE TABLE `github_items` (
	`connection_id` text NOT NULL,
	`number` integer NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`description` text NOT NULL,
	`open` integer NOT NULL,
	`reason` text,
	`draft` integer DEFAULT false NOT NULL,
	`branch` text,
	`base` text,
	`fork` integer DEFAULT false NOT NULL,
	`created_at` integer,
	`updated_at` integer NOT NULL,
	`closed_at` integer,
	`merged_at` integer,
	`seen_at` integer NOT NULL,
	`etag` text,
	PRIMARY KEY(`connection_id`, `number`),
	FOREIGN KEY (`connection_id`) REFERENCES `github_connections`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `github_items_open_idx` ON `github_items` (`connection_id`,`open`);--> statement-breakpoint
CREATE TABLE `github_tokens` (
	`connection_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token` text NOT NULL,
	`expires_at` integer,
	`warned_of` integer,
	FOREIGN KEY (`connection_id`) REFERENCES `github_connections`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `github_tokens_user_idx` ON `github_tokens` (`user_id`);