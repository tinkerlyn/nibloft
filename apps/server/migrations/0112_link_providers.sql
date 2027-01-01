ALTER TABLE `external_links` ADD `by_member` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `external_links` ADD `reference` text;--> statement-breakpoint
ALTER TABLE `external_links` ADD `refresh_at` integer;--> statement-breakpoint
CREATE INDEX `external_links_reference` ON `external_links` (`provider`,`reference`);--> statement-breakpoint
CREATE INDEX `external_links_refresh` ON `external_links` (`provider`,`refresh_at`);