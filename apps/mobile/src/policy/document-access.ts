import type { MobileCatalogEntry } from "../reuse/contracts";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { confirmsPersonalWorkspace, devicePolicyCheck } from "./file-access";

type Frame = Extract<MobileCatalogEntry, { type: "page" }>;
type Workspace = Extract<MobileCatalogEntry, { type: "space" }>;
type Target = { pageId: string; workspaceId?: string; databaseId?: string; trashRoot?: string; personalRecovery?: boolean; awaitingCreate?: boolean; generation?: string | null };

export type HeldDocument = { page_id: string; workspace_id: string | null; database_id: string | null; generation: string | null };

export const documentEditHolds = "document_edit_holds";
export const visibleDocumentEdits = (page: string) =>
  `NOT EXISTS (SELECT 1 FROM ${documentEditHolds} h WHERE h.page_id = ${page})`;

// Older account recovery could erase the catalog while leaving the original editor rows.
export const documentJournalGenerations = `
  SELECT page_id, count(DISTINCT generation) AS count, min(generation) AS generation
  FROM (
    SELECT page_id, generation FROM document_edits
    UNION ALL SELECT page_id, generation FROM document_drafts WHERE retired = 0
  )
  GROUP BY page_id`;

export function* supportsDocumentHolds(tx: ReadTransaction) {
  return !!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE name = ?", [documentEditHolds])).length;
}

export function* documentEditsHeld(tx: ReadTransaction, pageId: string) {
  return (yield* supportsDocumentHolds(tx)) &&
    !!(yield* tx.all(`SELECT 1 FROM ${documentEditHolds} WHERE page_id = ?`, [pageId])).length;
}

export function* hasDocumentEditHolds(tx: ReadTransaction) {
  return (yield* supportsDocumentHolds(tx)) && !!(yield* tx.all(`SELECT 1 FROM ${documentEditHolds} LIMIT 1`)).length;
}

export function* readHeldDocuments(tx: ReadTransaction): Task<HeldDocument[]> {
  if (!(yield* supportsDocumentHolds(tx))) return [];
  return yield* tx.all<HeldDocument>(`SELECT page_id, workspace_id, database_id, generation FROM ${documentEditHolds} ORDER BY page_id`);
}

type PersonalOrigin = { page_id: string; workspace_id: string; session: string; generation: string };

