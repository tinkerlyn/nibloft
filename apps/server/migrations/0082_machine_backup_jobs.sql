CREATE TABLE `machine_backup_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`scope_kind` text NOT NULL,
	`scope_id` text NOT NULL,
	`incarnation` text NOT NULL,
	`key_id` text NOT NULL,
	`reference_hash` text NOT NULL,
	`request_hash` text NOT NULL,
	`destination` text NOT NULL,
	`generation` text NOT NULL,
	`operation` text NOT NULL,
	`capture_id` text,
	`state` text NOT NULL,
	`reason` text,
	`verification` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`lease_until` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_backup_receipt_idx` ON `machine_backup_jobs` (`scope_kind`,`scope_id`,`reference_hash`);--> statement-breakpoint
CREATE INDEX `machine_backup_queue_idx` ON `machine_backup_jobs` (`state`,`created_at`);