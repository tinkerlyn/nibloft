CREATE TABLE `storage_counters` (
	`kind` text NOT NULL,
	`owner_id` text NOT NULL,
	`bytes` integer NOT NULL,
	PRIMARY KEY(`kind`, `owner_id`),
	CONSTRAINT "storage_counters_kind" CHECK("storage_counters"."kind" IN ('workspace', 'account', 'instance') AND ("storage_counters"."kind" = 'instance') = ("storage_counters"."owner_id" = ''))
);
--> statement-breakpoint
CREATE TABLE `storage_recounts` (
	`id` text PRIMARY KEY NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`drift_rows` integer DEFAULT 0 NOT NULL,
	`drift_bytes` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
-- Committed metered bytes are kept per holder by these triggers, inside the writing transaction, so a rollback
-- also rolls back the count. Rows are guarded by the holder's existence: during a cascade the parent row is
-- already gone, so its children's triggers change nothing and the parent's own trigger settles the total.
-- Pages and surface heads subtract their contents BEFORE DELETE, while those contents are still visible.
CREATE TRIGGER storage_counter_attachment_insert AFTER INSERT ON attachments
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT NEW.size AS bytes) d, pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = NEW.page_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_attachment_delete AFTER DELETE ON attachments
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT -OLD.size AS bytes) d, pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = OLD.page_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_attachment_update AFTER UPDATE OF page_id, size ON attachments
WHEN OLD.page_id IS NOT NEW.page_id OR OLD.size IS NOT NEW.size
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT CASE WHEN OLD.page_id = NEW.page_id THEN NEW.size - OLD.size ELSE -OLD.size END AS bytes) d, pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = OLD.page_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT CASE WHEN OLD.page_id = NEW.page_id THEN 0 ELSE NEW.size END AS bytes) d, pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = NEW.page_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_surface_item_insert AFTER INSERT ON surface_items
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT CASE WHEN NEW.payload IS NOT NULL AND NEW.type NOT IN ('text', 'sticky') THEN length(CAST(NEW.payload AS BLOB)) + coalesce(length(NEW.data), 0) + 128 ELSE 0 END AS bytes) d, surface_heads h JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id
  WHERE h.pk = NEW.head AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_surface_item_delete AFTER DELETE ON surface_items
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT -(CASE WHEN OLD.payload IS NOT NULL AND OLD.type NOT IN ('text', 'sticky') THEN length(CAST(OLD.payload AS BLOB)) + coalesce(length(OLD.data), 0) + 128 ELSE 0 END) AS bytes) d, surface_heads h JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id
  WHERE h.pk = OLD.head AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_surface_item_update AFTER UPDATE OF head, type, payload, data ON surface_items
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT CASE WHEN OLD.head = NEW.head THEN (CASE WHEN NEW.payload IS NOT NULL AND NEW.type NOT IN ('text', 'sticky') THEN length(CAST(NEW.payload AS BLOB)) + coalesce(length(NEW.data), 0) + 128 ELSE 0 END) - (CASE WHEN OLD.payload IS NOT NULL AND OLD.type NOT IN ('text', 'sticky') THEN length(CAST(OLD.payload AS BLOB)) + coalesce(length(OLD.data), 0) + 128 ELSE 0 END) ELSE -(CASE WHEN OLD.payload IS NOT NULL AND OLD.type NOT IN ('text', 'sticky') THEN length(CAST(OLD.payload AS BLOB)) + coalesce(length(OLD.data), 0) + 128 ELSE 0 END) END AS bytes) d, surface_heads h JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id
  WHERE h.pk = OLD.head AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT CASE WHEN OLD.head = NEW.head THEN 0 ELSE CASE WHEN NEW.payload IS NOT NULL AND NEW.type NOT IN ('text', 'sticky') THEN length(CAST(NEW.payload AS BLOB)) + coalesce(length(NEW.data), 0) + 128 ELSE 0 END END AS bytes) d, surface_heads h JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id
  WHERE h.pk = NEW.head AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_surface_head_delete BEFORE DELETE ON surface_heads
