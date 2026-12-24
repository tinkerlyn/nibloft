ALTER TABLE `public_links` ADD `whole_databases` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `public_links` ADD `views` text DEFAULT '{}' NOT NULL;