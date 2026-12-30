CREATE TABLE `unannounced_rows` (
	`change_id` integer PRIMARY KEY NOT NULL,
	`row_id` text NOT NULL,
	`restored` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`change_id`) REFERENCES `row_changes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`row_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `unannounced_rows_row_id_unique` ON `unannounced_rows` (`row_id`);