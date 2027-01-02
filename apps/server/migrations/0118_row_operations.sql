CREATE TABLE `row_operation_rows` (
	`operation_id` text NOT NULL,
	`row_id` text NOT NULL,
	`change_id` integer,
	`refused` text,
	`message` text,
	`automations` text,
	PRIMARY KEY(`operation_id`, `row_id`),
	FOREIGN KEY (`operation_id`) REFERENCES `row_operations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `row_operation_rows_automations` ON `row_operation_rows` (`operation_id`) WHERE "row_operation_rows"."automations" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `row_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`key` text NOT NULL,
	`database_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `row_operations_key` ON `row_operations` (`user_id`,`key`);--> statement-breakpoint
CREATE INDEX `row_operations_created` ON `row_operations` (`created_at`);