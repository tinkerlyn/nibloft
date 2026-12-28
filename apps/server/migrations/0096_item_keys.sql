CREATE TABLE `id_counters` (
	`property_id` text NOT NULL,
	`prefix` text DEFAULT '' NOT NULL,
	`project_id` text,
	`next` integer NOT NULL,
	PRIMARY KEY(`property_id`, `prefix`),
	FOREIGN KEY (`property_id`) REFERENCES `database_properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `id_counters_project_idx` ON `id_counters` (`project_id`) WHERE "id_counters"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `item_keys` (
	`property_id` text NOT NULL,
	`key` text NOT NULL,
	`number` integer NOT NULL,
	`project_id` text,
	`page_id` text,
	`current` integer DEFAULT true NOT NULL,
	PRIMARY KEY(`property_id`, `key`),
	FOREIGN KEY (`property_id`) REFERENCES `database_properties`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `item_keys_current_idx` ON `item_keys` (`page_id`,`property_id`) WHERE "item_keys"."current" = 1;--> statement-breakpoint
CREATE INDEX `item_keys_page_idx` ON `item_keys` (`page_id`,`property_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `item_keys_project_idx` ON `item_keys` (`project_id`) WHERE "item_keys"."project_id" IS NOT NULL;--> statement-breakpoint
-- ID columns there already go on after the highest number present, rows in the trash included. Numbers whose rows were
-- deleted for good before this can't be known. No row is numbered or renumbered here.
INSERT INTO `id_counters` (`property_id`, `next`)
SELECT p.`id`, 1 + coalesce(max(CASE WHEN json_type(r.`props`, '$."' || p.`id` || '"') = 'integer' AND json_extract(r.`props`, '$."' || p.`id` || '"') BETWEEN 1 AND 9007199254740990 THEN json_extract(r.`props`, '$."' || p.`id` || '"') END), 0)
FROM `database_properties` p
LEFT JOIN `pages` r ON r.`parent_id` = p.`database_id` AND r.`kind` = 'row' AND r.`template` = 0
WHERE p.`type` = 'unique_id'
GROUP BY p.`id`;
--> statement-breakpoint
-- Of rows that already share a number, the oldest holds its key. The others keep showing it.
INSERT OR IGNORE INTO `item_keys` (`property_id`, `key`, `number`, `page_id`, `current`)
SELECT `property_id`, CAST(`number` AS TEXT), `number`, `page_id`, 1
FROM (
	SELECT p.`id` AS `property_id`, r.`id` AS `page_id`, r.`created_at`, r.`position`, json_extract(r.`props`, '$."' || p.`id` || '"') AS `number`
	FROM `database_properties` p
	JOIN `pages` r ON r.`parent_id` = p.`database_id` AND r.`kind` = 'row' AND r.`template` = 0
	WHERE p.`type` = 'unique_id' AND json_type(r.`props`, '$."' || p.`id` || '"') = 'integer'
)
WHERE `number` BETWEEN 1 AND 9007199254740990
ORDER BY `created_at`, `position`;