WHEN EXISTS (SELECT 1 FROM pages p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = OLD.page_id)
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT -(SELECT coalesce(sum(CASE WHEN i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') THEN length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 ELSE 0 END), 0) FROM surface_items i WHERE i.head = OLD.pk) AS bytes) d, pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = OLD.page_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_surface_head_move AFTER UPDATE OF page_id ON surface_heads
WHEN OLD.page_id IS NOT NEW.page_id
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT -(SELECT coalesce(sum(CASE WHEN i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') THEN length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 ELSE 0 END), 0) FROM surface_items i WHERE i.head = NEW.pk) AS bytes) d, pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = OLD.page_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT (SELECT coalesce(sum(CASE WHEN i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') THEN length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 ELSE 0 END), 0) FROM surface_items i WHERE i.head = NEW.pk) AS bytes) d, pages p JOIN workspaces w ON w.id = p.workspace_id
  WHERE p.id = NEW.page_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_page_delete BEFORE DELETE ON pages
WHEN EXISTS (SELECT 1 FROM workspaces WHERE id = OLD.workspace_id)
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT -((SELECT coalesce(sum(a.size), 0) FROM attachments a WHERE a.page_id = OLD.id) + (SELECT coalesce(sum(CASE WHEN i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') THEN length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 ELSE 0 END), 0) FROM surface_heads h JOIN surface_items i ON i.head = h.pk WHERE h.page_id = OLD.id)) AS bytes) d, workspaces w
  WHERE w.id = OLD.workspace_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_page_move AFTER UPDATE OF workspace_id ON pages
WHEN OLD.workspace_id IS NOT NEW.workspace_id
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT -((SELECT coalesce(sum(a.size), 0) FROM attachments a WHERE a.page_id = NEW.id) + (SELECT coalesce(sum(CASE WHEN i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') THEN length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 ELSE 0 END), 0) FROM surface_heads h JOIN surface_items i ON i.head = h.pk WHERE h.page_id = NEW.id)) AS bytes) d, workspaces w
  WHERE w.id = OLD.workspace_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'workspace', w.id, d.bytes FROM (SELECT (SELECT coalesce(sum(a.size), 0) FROM attachments a WHERE a.page_id = NEW.id) + (SELECT coalesce(sum(CASE WHEN i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') THEN length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 ELSE 0 END), 0) FROM surface_heads h JOIN surface_items i ON i.head = h.pk WHERE h.page_id = NEW.id) AS bytes) d, workspaces w
  WHERE w.id = NEW.workspace_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_workspace_delete AFTER DELETE ON workspaces
BEGIN
  DELETE FROM storage_counters WHERE kind = 'workspace' AND owner_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_plugin_user_store_insert AFTER INSERT ON plugin_user_store
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT length(CAST(NEW.value AS BLOB)) AS bytes) d, users u
  WHERE u.id = NEW.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_plugin_user_store_delete AFTER DELETE ON plugin_user_store
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT -length(CAST(OLD.value AS BLOB)) AS bytes) d, users u
  WHERE u.id = OLD.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_plugin_user_store_update AFTER UPDATE OF user_id, value ON plugin_user_store
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT CASE WHEN OLD.user_id = NEW.user_id THEN length(CAST(NEW.value AS BLOB)) - length(CAST(OLD.value AS BLOB)) ELSE -length(CAST(OLD.value AS BLOB)) END AS bytes) d, users u
  WHERE u.id = OLD.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT CASE WHEN OLD.user_id = NEW.user_id THEN 0 ELSE length(CAST(NEW.value AS BLOB)) END AS bytes) d, users u
  WHERE u.id = NEW.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_plugin_user_data_insert AFTER INSERT ON plugin_user_data
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT length(CAST(NEW.value AS BLOB)) AS bytes) d, users u
  WHERE u.id = NEW.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_plugin_user_data_delete AFTER DELETE ON plugin_user_data
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT -length(CAST(OLD.value AS BLOB)) AS bytes) d, users u
  WHERE u.id = OLD.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_plugin_user_data_update AFTER UPDATE OF user_id, value ON plugin_user_data
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT CASE WHEN OLD.user_id = NEW.user_id THEN length(CAST(NEW.value AS BLOB)) - length(CAST(OLD.value AS BLOB)) ELSE -length(CAST(OLD.value AS BLOB)) END AS bytes) d, users u
  WHERE u.id = OLD.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT CASE WHEN OLD.user_id = NEW.user_id THEN 0 ELSE length(CAST(NEW.value AS BLOB)) END AS bytes) d, users u
  WHERE u.id = NEW.user_id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_user_insert AFTER INSERT ON users
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT CASE WHEN NEW.avatar IS NOT NULL AND NEW.avatar_bytes IS NOT NULL THEN NEW.avatar_bytes ELSE 0 END AS bytes) d, users u
  WHERE u.id = NEW.id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_user_avatar AFTER UPDATE OF avatar, avatar_bytes ON users
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT (CASE WHEN NEW.avatar IS NOT NULL AND NEW.avatar_bytes IS NOT NULL THEN NEW.avatar_bytes ELSE 0 END) - (CASE WHEN OLD.avatar IS NOT NULL AND OLD.avatar_bytes IS NOT NULL THEN OLD.avatar_bytes ELSE 0 END) AS bytes) d, users u
  WHERE u.id = NEW.id AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_user_delete AFTER DELETE ON users
BEGIN
  DELETE FROM storage_counters WHERE kind = 'account' AND owner_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_custom_icon_insert AFTER INSERT ON custom_icons
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT coalesce(NEW.bytes, 0) AS bytes) d, users u
  WHERE u.id = NEW.created_by AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'instance', '', d.bytes FROM (SELECT coalesce(NEW.bytes, 0) AS bytes) d
  WHERE NEW.created_by IS NULL AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_custom_icon_delete AFTER DELETE ON custom_icons
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT -coalesce(OLD.bytes, 0) AS bytes) d, users u
  WHERE u.id = OLD.created_by AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'instance', '', d.bytes FROM (SELECT -coalesce(OLD.bytes, 0) AS bytes) d
  WHERE OLD.created_by IS NULL AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_custom_icon_update AFTER UPDATE OF created_by, bytes ON custom_icons
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT CASE WHEN OLD.created_by IS NEW.created_by THEN coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0) ELSE -coalesce(OLD.bytes, 0) END AS bytes) d, users u
  WHERE u.id = OLD.created_by AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'instance', '', d.bytes FROM (SELECT CASE WHEN OLD.created_by IS NEW.created_by THEN coalesce(NEW.bytes, 0) - coalesce(OLD.bytes, 0) ELSE -coalesce(OLD.bytes, 0) END AS bytes) d
  WHERE OLD.created_by IS NULL AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'account', u.id, d.bytes FROM (SELECT CASE WHEN OLD.created_by IS NEW.created_by THEN 0 ELSE coalesce(NEW.bytes, 0) END AS bytes) d, users u
  WHERE u.id = NEW.created_by AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'instance', '', d.bytes FROM (SELECT CASE WHEN OLD.created_by IS NEW.created_by THEN 0 ELSE coalesce(NEW.bytes, 0) END AS bytes) d
  WHERE NEW.created_by IS NULL AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_logo_insert AFTER INSERT ON instance_settings
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'instance', '', d.bytes FROM (SELECT CASE WHEN NEW.id = 'default' AND json_valid(NEW.config) AND json_extract(NEW.config, '$.logo') IS NOT NULL AND NEW.logo_bytes IS NOT NULL THEN NEW.logo_bytes ELSE 0 END AS bytes) d
  WHERE 1 AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_logo_delete AFTER DELETE ON instance_settings
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'instance', '', d.bytes FROM (SELECT -(CASE WHEN OLD.id = 'default' AND json_valid(OLD.config) AND json_extract(OLD.config, '$.logo') IS NOT NULL AND OLD.logo_bytes IS NOT NULL THEN OLD.logo_bytes ELSE 0 END) AS bytes) d
  WHERE 1 AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
