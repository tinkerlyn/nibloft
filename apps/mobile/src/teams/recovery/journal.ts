import { readFileDeadlineScopes } from "../../policy/file-access";
import { editHeld, pageDeadlineCheck, pendingAccessChange } from "../../policy/pending";
import type { Change, ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import type { InkCommit } from "../../ink/store";
import { recoveryUnavailable, type DraftBinding, type RecoveryScope } from "./client";

export type InkTarget =
  { kind: "surface"; incarnation: string; generation: number; scope: string } | { kind: "file"; incarnation: string; fileId: string; sha256: string };
export type InkAdmission = Readonly<{
  scope: RecoveryScope;
  draftRef: string;
  session: string;
  pageId: string;
  target: InkTarget;
  itemId: string;
  current: () => boolean;
}>;

export function freshStroke(commit: InkCommit, admittedAt: number) {
  const [edit] = commit.edits;
  const began = commit.recoveryBeganAtMs;
  if (
    commit.scripted !== false ||
    commit.kind !== "stroke" ||
    typeof began !== "number" ||
    !Number.isFinite(began) ||
    began < admittedAt ||
    !Number.isFinite(commit.endedAtMs) ||
    began > commit.endedAtMs ||
    commit.edits.length !== 1 ||
    !edit ||
    edit.replace !== undefined ||
    edit.base !== undefined ||
    edit.restore !== undefined ||
    edit.items.length !== 1
  )
    return;
  return edit.items[0];
}

export function* captureContext(tx: ReadTransaction, replica: Replica, pageId: string, target: InkTarget) {
  const [row] = yield* tx.all<{ session: string; workspace: string; kind: string; role: string; manifest: string | null }>(
    `SELECT c.session, p.frame->>'workspaceId' AS workspace, p.frame->>'pageType' AS kind,
       w.frame->>'role' AS role, h.manifest
     FROM sync_catalog c JOIN sync_frames p ON p.key = 'page:' || ?
     JOIN sync_frames w ON w.key = 'space:' || (p.frame->>'workspaceId')
     LEFT JOIN surface_ink_heads h ON h.page_id = p.frame->>'id'
     WHERE c.reset IS NULL AND c.watermark->>'incarnation' = ? AND NOT EXISTS (SELECT 1 FROM sync_recovery)
       AND p.frame->>'kind' = 'page' AND coalesce(p.frame->>'locked', 0) = 0`,
    [pageId, target.incarnation],
  );
  if (!row || (row.role !== "owner" && row.role !== "editor") || (yield* editHeld(tx, "ink", pageId))) return;
  if (target.kind === "surface") {
    const [scope] = yield* tx.all(
      `SELECT 1 FROM json_each(?, '$.scopes') WHERE value->>'id' = ? AND value->>'deletedAt' IS NULL
       AND json_extract(?, '$.actions.edit') = 1 AND json_extract(?, '$.epoch.generation') = ?
       AND json_extract(?, '$.epoch.incarnation') = ?`,
      [row.manifest, target.scope, row.manifest, row.manifest, target.generation, row.manifest, target.incarnation],
    );
    if (!scope || !["notebook", "whiteboard"].includes(row.kind)) return;
  } else {
    if (
      row.kind !== "file" ||
      !(yield* tx.all("SELECT 1 FROM file_ink_reads WHERE page_id = ? AND incarnation = ? AND file_id = ? AND file_sha256 = ?", [
        pageId,
        target.incarnation,
        target.fileId,
        target.sha256,
      ])).length ||
      (yield* tx.all("SELECT 1 FROM file_page_outbox WHERE intent->>'localPageId' = ?", [pageId])).length
    )
      return;
  }
  const permitted = yield* pageDeadlineCheck(tx, replica, pageId, row.session);
  if (!permitted()) return;
  const enrolled = yield* readFileDeadlineScopes(tx);
  return { session: row.session, workspace: row.workspace, permitted, bounded: enrolled.includes("") && enrolled.includes(row.workspace) };
}

export function* bindNewInk(tx: WriteTransaction, replica: Replica, intent: InkAdmission, journalId: string): Task<void> {
  const { scope, draftRef, session, pageId, target, itemId } = intent;
  if (!intent.current()) return;
  const context = yield* captureContext(tx, replica, pageId, target);
  if (!intent.current() || !context?.permitted() || context.session !== session || context.workspace !== scope.workspaceId) return;
  yield* tx.run(
    { table: "team_ink_drafts", key: draftRef },
    `INSERT INTO team_ink_drafts(draft_ref, instance_id, team_id, workspace_id, scope_id, session_id, kind, page_id, journal_id, item_id, scope_item, target)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    [
      draftRef,
      scope.instanceId,
      scope.teamId,
      scope.workspaceId,
      scope.scopeId,
      session,
      target.kind,
      pageId,
      journalId,
      itemId,
      target.kind === "surface" ? target.scope : null,
      JSON.stringify(target),
    ],
  );
}

/** Retire local approval references on a positively observed physical replacement. */
export function* invalidateDraftTarget(tx: WriteTransaction, pageId: string) {
  if ((yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = 'team_ink_drafts'")).length)
    yield* tx.run({ table: "team_ink_drafts" }, "DELETE FROM team_ink_drafts WHERE page_id = ?", [pageId]);
}

export type LockedStroke = { binding: DraftBinding; kind: InkTarget["kind"]; pageId: string; session: string };
type DraftRow = Record<"draft_ref" | "instance_id" | "team_id" | "workspace_id" | "scope_id" | "session_id" | "page_id" | "journal_id" | "item_id", string> & {
  kind: InkTarget["kind"];
  scope_item: string | null;
};

const held = `EXISTS (SELECT 1 FROM ink_recovery i JOIN surface_ink_ops s ON i.kind = 'surface' AND i.sequence = s.sequence
               WHERE d.kind = 'surface' AND s.op_id = d.journal_id)
  OR EXISTS (SELECT 1 FROM ink_recovery i JOIN file_ink_commands f ON i.kind = 'file' AND i.sequence = f.sequence
             WHERE d.kind = 'file' AND f.id = d.journal_id)`;

function* isLocked(tx: ReadTransaction, row: DraftRow, replica: Replica) {
  if (yield* editHeld(tx, "ink", row.page_id)) return true;
  return !(yield* captureContextForReview(tx, replica, row));
}

function* captureContextForReview(tx: ReadTransaction, replica: Replica, row: DraftRow) {
  const [page] = yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + row.page_id]);
  if (!page) return false;
  const decoded = JSON.parse(page.frame) as { role?: string; locked?: boolean };
  const roles = row.kind === "file" ? ["commenter", "editor", "full"] : ["editor", "full"];
  if (decoded.locked || !roles.includes(decoded.role ?? "")) return false;
  return (yield* pageDeadlineCheck(tx, replica, row.page_id, row.session_id))();
}

function reference(row: DraftRow): LockedStroke {
  return {
    binding: { draftRef: row.draft_ref, instanceId: row.instance_id, teamId: row.team_id, workspaceId: row.workspace_id, scopeId: row.scope_id },
    kind: row.kind,
    pageId: row.page_id,
    session: row.session_id,
  };
}

function* matching(tx: ReadTransaction, replica: Replica, instanceId: string, ref?: string) {
  if (replica.restoredFromBackup) return [];
  const rows = yield* tx.all<DraftRow>(
    `SELECT d.* FROM team_ink_drafts d WHERE d.instance_id = ? AND (? IS NULL OR d.draft_ref = ?)
       AND ((${held}) OR EXISTS (SELECT 1 FROM replica_cursors WHERE stream = 'sync-pending-access' AND scope = 'sync-pending-access:ink:' || d.page_id))
     ORDER BY d.rowid`,
    [instanceId, ref ?? null, ref ?? null],
  );
  const locked: DraftRow[] = [];
  for (const row of rows) if (yield* isLocked(tx, row, replica)) locked.push(row);
  return locked;
}

export function* listLockedInk(tx: ReadTransaction, replica: Replica, instanceId: string) {
  return (yield* matching(tx, replica, instanceId)).map(reference);
}

function* currentRow(tx: ReadTransaction, replica: Replica, draft: LockedStroke) {
  const [row] = yield* matching(tx, replica, draft.binding.instanceId, draft.binding.draftRef);
  if (!row || JSON.stringify(reference(row)) !== JSON.stringify(draft)) throw recoveryUnavailable();
  return row;
}

export function* assertDraft(tx: ReadTransaction, replica: Replica, draft: LockedStroke) {
  yield* currentRow(tx, replica, draft);
}

/** Access the original journal only after a live approval. The index never stores stroke bytes. */
export function* readApprovedInk(tx: ReadTransaction, replica: Replica, draft: LockedStroke) {
  const row = yield* currentRow(tx, replica, draft);
  const surface = row.kind === "surface";
  const [entry] = yield* tx.all<{ payload: string }>(
    surface
      ? "SELECT mutations AS payload FROM surface_ink_ops WHERE op_id = ? AND page_id = ?"
      : `SELECT value AS payload FROM file_ink_commands WHERE id = ? AND page_id = ? AND type = 'create' AND base_rev IS NULL AND "after" IS NULL`,
    [row.journal_id, row.page_id],
  );
  if (!entry) throw recoveryUnavailable();
  return { payload: entry.payload, itemId: row.item_id, scope: row.scope_item };
}

export function affectsRecovery({ table, key }: Change, pageId: string, draftRef?: string) {
  if (table === "sync_frames") return !key || key === "page:" + pageId || key.startsWith("space:");
  if (table === "ink_access" || table === pendingAccessChange || table === "ink_purge" || table === "file_ink_reads" || table === "surface_ink_heads")
    return !key || key === pageId;
  return (
    ["sync_catalog", "sync_recovery", "surface_ink_ops", "file_ink_commands"].includes(table) ||
    (table === "team_ink_drafts" && (!draftRef || !key || key === draftRef))
  );
}
