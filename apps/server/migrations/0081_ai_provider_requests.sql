CREATE TABLE `ai_provider_requests` (
	`origin` text NOT NULL,
	`quote_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`caller_id` text NOT NULL,
	`owner_id` text NOT NULL,
	`owner_kind` text NOT NULL,
	`grant_revision` text NOT NULL,
	`expires_at` integer NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`status` text NOT NULL,
	`admitted_at` integer,
	`usage` text,
	PRIMARY KEY(`origin`, `quote_id`)
);
--> statement-breakpoint
CREATE INDEX `ai_provider_requests_expiry_idx` ON `ai_provider_requests` (`status`,`expires_at`);--> statement-breakpoint
CREATE TABLE `ai_resource_revisions` (
	`kind` text NOT NULL,
	`resource_id` text NOT NULL,
	`revision` text NOT NULL,
	PRIMARY KEY(`kind`, `resource_id`)
);
--> statement-breakpoint
-- Preserve authorization changes through a move/trash/restore or owner transfer followed by its reversal.
CREATE TRIGGER ai_page_created AFTER INSERT ON pages BEGIN
  INSERT INTO ai_resource_revisions VALUES ('page', NEW.id, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_page_moved AFTER UPDATE OF parent_id, workspace_id, deleted_at, kind ON pages
WHEN NEW.parent_id IS NOT OLD.parent_id OR NEW.workspace_id IS NOT OLD.workspace_id
  OR NEW.deleted_at IS NOT OLD.deleted_at OR NEW.kind IS NOT OLD.kind
BEGIN
  INSERT INTO ai_resource_revisions VALUES ('page', NEW.id, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_page_deleted AFTER DELETE ON pages BEGIN
  DELETE FROM ai_resource_revisions WHERE kind = 'page' AND resource_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER ai_workspace_deleted AFTER DELETE ON workspaces BEGIN
  DELETE FROM ai_resource_revisions WHERE kind = 'workspace' AND resource_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER ai_workspace_owner_assigned AFTER INSERT ON workspace_ownership BEGIN
  INSERT INTO ai_resource_revisions VALUES ('workspace', NEW.workspace_id, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_workspace_owner_changed AFTER UPDATE ON workspace_ownership
WHEN NEW.account_id IS NOT OLD.account_id OR NEW.team_id IS NOT OLD.team_id
  OR NEW.team_grants_only IS NOT OLD.team_grants_only OR NEW.workspace_id IS NOT OLD.workspace_id
BEGIN
  INSERT INTO ai_resource_revisions
  SELECT 'workspace', id, lower(hex(randomblob(16))) FROM workspaces WHERE id IN (OLD.workspace_id, NEW.workspace_id)
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_workspace_owner_unassigned AFTER DELETE ON workspace_ownership BEGIN
  INSERT INTO ai_resource_revisions
  SELECT 'workspace', id, lower(hex(randomblob(16))) FROM workspaces WHERE id = OLD.workspace_id
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
-- A legacy workspace has no explicit owner record. Its direct owner grants determine the policy scope.
CREATE TRIGGER ai_legacy_owner_added AFTER INSERT ON workspace_members WHEN NEW.role = 'owner' BEGIN
  INSERT INTO ai_resource_revisions
  SELECT 'workspace', NEW.workspace_id, lower(hex(randomblob(16)))
  WHERE NOT EXISTS (SELECT 1 FROM workspace_ownership WHERE workspace_id = NEW.workspace_id)
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_legacy_owner_removed AFTER DELETE ON workspace_members WHEN OLD.role = 'owner' BEGIN
  INSERT INTO ai_resource_revisions
  SELECT 'workspace', id, lower(hex(randomblob(16))) FROM workspaces WHERE id = OLD.workspace_id
    AND NOT EXISTS (SELECT 1 FROM workspace_ownership WHERE workspace_id = OLD.workspace_id)
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_legacy_owner_changed AFTER UPDATE ON workspace_members
WHEN (OLD.role = 'owner' OR NEW.role = 'owner') AND (NEW.role IS NOT OLD.role OR NEW.user_id IS NOT OLD.user_id
  OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.created_at IS NOT OLD.created_at)
BEGIN
  INSERT INTO ai_resource_revisions
  SELECT 'workspace', id, lower(hex(randomblob(16))) FROM workspaces WHERE id IN (OLD.workspace_id, NEW.workspace_id)
    AND NOT EXISTS (SELECT 1 FROM workspace_ownership WHERE workspace_id = workspaces.id)
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
--> statement-breakpoint
CREATE TRIGGER ai_legacy_workspace_creator_changed AFTER UPDATE OF created_by ON workspaces
WHEN NEW.created_by IS NOT OLD.created_by AND NOT EXISTS (SELECT 1 FROM workspace_ownership WHERE workspace_id = NEW.id)
BEGIN
  INSERT INTO ai_resource_revisions VALUES ('workspace', NEW.id, lower(hex(randomblob(16))))
  ON CONFLICT(kind, resource_id) DO UPDATE SET revision = excluded.revision;
END;
