CREATE TABLE `storage_allocation_revisions` (
	`team_id` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	FOREIGN KEY (`team_id`) REFERENCES `teams`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `storage_allocations` (
	`team_id` text NOT NULL,
	`account_id` text NOT NULL,
	`bytes` integer NOT NULL,
	PRIMARY KEY(`team_id`, `account_id`),
	FOREIGN KEY (`team_id`,`account_id`) REFERENCES `team_members`(`team_id`,`user_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "storage_allocations_bytes" CHECK(typeof("storage_allocations"."bytes") = 'integer' AND "storage_allocations"."bytes" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE `storage_member_counters` (
	`workspace_id` text NOT NULL,
	`account_id` text NOT NULL,
	`bytes` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `account_id`)
);
--> statement-breakpoint
CREATE INDEX `storage_member_counters_account_idx` ON `storage_member_counters` (`account_id`);--> statement-breakpoint
ALTER TABLE `storage_reservations` ADD `account_id` text;--> statement-breakpoint
CREATE INDEX `attachments_author_idx` ON `attachments` (`created_by`);
--> statement-breakpoint
-- Whose allocation a team's committed bytes use. A row counts for its creator while they are a member of the team that
-- owns the workspace and only if it was made since they last joined: leaving returns it to the pool for good. Drawings
-- are dated no earlier than their sheet, as an imported archive carries the dates of its source. As in migration 0074,
-- parents subtract their contents BEFORE DELETE and the triggers of cascaded children then find no parent to charge.
CREATE TRIGGER storage_member_attachment_insert AFTER INSERT ON attachments
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, NEW.size
  FROM pages p JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = NEW.created_by AND e.removed_at IS NULL
  WHERE p.id = NEW.page_id AND NEW.created_at >= e.joined_at AND NEW.size <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_attachment_delete AFTER DELETE ON attachments
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -OLD.size
  FROM pages p JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = OLD.created_by AND e.removed_at IS NULL
  WHERE p.id = OLD.page_id AND OLD.created_at >= e.joined_at AND OLD.size <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_attachment_update AFTER UPDATE OF page_id, size, created_by, created_at ON attachments
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -OLD.size
  FROM pages p JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = OLD.created_by AND e.removed_at IS NULL
  WHERE p.id = OLD.page_id AND OLD.created_at >= e.joined_at AND OLD.size <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, NEW.size
  FROM pages p JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = NEW.created_by AND e.removed_at IS NULL
  WHERE p.id = NEW.page_id AND NEW.created_at >= e.joined_at AND NEW.size <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_surface_item_insert AFTER INSERT ON surface_items
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, length(CAST(NEW.payload AS BLOB)) + coalesce(length(NEW.data), 0) + 128
  FROM surface_scopes s JOIN surface_heads h ON h.pk = s.head JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = NEW.created_by AND e.removed_at IS NULL
  WHERE s.pk = NEW.scope AND NEW.payload IS NOT NULL AND NEW.type NOT IN ('text', 'sticky') AND max(NEW.created_at, s.created_at) >= e.joined_at
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_surface_item_delete AFTER DELETE ON surface_items
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -(length(CAST(OLD.payload AS BLOB)) + coalesce(length(OLD.data), 0) + 128)
  FROM surface_scopes s JOIN surface_heads h ON h.pk = s.head JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = OLD.created_by AND e.removed_at IS NULL
  WHERE s.pk = OLD.scope AND OLD.payload IS NOT NULL AND OLD.type NOT IN ('text', 'sticky') AND max(OLD.created_at, s.created_at) >= e.joined_at
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_surface_item_update AFTER UPDATE OF scope, type, payload, data, created_by, created_at ON surface_items
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -(length(CAST(OLD.payload AS BLOB)) + coalesce(length(OLD.data), 0) + 128)
  FROM surface_scopes s JOIN surface_heads h ON h.pk = s.head JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = OLD.created_by AND e.removed_at IS NULL
  WHERE s.pk = OLD.scope AND OLD.payload IS NOT NULL AND OLD.type NOT IN ('text', 'sticky') AND max(OLD.created_at, s.created_at) >= e.joined_at
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, length(CAST(NEW.payload AS BLOB)) + coalesce(length(NEW.data), 0) + 128
  FROM surface_scopes s JOIN surface_heads h ON h.pk = s.head JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = NEW.created_by AND e.removed_at IS NULL
  WHERE s.pk = NEW.scope AND NEW.payload IS NOT NULL AND NEW.type NOT IN ('text', 'sticky') AND max(NEW.created_at, s.created_at) >= e.joined_at
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_surface_scope_delete BEFORE DELETE ON surface_scopes
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -sum(c.bytes) FROM (
    SELECT p.workspace_id, i.created_by AS account_id, max(i.created_at, s.created_at) AS at, length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 AS bytes
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND i.scope = OLD.pk
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_surface_head_delete BEFORE DELETE ON surface_heads
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -sum(c.bytes) FROM (
    SELECT p.workspace_id, i.created_by AS account_id, max(i.created_at, s.created_at) AS at, length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 AS bytes
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND i.head = OLD.pk
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_surface_head_move AFTER UPDATE OF page_id ON surface_heads
WHEN OLD.page_id IS NOT NEW.page_id
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -sum(c.bytes) FROM (
    SELECT p.workspace_id, i.created_by AS account_id, max(i.created_at, s.created_at) AS at, length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 AS bytes
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND i.head = NEW.pk
  ) c JOIN workspaces w ON w.id = (SELECT workspace_id FROM pages WHERE id = OLD.page_id) JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
    SELECT p.workspace_id, i.created_by AS account_id, max(i.created_at, s.created_at) AS at, length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 AS bytes
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND i.head = NEW.pk
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_page_delete BEFORE DELETE ON pages
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE a.page_id = OLD.id
    UNION ALL
    SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND h.page_id = OLD.id
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_page_move AFTER UPDATE OF workspace_id ON pages
WHEN OLD.workspace_id IS NOT NEW.workspace_id
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, -sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE a.page_id = NEW.id
    UNION ALL
    SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND h.page_id = NEW.id
  ) c JOIN workspaces w ON w.id = OLD.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE a.page_id = NEW.id
    UNION ALL
    SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND h.page_id = NEW.id
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_workspace_delete AFTER DELETE ON workspaces
BEGIN
  DELETE FROM storage_member_counters WHERE workspace_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_owner_insert AFTER INSERT ON workspace_ownership WHEN NEW.team_id IS NOT NULL
BEGIN
  DELETE FROM storage_member_counters WHERE workspace_id = NEW.workspace_id;
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = NEW.workspace_id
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
CREATE TRIGGER storage_member_owner_update AFTER UPDATE ON workspace_ownership
WHEN OLD.team_id IS NOT NEW.team_id OR OLD.workspace_id IS NOT NEW.workspace_id
BEGIN
  DELETE FROM storage_member_counters WHERE workspace_id IN (OLD.workspace_id, NEW.workspace_id);
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE p.workspace_id = NEW.workspace_id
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
CREATE TRIGGER storage_member_owner_delete AFTER DELETE ON workspace_ownership
BEGIN
  DELETE FROM storage_member_counters WHERE workspace_id = OLD.workspace_id;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_joined AFTER INSERT ON team_membership_episodes WHEN NEW.removed_at IS NULL
BEGIN
  INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
  SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
    SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id WHERE a.created_by = NEW.account_id AND a.created_at >= NEW.joined_at
    UNION ALL
    SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128
    FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
    WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') AND i.created_by = NEW.account_id AND max(i.created_at, s.created_at) >= NEW.joined_at
  ) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
  JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
  WHERE e.id = NEW.id AND c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
  ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_member_left AFTER UPDATE OF removed_at ON team_membership_episodes
WHEN OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL
BEGIN
  DELETE FROM storage_member_counters
  WHERE account_id = OLD.account_id AND workspace_id IN (SELECT workspace_id FROM workspace_ownership WHERE team_id = OLD.team_id);
END;
--> statement-breakpoint
CREATE TRIGGER storage_allocation_insert AFTER INSERT ON storage_allocations
BEGIN
  INSERT INTO storage_allocation_revisions (team_id, revision) SELECT id, 1 FROM teams WHERE id = NEW.team_id
  ON CONFLICT (team_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER storage_allocation_update AFTER UPDATE ON storage_allocations
BEGIN
  INSERT INTO storage_allocation_revisions (team_id, revision) SELECT id, 1 FROM teams WHERE id = NEW.team_id
  ON CONFLICT (team_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
CREATE TRIGGER storage_allocation_delete AFTER DELETE ON storage_allocations
BEGIN
  INSERT INTO storage_allocation_revisions (team_id, revision) SELECT id, 1 FROM teams WHERE id = OLD.team_id
  ON CONFLICT (team_id) DO UPDATE SET revision = revision + 1;
END;
--> statement-breakpoint
-- Same rows as recountStorage in src/storage-quota.ts.
INSERT INTO storage_member_counters (workspace_id, account_id, bytes)
SELECT o.workspace_id, e.account_id, sum(c.bytes) FROM (
  SELECT p.workspace_id, a.created_by AS account_id, a.created_at AS at, a.size AS bytes FROM attachments a JOIN pages p ON p.id = a.page_id
  UNION ALL
  SELECT p.workspace_id, i.created_by, max(i.created_at, s.created_at), length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128
  FROM surface_items i JOIN surface_scopes s ON s.pk = i.scope JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
  WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky')
) c JOIN workspaces w ON w.id = c.workspace_id JOIN workspace_ownership o ON o.workspace_id = w.id
JOIN team_membership_episodes e ON e.team_id = o.team_id AND e.account_id = c.account_id AND e.removed_at IS NULL
WHERE c.at >= e.joined_at GROUP BY o.workspace_id, e.account_id HAVING sum(c.bytes) <> 0
ON CONFLICT (workspace_id, account_id) DO UPDATE SET bytes = bytes + excluded.bytes;