CREATE TRIGGER storage_counter_logo_update AFTER UPDATE OF id, config, logo_bytes ON instance_settings
BEGIN
  INSERT INTO storage_counters (kind, owner_id, bytes)
  SELECT 'instance', '', d.bytes FROM (SELECT (CASE WHEN NEW.id = 'default' AND json_valid(NEW.config) AND json_extract(NEW.config, '$.logo') IS NOT NULL AND NEW.logo_bytes IS NOT NULL THEN NEW.logo_bytes ELSE 0 END) - (CASE WHEN OLD.id = 'default' AND json_valid(OLD.config) AND json_extract(OLD.config, '$.logo') IS NOT NULL AND OLD.logo_bytes IS NOT NULL THEN OLD.logo_bytes ELSE 0 END) AS bytes) d
  WHERE 1 AND d.bytes <> 0
  ON CONFLICT (kind, owner_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
--> statement-breakpoint
-- Same totals as recountStorage in src/storage-quota.ts.
INSERT INTO storage_counters (kind, owner_id, bytes)
SELECT kind, owner_id, sum(bytes) FROM (
  SELECT 'workspace' AS kind, w.id AS owner_id, a.size AS bytes
  FROM attachments a JOIN pages p ON p.id = a.page_id JOIN workspaces w ON w.id = p.workspace_id
  UNION ALL
  SELECT 'workspace', w.id, CASE WHEN i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') THEN length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128 ELSE 0 END
  FROM surface_items i JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id JOIN workspaces w ON w.id = p.workspace_id
  WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky')
  UNION ALL
  SELECT 'account', u.id, length(CAST(s.value AS BLOB)) FROM plugin_user_store s JOIN users u ON u.id = s.user_id
  UNION ALL
  SELECT 'account', u.id, length(CAST(s.value AS BLOB)) FROM plugin_user_data s JOIN users u ON u.id = s.user_id
  UNION ALL
  SELECT 'account', id, avatar_bytes FROM users WHERE avatar IS NOT NULL AND avatar_bytes IS NOT NULL
  UNION ALL
  SELECT 'account', u.id, c.bytes FROM custom_icons c JOIN users u ON u.id = c.created_by WHERE c.bytes IS NOT NULL
  UNION ALL
  SELECT 'instance', '', bytes FROM custom_icons WHERE created_by IS NULL AND bytes IS NOT NULL
  UNION ALL
  SELECT 'instance', '', CASE WHEN s.id = 'default' AND json_valid(s.config) AND json_extract(s.config, '$.logo') IS NOT NULL AND s.logo_bytes IS NOT NULL THEN s.logo_bytes ELSE 0 END FROM instance_settings s
) GROUP BY kind, owner_id HAVING sum(bytes) <> 0;
--> statement-breakpoint
INSERT INTO storage_recounts (id, started_at, finished_at) VALUES ('default', CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER));
