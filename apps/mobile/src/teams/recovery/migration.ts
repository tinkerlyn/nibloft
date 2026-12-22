import type { Migration } from "../../storage";

const surfaceJournal = "surface_ink_ops";
const fileJournal = "file_ink_commands";
const index = "team_ink_drafts";

function forget(kind: string, table: string, identity: string, changed: string) {
  const remove = `DELETE FROM ${index} WHERE kind = '${kind}' AND journal_id = OLD.${identity}`;
  return [
    `CREATE TRIGGER team_ink_${kind}_removed AFTER DELETE ON ${table} BEGIN ${remove}; END`,
    `CREATE TRIGGER team_ink_${kind}_changed AFTER UPDATE ON ${table}
     WHEN NEW.${identity} IS NOT OLD.${identity} OR NEW.page_id IS NOT OLD.page_id OR (${changed}) BEGIN ${remove}; END`,
  ];
}

const moved = `DELETE FROM ${index} WHERE page_id = NEW.frame->>'id'
  AND (workspace_id IS NOT NEW.frame->>'workspaceId' OR
    NOT (CASE kind WHEN 'file' THEN NEW.frame->>'pageType' = 'file' ELSE NEW.frame->>'pageType' IN ('notebook','whiteboard') END))`;
const fileChanged = `DELETE FROM ${index} WHERE kind = 'file' AND page_id = NEW.page_id
  AND (target->>'incarnation' IS NOT NEW.incarnation OR target->>'fileId' IS NOT NEW.file_id OR target->>'sha256' IS NOT NEW.file_sha256)`;
const surfaceChanged = `DELETE FROM ${index} WHERE kind = 'surface' AND page_id = NEW.page_id
  AND (target->>'incarnation' IS NOT NEW.manifest->>'$.epoch.incarnation'
    OR target->>'generation' IS NOT NEW.manifest->>'$.epoch.generation'
    OR NOT EXISTS (SELECT 1 FROM json_each(NEW.manifest, '$.scopes')
      WHERE value->>'id' = ${index}.scope_item AND value->>'deletedAt' IS NULL))`;

export const teamInkDraftMigration: Migration = {
  owner: "Surface",
  id: 703,
  statements: [
    `CREATE TABLE ${index} (
      draft_ref TEXT PRIMARY KEY, instance_id TEXT NOT NULL, team_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL, scope_id TEXT NOT NULL, session_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('surface', 'file')), page_id TEXT NOT NULL, journal_id TEXT NOT NULL,
      item_id TEXT NOT NULL, scope_item TEXT, target TEXT NOT NULL, UNIQUE(kind, journal_id)
    ) STRICT`,
    `CREATE INDEX team_ink_drafts_page ON ${index}(page_id, item_id)`,
    ...forget("surface", surfaceJournal, "op_id", "NEW.mutations IS NOT OLD.mutations"),
    ...forget(
      "file",
      fileJournal,
      "id",
      'NEW.annotation_id IS NOT OLD.annotation_id OR NEW.type IS NOT OLD.type OR NEW.value IS NOT OLD.value OR NEW.base_rev IS NOT OLD.base_rev OR NEW."after" IS NOT OLD."after"',
    ),
    `CREATE TRIGGER team_ink_surface_followup AFTER INSERT ON ${surfaceJournal} BEGIN
      DELETE FROM ${index} WHERE kind = 'surface' AND page_id = NEW.page_id AND EXISTS (
        SELECT 1 FROM json_each(NEW.mutations) WHERE value->>'id' = item_id OR value->>'$.item.id' = item_id
          OR (value->>'op' = 'deleteScope' AND value->>'id' = scope_item)); END`,
    `CREATE TRIGGER team_ink_file_followup AFTER INSERT ON ${fileJournal} BEGIN
      DELETE FROM ${index} WHERE kind = 'file' AND page_id = NEW.page_id AND item_id = NEW.annotation_id; END`,
    ...["INSERT", "UPDATE"].flatMap((event) => [
      `CREATE TRIGGER team_ink_moved_${event} AFTER ${event} ON sync_frames WHEN NEW.key GLOB 'page:*' BEGIN ${moved}; END`,
      `CREATE TRIGGER team_ink_file_target_${event} AFTER ${event} ON file_ink_reads BEGIN ${fileChanged}; END`,
      `CREATE TRIGGER team_ink_surface_target_${event} AFTER ${event} ON surface_ink_heads BEGIN ${surfaceChanged}; END`,
    ]),
  ],
};
