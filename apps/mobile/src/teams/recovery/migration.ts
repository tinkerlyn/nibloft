import type { Migration } from "../../storage";
import { documentEditHolds } from "../../policy/document-access";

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

/** Which recovery scope each unsent Document edit was typed under, and the batch a request froze it into. */
export const documentBindings = "team_document_edits";
/** The batches of edits a team owner is asked about. They hold no text. */
export const documentBatches = "team_document_batches";

const unbind = (when: string) => `DELETE FROM ${documentBindings} WHERE ${when}`;

/**
 * A binding lasts as long as its edit is what was typed. One that is changed, sent or deleted loses it; one that only gets
 * a new ID keeps it, unless it is frozen. A frozen batch counts its edits, so one that lost any is no batch any more.
 * Rows are also deleted and inserted again as they are, to change their order (`prependLocalDocumentUpdate`): that ends a
 * frozen batch only. When a lock ends, what was asked under it goes; the next removal takes a new decision.
 */
export const teamDocumentDraftMigration: Migration = {
  owner: "Surface",
  id: 704,
  statements: [
    `CREATE TABLE ${documentBatches} (
      draft_ref TEXT PRIMARY KEY, page_id TEXT NOT NULL, scope_id TEXT NOT NULL,
      edits INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0 CHECK (used IN (0, 1)), UNIQUE(page_id, scope_id)
    ) STRICT`,
    `CREATE TABLE ${documentBindings} (
      operation_id TEXT PRIMARY KEY, page_id TEXT NOT NULL, account_id TEXT NOT NULL, instance_id TEXT NOT NULL,
      team_id TEXT NOT NULL, workspace_id TEXT NOT NULL, scope_id TEXT NOT NULL, generation TEXT NOT NULL, draft_ref TEXT
    ) STRICT`,
    `CREATE INDEX team_document_edits_page ON ${documentBindings}(page_id)`,
    `CREATE TRIGGER team_document_edit_removed AFTER DELETE ON document_edits BEGIN ${unbind("operation_id = OLD.operation_id")}; END`,
    `CREATE TRIGGER team_document_edit_changed AFTER UPDATE OF typed, page_id, generation ON document_edits
     WHEN NEW.typed IS NOT OLD.typed OR NEW.page_id IS NOT OLD.page_id OR NEW.generation IS NOT OLD.generation
     BEGIN ${unbind("operation_id IN (OLD.operation_id, NEW.operation_id)")}; END`,
    `CREATE TRIGGER team_document_edit_renumbered AFTER UPDATE OF operation_id ON document_edits WHEN NEW.operation_id IS NOT OLD.operation_id BEGIN
      UPDATE ${documentBindings} SET operation_id = NEW.operation_id WHERE operation_id = OLD.operation_id AND draft_ref IS NULL;
      ${unbind("operation_id = OLD.operation_id")}; END`,
    `CREATE TRIGGER team_document_bytes_changed AFTER UPDATE OF bytes, origin, page_id ON document_updates
     WHEN NEW.bytes IS NOT OLD.bytes OR NEW.origin IS NOT OLD.origin OR NEW.page_id IS NOT OLD.page_id
     BEGIN ${unbind("operation_id = OLD.operation_id")}; END`,
    `CREATE TRIGGER team_document_bytes_removed AFTER DELETE ON document_updates BEGIN
      ${unbind("operation_id = OLD.operation_id AND draft_ref IS NOT NULL")}; END`,
    `CREATE TRIGGER team_document_lock_ended AFTER DELETE ON ${documentEditHolds} BEGIN
      DELETE FROM ${documentBatches} WHERE page_id = OLD.page_id;
      UPDATE ${documentBindings} SET draft_ref = NULL WHERE page_id = OLD.page_id; END`,
  ],
};
