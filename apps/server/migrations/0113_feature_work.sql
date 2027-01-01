CREATE TABLE `feature_timers` (
	`workspace_id` text NOT NULL,
	`timer` text NOT NULL,
	`next_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `timer`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `event_deliveries` ADD `space` text;--> statement-breakpoint
CREATE INDEX `event_deliveries_space` ON `event_deliveries` (`handler`,`space`,`next_at`) WHERE "event_deliveries"."state" = 'waiting' AND "event_deliveries"."space" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `events` ADD `workspace_id` text REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade;--> statement-breakpoint
CREATE INDEX `events_workspace` ON `events` (`workspace_id`) WHERE "events"."workspace_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `feature_notice_prefs` text DEFAULT '{}' NOT NULL;