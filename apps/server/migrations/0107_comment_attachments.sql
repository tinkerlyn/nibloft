CREATE TABLE `comment_attachments` (
	`id` text PRIMARY KEY NOT NULL,
	`page_id` text NOT NULL,
	`comment_id` text,
	`position` integer DEFAULT 0 NOT NULL,
	`filename` text NOT NULL,
	`mime_type` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`width` integer,
	`height` integer,
	`created_by` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`page_id`) REFERENCES `pages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`comment_id`) REFERENCES `comments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `comment_attachments_comment_idx` ON `comment_attachments` (`comment_id`,`position`);--> statement-breakpoint
CREATE INDEX `comment_attachments_page_idx` ON `comment_attachments` (`page_id`);--> statement-breakpoint
CREATE INDEX `comment_attachments_author_idx` ON `comment_attachments` (`created_by`);
--> statement-breakpoint
-- Files of comments count towards the space and their writer as those of its pages do (migrations 0074 and 0086): a page
-- subtracts its own BEFORE DELETE, and the triggers of the rows that go with it then find no page to charge. Page, bytes,
-- writer and time of a row never change, so nothing follows an UPDATE. There are none yet, so nothing is counted here.
CREATE TRIGGER storage_comment_file_insert AFTER INSERT ON comment_attachments
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, NEW.size FROM pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = NEW.page_id AND NEW.size <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, NEW.size
  FROM pages p JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = NEW.created_by AND e.removed_at IS NULL
  WHERE p.id = NEW.page_id AND NEW.created_at >= e.joined_at AND NEW.size <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_comment_file_delete AFTER DELETE ON comment_attachments
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, -OLD.size FROM pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = OLD.page_id AND OLD.size <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -OLD.size
  FROM pages p JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = OLD.created_by AND e.removed_at IS NULL
  WHERE p.id = OLD.page_id AND OLD.created_at >= e.joined_at AND OLD.size <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_comment_file_page_delete BEFORE DELETE ON pages
WHEN EXISTS (SELECT 1 FROM comment_attachments WHERE page_id = OLD.id)
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, -d.bytes FROM (SELECT coalesce(sum(size), 0) AS bytes FROM comment_attachments WHERE page_id = OLD.id) d, workspaces w
  WHERE w.id = OLD.workspace_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -sum(c.size)
  FROM comment_attachments c JOIN workspaces w ON w.id = OLD.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.created_by AND e.removed_at IS NULL
  WHERE c.page_id = OLD.id AND c.created_at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.size) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_comment_file_page_move AFTER UPDATE OF workspace_id ON pages
WHEN OLD.workspace_id IS NOT NEW.workspace_id AND EXISTS (SELECT 1 FROM comment_attachments WHERE page_id = NEW.id)
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, -d.bytes FROM (SELECT coalesce(sum(size), 0) AS bytes FROM comment_attachments WHERE page_id = NEW.id) d, workspaces w
  WHERE w.id = OLD.workspace_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -sum(c.size)
  FROM comment_attachments c JOIN workspaces w ON w.id = OLD.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.created_by AND e.removed_at IS NULL
  WHERE c.page_id = NEW.id AND c.created_at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.size) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT coalesce(sum(size), 0) AS bytes FROM comment_attachments WHERE page_id = NEW.id) d, workspaces w
  WHERE w.id = NEW.workspace_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.size)
  FROM comment_attachments c JOIN workspaces w ON w.id = NEW.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.created_by AND e.removed_at IS NULL
  WHERE c.page_id = NEW.id AND c.created_at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.size) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_comment_file_joined AFTER INSERT ON team_membership_episodes WHEN NEW.removed_at IS NULL
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, NEW.account_id, sum(c.size)
  FROM comment_attachments c JOIN pages p ON p.id = c.page_id JOIN workspaces w ON w.id = p.workspace_id
  JOIN workspace_ownership o ON o.workspace_id = w.id AND o.team_id = NEW.team_id
  WHERE c.created_by = NEW.account_id AND c.created_at >= NEW.joined_at GROUP BY o.workspace_id HAVING sum(c.size) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
-- These two count a space anew, so they are made again, with the files of comments.
DROP TRIGGER storage_member_owner_insert;
--> statement-breakpoint
CREATE TRIGGER storage_member_owner_insert AFTER INSERT ON workspace_ownership WHEN NEW.team_id IS NOT NULL
BEGIN
  DELETE FROM storage_member_counters WHERE workspace_id = NEW.workspace_id;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = NEW.workspace_id
    UNION ALL
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM comment_attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = NEW.workspace_id
    UNION ALL
    SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND p.workspace_id = NEW.workspace_id
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
DROP TRIGGER storage_member_owner_update;
--> statement-breakpoint
CREATE TRIGGER storage_member_owner_update AFTER UPDATE ON workspace_ownership
WHEN OLD.team_id IS NOT NEW.team_id OR OLD.workspace_id IS NOT NEW.workspace_id
BEGIN
  DELETE FROM storage_member_counters WHERE workspace_id IN (OLD.workspace_id, NEW.workspace_id);
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = NEW.workspace_id
    UNION ALL
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM comment_attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = NEW.workspace_id
    UNION ALL
    SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND p.workspace_id = NEW.workspace_id
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