// Only an edit begun under positively identified personal ownership can qualify.
// The first unbound edit in a batch keeps the rest of that batch unbound.
export function* recordPersonalDocumentOrigin(
  tx: WriteTransaction, replica: Replica, pageId: string, session: string, generation: string,
) {
  if (!(yield* supportsDocumentHolds(tx))) return;
  const [origin] = yield* tx.all<PersonalOrigin>("SELECT * FROM document_personal_origins WHERE page_id = ?", [pageId]);
  const [target] = yield* tx.all<{ workspace_id: string }>(
    `SELECT p.frame->>'workspaceId' AS workspace_id FROM sync_frames p
     JOIN sync_frames s ON s.key = 'space:' || (p.frame->>'workspaceId')
     JOIN sync_catalog c ON c.session = ? AND c.watermark->>'incarnation' = ? AND c.reset IS NULL
     WHERE p.key = 'page:' || ? AND p.frame->>'role' IN ('full', 'editor') AND s.frame->>'role' = 'owner'`,
    [session, generation, pageId],
  );
  const workspaceId = target?.workspace_id;
  const verified = !!workspaceId && confirmsPersonalWorkspace(replica, session, generation, workspaceId);
  if (verified && origin?.workspace_id === workspaceId && origin.session === session && origin.generation === generation) return;
  if (origin) yield* tx.run({ table: "document_personal_origins", key: pageId }, "DELETE FROM document_personal_origins WHERE page_id = ?", [pageId]);
  if (!verified) return;
  const hasPending = yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_updates WHERE page_id = ?1 AND origin = 'local' AND acknowledged = 0)
       OR EXISTS (SELECT 1 FROM document_edits WHERE page_id = ?1)
       OR EXISTS (SELECT 1 FROM document_draft_edits WHERE page_id = ?1)
       OR EXISTS (SELECT 1 FROM sync_detached_updates WHERE page_id = ?1)
       OR EXISTS (SELECT 1 FROM document_drafts WHERE page_id = ?1 AND retired = 0 AND recovery_text <> '')`,
    [pageId],
  );
  if (!hasPending.length) {
    yield* tx.run({ table: "document_personal_origins", key: pageId },
      "INSERT INTO document_personal_origins VALUES (?, ?, ?, ?)", [pageId, workspaceId, session, generation]);
  }
}

export function* personalDocumentsForSignOut(tx: ReadTransaction, replica: Replica, session: string, generation: string) {
  if (!(yield* supportsDocumentHolds(tx))) return [];
  const permits = yield* devicePolicyCheck(tx, replica, session, true);
  const origins = yield* tx.all<PersonalOrigin>(
    `SELECT o.* FROM document_personal_origins o
     JOIN sync_frames p ON p.key = 'page:' || o.page_id AND p.frame->>'workspaceId' = o.workspace_id
     JOIN sync_frames s ON s.key = 'space:' || o.workspace_id
     WHERE o.session = ? AND o.generation = ? AND p.frame->>'role' IN ('full', 'editor')
       AND s.frame->>'role' = 'owner' AND ${visibleDocumentEdits("o.page_id")}`,
    [session, generation],
  );
  return origins.filter(({ workspace_id }) => permits(["", workspace_id]) && confirmsPersonalWorkspace(replica, session, generation, workspace_id));
}

/** Recheck the live deadline at dispatch even when the timer's storage write is waiting. */
export function* documentDeadlineGuard(tx: ReadTransaction, replica: Replica, pageId: string, session: string, replay = true) {
  const check = yield* devicePolicyCheck(tx, replica, session, replay);
  if (!(yield* supportsDocumentHolds(tx))) return () => check([""]);
  const [scope] = yield* tx.all<{ workspace_id: string }>(
    `SELECT space.frame->>'id' AS workspace_id FROM sync_frames space WHERE space.key = 'space:' || coalesce(
       (SELECT frame->>'workspaceId' FROM sync_frames WHERE key = 'page:' || ?),
       (SELECT db.frame->>'workspaceId' FROM document_row_sources r JOIN sync_frames db ON db.key = 'page:' || r.database_id WHERE r.page_id = ?),
       (SELECT min(db.frame->>'workspaceId') FROM database_frames r JOIN database_selections s ON s.key = r.selection AND s.database_id = r.source
         JOIN sync_frames db ON db.key = 'page:' || r.source
         WHERE r.kind = 'row' AND r.subject = ? AND s.owner_page IS NULL HAVING count(DISTINCT db.frame->>'workspaceId') = 1),
       (SELECT q.command->>'$.payload.workspaceId' FROM document_drafts d JOIN sync_outbox q ON q.id = d.create_id WHERE d.page_id = ?),
       (SELECT workspace_id FROM document_trash WHERE page_id = ?)
     )`,
    [pageId, pageId, pageId, pageId, pageId],
  );
  const scopes = scope ? ["", scope.workspace_id] : [""];
  return () => check(scopes);
}

export function* releaseDocumentEdits(tx: WriteTransaction, id: string) {
  yield* tx.run({ table: documentEditHolds, key: id }, `DELETE FROM ${documentEditHolds} WHERE page_id = ?`, [id]);
}

/** Preserve the original scope even if a later catalog omits it or lists the page elsewhere. */
export function* holdDocumentEdits(tx: WriteTransaction, target: Target, generation?: string) {
  return !!(yield* tx.run(
    { table: documentEditHolds, key: target.pageId },
    `INSERT OR IGNORE INTO ${documentEditHolds} (page_id, workspace_id, database_id, generation) VALUES (?, ?, ?, ?)`,
    [target.pageId, target.workspaceId ?? null, target.databaseId ?? null, target.generation === undefined ? generation ?? null : target.generation],
  )).changes;
}

function frameAuthority(frames: readonly MobileCatalogEntry[]) {
  const pages = new Map<string, Frame>();
  const workspaces = new Map<string, Workspace>();
  const trash = new Map<string, string>();
  let home: string | null = null;
  for (const frame of frames) {
    if (frame.type === "page") pages.set(frame.id, frame);
    if (frame.type === "space") workspaces.set(frame.id, frame);
    if (frame.type === "sidebar") {
      home = frame.homePageId;
      for (const entry of frame.trash?.pages ?? []) trash.set(entry.id, entry.workspaceId);
    }
  }
  // The account workspace is normally hidden from the catalog's space frames.
  const homePage = home && pages.get(home);
  const accountWorkspace = homePage && homePage.role === "full" && homePage.parentId === null &&
    homePage.tree === null && !workspaces.has(homePage.workspaceId) ? homePage.workspaceId : undefined;
  const isPersonal = (id: string | undefined) => !!id && (id === accountWorkspace || workspaces.get(id)?.kind === "account");
  return { pages, workspaces, trash, isPersonal };
}

type Authority = ReturnType<typeof frameAuthority>;
export function documentWorkspaceInCatalog(frames: readonly MobileCatalogEntry[], pageId: string) {
  const access = frameAuthority(frames);
  return access.pages.get(pageId)?.workspaceId ?? access.trash.get(pageId);
}

export function personalDocumentInCatalog(frames: readonly MobileCatalogEntry[], pageId: string) {
  const access = frameAuthority(frames);
  return access.isPersonal(access.pages.get(pageId)?.workspaceId ?? access.trash.get(pageId));
}

export function* confirmsPersonalDocument(tx: ReadTransaction, pageId: string) {
  if (!(yield* supportsDocumentHolds(tx))) return false;
  const [scope] = yield* tx.all<{ database_id: string | null; workspace_id: string | null }>(
    `SELECT coalesce((SELECT database_id FROM document_row_sources WHERE page_id = ?1),
                     (SELECT database_id FROM document_drafts WHERE page_id = ?1)) AS database_id,
            (SELECT workspace_id FROM document_trash WHERE page_id = ?1) AS workspace_id`, [pageId],
  );
  const frames = yield* tx.all<{ frame: string }>(
    `SELECT frame FROM sync_frames WHERE key IN (?, ?, 'sidebar') OR key LIKE 'space:%'
       OR key = (SELECT 'page:' || (frame->>'homePageId') FROM sync_frames WHERE key = 'sidebar')`,
    ["page:" + pageId, scope?.database_id ? "page:" + scope.database_id : null],
  );
  const access = frameAuthority(frames.map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry));
  return access.isPersonal(access.pages.get(pageId)?.workspaceId ?? access.trash.get(pageId) ??
    (scope?.database_id ? access.pages.get(scope.database_id)?.workspaceId ?? access.trash.get(scope.database_id) : undefined) ??
    scope?.workspace_id ?? undefined);
}

function* pendingTargets(tx: ReadTransaction, access: Authority): Task<Target[]> {
  const rows = yield* tx.all<{
    page_id: string; database_id: string | null; workspace_id: string | null; trash_root: string | null;
    personal: number; creating: number; journal_count: number | null; journal_generation: string | null;
  }>(
    `WITH pending(page_id, personal) AS (
       SELECT page_id, 0 FROM document_updates WHERE origin = 'local' AND acknowledged = 0
       UNION ALL SELECT page_id, 0 FROM document_edits
       UNION ALL SELECT page_id, 0 FROM document_draft_edits
       UNION ALL SELECT page_id, 0 FROM document_drafts WHERE retired = 0 AND recovery_text <> ''
       UNION ALL SELECT page_id, personal_recovery FROM sync_detached_updates
     )
     SELECT p.page_id, coalesce(d.database_id, r.database_id, t.database_id, (
       SELECT CASE WHEN count(DISTINCT f.source) = 1 THEN min(f.source) END
       FROM database_frames f JOIN database_selections s ON s.key = f.selection AND s.database_id = f.source
       WHERE f.kind = 'row' AND f.subject = p.page_id AND s.owner_page IS NULL
     )) AS database_id, t.root AS trash_root, p.personal, q.state IN ('queued', 'sent') AS creating,
       journal.count AS journal_count, journal.generation AS journal_generation,
       coalesce(t.workspace_id, CASE WHEN q.command->>'type' = 'page.create' THEN q.command->>'$.payload.workspaceId' END) AS workspace_id
     FROM (SELECT page_id, min(personal) AS personal FROM pending GROUP BY page_id) p
     LEFT JOIN document_drafts d USING (page_id)
     LEFT JOIN document_row_sources r USING (page_id)
     LEFT JOIN document_trash t USING (page_id)
     LEFT JOIN sync_outbox q ON q.id = d.create_id
     LEFT JOIN (${documentJournalGenerations}) journal USING (page_id)`,
  );
  return rows.map(({ page_id, database_id, workspace_id, trash_root, personal, creating, journal_count, journal_generation }) => {
    const page = access.pages.get(page_id);
    const databaseId = database_id ?? (page?.kind === "row" ? page.parentId ?? undefined : undefined);
    return {
      pageId: page_id,
      databaseId,
      personalRecovery: !!personal,
      awaitingCreate: !!creating,
      generation: journal_count === null ? undefined : journal_count === 1 ? journal_generation : null,
      trashRoot: trash_root ?? undefined,
      workspaceId: page?.workspaceId ?? access.trash.get(page_id) ??
        (databaseId ? access.pages.get(databaseId)?.workspaceId ?? access.trash.get(databaseId) : undefined) ??
        (trash_root ? access.trash.get(trash_root) : undefined) ??
        workspace_id ?? undefined,
    };
  });
}

function canEdit(frame: Frame | undefined) {
  return frame?.role === "full" || frame?.role === "editor";
}

/** A resource refusal can arrive before the catalog that explains it. */
export function* fenceRefusedDocument(
  tx: WriteTransaction, pageId: string, frames: readonly MobileCatalogEntry[], generation: string | undefined,
) {
  if (!(yield* supportsDocumentHolds(tx))) return false;
  if (yield* documentEditsHeld(tx, pageId)) return true;
  const access = frameAuthority(frames);
  const target = (yield* pendingTargets(tx, access)).find((candidate) => candidate.pageId === pageId);
  if (!target || target.personalRecovery || access.isPersonal(target.workspaceId)) return false;
  yield* holdDocumentEdits(tx, target, generation);
  return true;
}

function remainsInTrash(target: Target, old: Authority, current: Authority) {
  const { workspaceId } = target;
  for (let id = target.trashRoot ?? target.pageId, depth = 0; id && depth < 1_000; depth++) {
    if (current.trash.get(id) === workspaceId) return true;
    id = old.pages.get(id)?.parentId ?? "";
  }
  return false;
}

/** Snapshot omission can mean a revoked grant, a deletion, or an uncatalogued row. */
export function* fenceCatalogDocuments(
  tx: WriteTransaction, before: readonly MobileCatalogEntry[], after: readonly MobileCatalogEntry[], generation?: string,
) {
  if (!(yield* supportsDocumentHolds(tx))) return [];
  const old = frameAuthority(before);
  const current = frameAuthority(after);
  const fenced: string[] = [];
  for (const target of yield* pendingTargets(tx, old)) {
    const workspaceId = target.workspaceId;
    if (target.personalRecovery) continue;
    const priorSpace = workspaceId ? old.workspaces.get(workspaceId) : undefined;
    const liveSpace = workspaceId ? current.workspaces.get(workspaceId) : undefined;
    const previous = old.pages.get(target.pageId);
    const page = current.pages.get(target.pageId);
    const database = target.databaseId ? current.pages.get(target.databaseId) : undefined;
    if (old.isPersonal(workspaceId) && current.isPersonal(workspaceId) &&
      (!page || page.workspaceId === workspaceId) && (!database || database.workspaceId === workspaceId)) continue;
    const workspaceLost = priorSpace && (!liveSpace ||
      ((priorSpace.role === "owner" || priorSpace.role === "editor") && liveSpace.role !== "owner" && liveSpace.role !== "editor"));
    const pageGranted = page && canEdit(page) && (!workspaceId || workspaceId === page.workspaceId);
    const rowMayRemain = !previous && !page && canEdit(database) && database?.workspaceId === workspaceId;
    const stillInTrash = !page && !!liveSpace && remainsInTrash(target, old, current);
    const draftMayRemain = target.awaitingCreate && !previous && !page && !target.databaseId && !!liveSpace &&
      (liveSpace.role === "owner" || liveSpace.role === "editor");
    if (!workspaceLost && (pageGranted || rowMayRemain || stillInTrash || draftMayRemain)) continue;
    yield* holdDocumentEdits(tx, target, generation);
    fenced.push(target.pageId);
  }
  return fenced;
}

/** A reset invalidates the old projection while the new grant snapshot is in flight. */
export function* fenceDocumentsForGrantReset(tx: WriteTransaction, frames: readonly MobileCatalogEntry[], generation?: string) {
  if (!(yield* supportsDocumentHolds(tx))) return;
  const access = frameAuthority(frames);
  for (const target of yield* pendingTargets(tx, access)) {
    if (target.personalRecovery || access.isPersonal(target.workspaceId)) continue;
    yield* holdDocumentEdits(tx, target, generation);
  }
}

export function* fenceDocumentsForPolicy(
  tx: WriteTransaction, replica: Replica, frames: readonly MobileCatalogEntry[],
  scope: { session?: string; generation?: string; accessEnded?: boolean; recovery?: boolean; isolatedPersonalRecovery?: boolean },
) {
  if (!(yield* supportsDocumentHolds(tx))) return [];
  const access = frameAuthority(frames);
  const check = yield* devicePolicyCheck(tx, replica, scope.session, false);
  const fenced: string[] = [];
  for (const target of yield* pendingTargets(tx, access)) {
    if (scope.isolatedPersonalRecovery && target.personalRecovery) continue;
    const workspace = target.workspaceId ? access.workspaces.get(target.workspaceId) : undefined;
    const scopes = workspace ? ["", workspace.id] : [""];
    if (check(scopes) && (!(scope.accessEnded || scope.recovery) || target.personalRecovery || access.isPersonal(target.workspaceId))) continue;
    if (yield* holdDocumentEdits(tx, target, scope.generation)) fenced.push(target.pageId);
    else {
      const cached = yield* tx.all(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM download_pages WHERE page_id = ?1)
           OR EXISTS (SELECT 1 FROM document_snapshots WHERE page_id = ?1)
           OR EXISTS (SELECT 1 FROM document_updates WHERE page_id = ?1 AND acknowledged = 1)
           OR EXISTS (SELECT 1 FROM replica_search_entries WHERE page_id = ?1 AND source <> 'retired')
           OR EXISTS (SELECT 1 FROM sync_page_staging WHERE page_id = ?1)`,
        [target.pageId],
      );
      if (cached.length) fenced.push(target.pageId);
    }
  }
  return fenced;
}
