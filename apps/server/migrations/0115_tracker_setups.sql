CREATE TABLE `tracker_setups` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` text NOT NULL,
	`kind` text NOT NULL,
	`answers` text NOT NULL,
	`locale` text NOT NULL,
	`steps` text NOT NULL,
	`failed` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `tracker_setups_workspace_idx` ON `tracker_setups` (`workspace_id`);