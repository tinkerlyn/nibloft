-- Links to pages were stored with the title of the page they lead to, for everyone who may read the text. The pages
-- whose text or older versions may hold such links are listed here; the server takes the titles out (page-links.ts).
CREATE TABLE `page_link_work` (
	`page_id` text PRIMARY KEY NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
INSERT INTO `page_link_work` (`page_id`)
SELECT `id` FROM `pages`
WHERE `content_json` IS NOT NULL OR `content_state` IS NOT NULL OR `id` IN (SELECT `page_id` FROM `page_snapshots`);
