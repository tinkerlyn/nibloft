CREATE TABLE `machine_teams` (
	`team_id` text PRIMARY KEY NOT NULL,
	`writer_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
ALTER TABLE `machine_keys` ADD `issued_by` text;--> statement-breakpoint
CREATE INDEX `machine_keys_rotated_idx` ON `machine_keys` (`rotated_from`);