CREATE TABLE `file_cell_uploads` (
	`user_id` text NOT NULL,
	`request_id` text NOT NULL,
	`row_id` text NOT NULL,
	`property_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`attachment_id` text NOT NULL,
	`filename` text NOT NULL,
	`mime_type` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`expires_at` integer NOT NULL,
	`committed` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`user_id`, `request_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`row_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`property_id`) REFERENCES `database_properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `file_cell_uploads_attachment_id_unique` ON `file_cell_uploads` (`attachment_id`);--> statement-breakpoint
CREATE INDEX `file_cell_uploads_expiry_idx` ON `file_cell_uploads` (`expires_at`);--> statement-breakpoint
CREATE INDEX `file_cell_uploads_row_idx` ON `file_cell_uploads` (`row_id`);--> statement-breakpoint
CREATE INDEX `file_cell_uploads_property_idx` ON `file_cell_uploads` (`property_id`);--> statement-breakpoint
CREATE INDEX `file_cell_uploads_workspace_idx` ON `file_cell_uploads` (`workspace_id`,`committed`,`expires_at`);