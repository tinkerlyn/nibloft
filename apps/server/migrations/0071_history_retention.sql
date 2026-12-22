CREATE TABLE `history_retention_reviews` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`policy_key` text NOT NULL,
	`started_at` integer NOT NULL,
	`eligible_at` integer NOT NULL,
	`preview` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `usage_counters` (
	`scope_key` text NOT NULL,
	`metric` text NOT NULL,
	`period` text NOT NULL,
	`bucket` text NOT NULL,
	`value` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`scope_key`, `metric`, `period`, `bucket`),
	CONSTRAINT "usage_counters_value" CHECK("usage_counters"."value" >= 0)
);
--> statement-breakpoint
CREATE INDEX `usage_counters_period_idx` ON `usage_counters` (`period`,`bucket`);--> statement-breakpoint
CREATE TABLE `usage_reservations` (
	`id` text PRIMARY KEY NOT NULL,
	`counted` text NOT NULL,
	`day` text NOT NULL,
	`month` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `usage_reservations_created_idx` ON `usage_reservations` (`created_at`);