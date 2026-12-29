CREATE TABLE `event_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` integer NOT NULL,
	`handler` text NOT NULL,
	`stream` text NOT NULL,
	`outside` integer NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`next_at` integer NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`decision` text NOT NULL,
	`columns` text,
	`effects` text DEFAULT '[]' NOT NULL,
	`error` text,
	`finished_at` integer,
	FOREIGN KEY (`event_id`) REFERENCES `events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `event_deliveries_event` ON `event_deliveries` (`event_id`,`handler`);--> statement-breakpoint
CREATE INDEX `event_deliveries_due` ON `event_deliveries` (`handler`,`next_at`) WHERE "event_deliveries"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX `event_deliveries_stream` ON `event_deliveries` (`handler`,`stream`,`event_id`) WHERE "event_deliveries"."state" = 'waiting';--> statement-breakpoint
CREATE INDEX `event_deliveries_finished` ON `event_deliveries` (`state`,`finished_at`) WHERE "event_deliveries"."state" <> 'waiting';--> statement-breakpoint
CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`page_id` text,
	`actor_id` text,
	`depth` integer NOT NULL,
	`change_id` integer,
	`content` text NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `events_page` ON `events` (`page_id`);