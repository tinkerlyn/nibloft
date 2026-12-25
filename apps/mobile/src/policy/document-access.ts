import type { MobileCatalogEntry } from "../reuse/contracts";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { confirmsPersonalAccount, confirmsPersonalWorkspace, devicePolicyCheck } from "./file-access";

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

/** Every page with unsent work; `personal` marks text already isolated from a personal page. */
const pendingDocumentWork = `
  SELECT page_id, 0 AS personal FROM document_updates WHERE origin = 'local' AND acknowledged = 0
  UNION ALL SELECT page_id, 0 FROM document_edits
  UNION ALL SELECT page_id, 0 FROM document_draft_edits
  UNION ALL SELECT page_id, 0 FROM document_drafts WHERE retired = 0 AND recovery_text <> ''
  UNION ALL SELECT page_id, personal_recovery FROM sync_detached_updates`;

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

/**
 * The workspace the stored catalog shows a page in, while this account may edit it there; NULL otherwise. The page's own
 * frame decides. A database row the catalog does not list itself is in its database's workspace: the database whose
 * current source projection lists it (as `readableRows` in downloads/store.ts reads it, which imports this module), or,
 * while no projection lists it yet, the one its draft creates it in. Databases that disagree say nothing.
 */
const editableWorkspace = (page: string) => `CASE
  WHEN EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || ${page})
    THEN (SELECT frame->>'workspaceId' FROM sync_frames WHERE key = 'page:' || ${page} AND frame->>'role' IN ('full', 'editor'))
  WHEN EXISTS (${listingDatabases(page)})
    THEN (SELECT CASE WHEN count(DISTINCT workspace_id) = 1 AND min(editable) = 1 THEN min(workspace_id) END FROM (${listingDatabases(page)}))
  ELSE (SELECT db.frame->>'workspaceId' FROM document_drafts d JOIN sync_outbox q ON q.id = d.create_id AND q.state <> 'not_sent'
    JOIN sync_frames db ON db.key = 'page:' || d.database_id AND db.frame->>'kind' = 'database' AND db.frame->>'role' IN ('full', 'editor')
    WHERE d.page_id = ${page} AND d.retired = 0)
END`;
const listingDatabases = (page: string) => `
  SELECT db.frame->>'workspaceId' AS workspace_id, coalesce(db.frame->>'role' IN ('full', 'editor'), 0) AS editable
  FROM database_selections s JOIN sync_catalog c ON c.singleton = 1 AND c.reset IS NULL AND c.session = s.session AND c.watermark->>'incarnation' = s.generation
  JOIN sync_frames db ON db.key = 'page:' || s.database_id AND db.frame->>'kind' = 'database'
  CROSS JOIN database_frames r ON r.selection = s.key AND r.kind = 'row' AND r.source = s.database_id
  WHERE s.state IS NOT NULL AND s.owner_page IS NULL AND s.row_scope IS NULL AND r.subject = ${page}`;

type PersonalOrigin = { page_id: string; workspace_id: string; session: string; generation: string };

/**
 * Whether this account owns the workspace itself: a listed space its live policy confirms, or the hidden workspace of
 * its Home. The check reads the live policy each time it is called, so a write can repeat it as it commits.
 */
export function* personalWorkspaceCheck(
  tx: ReadTransaction, replica: Replica, session: string, generation: string, workspaceId: string,
): Task<() => boolean> {
  const [scope] = yield* tx.all<{ role: string | null; home: number }>(
    `SELECT s.frame->>'role' AS role, s.key IS NULL AND EXISTS (
       SELECT 1 FROM sync_frames sidebar JOIN sync_frames home ON home.key = 'page:' || (sidebar.frame->>'homePageId')
       WHERE sidebar.key = 'sidebar' AND home.frame->>'workspaceId' = ?1 AND home.frame->>'role' = 'full'
         AND home.frame->>'parentId' IS NULL AND home.frame->>'tree' IS NULL
     ) AS home
     FROM sync_catalog c LEFT JOIN sync_frames s ON s.key = 'space:' || ?1
     WHERE c.session = ?2 AND c.watermark->>'incarnation' = ?3 AND c.reset IS NULL`,
    [workspaceId, session, generation],
  );
  if (scope?.home) return () => confirmsPersonalAccount(replica, session, generation);
  if (scope?.role === "owner") return () => confirmsPersonalWorkspace(replica, session, generation, workspaceId);
  return () => false;
}

// Only an edit begun under positively identified personal ownership can qualify.
// The first unbound edit in a batch keeps the rest of that batch unbound.
// Returns whether every pending edit of the page qualifies, the one about to be written included.
export function* recordPersonalDocumentOrigin(
  tx: WriteTransaction, replica: Replica, pageId: string, session: string, generation: string,
): Task<boolean> {
  if (!(yield* supportsDocumentHolds(tx))) return false;
  const [target] = yield* tx.all<{ workspace_id: string | null }>(`SELECT ${editableWorkspace("?1")} AS workspace_id`, [pageId]);
  const workspaceId = target?.workspace_id;
  const verified = !!workspaceId && (yield* personalWorkspaceCheck(tx, replica, session, generation, workspaceId))();
  return yield* bindPersonalOrigin(tx, pageId, verified ? workspaceId : undefined, session, generation);
}

/** `workspaceId`: the account's own workspace the edit about to be written was typed in, if that is confirmed. */
function* bindPersonalOrigin(
  tx: WriteTransaction, pageId: string, workspaceId: string | undefined, session: string, generation: string,
): Task<boolean> {
  const [origin] = yield* tx.all<PersonalOrigin>("SELECT * FROM document_personal_origins WHERE page_id = ?", [pageId]);
  if (workspaceId && origin?.workspace_id === workspaceId && origin.session === session && origin.generation === generation) return true;
  if (origin) yield* tx.run({ table: "document_personal_origins", key: pageId }, "DELETE FROM document_personal_origins WHERE page_id = ?", [pageId]);
  if (!workspaceId) return false;
  const hasPending = yield* tx.all(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM document_updates WHERE page_id = ?1 AND origin = 'local' AND acknowledged = 0)
       OR EXISTS (SELECT 1 FROM document_edits WHERE page_id = ?1)
       OR EXISTS (SELECT 1 FROM document_draft_edits WHERE page_id = ?1)
       OR EXISTS (SELECT 1 FROM sync_detached_updates WHERE page_id = ?1)
       OR EXISTS (SELECT 1 FROM document_drafts WHERE page_id = ?1 AND retired = 0 AND recovery_text <> '')`,
    [pageId],
  );
  if (hasPending.length) return false;
  yield* tx.run({ table: "document_personal_origins", key: pageId },
    "INSERT INTO document_personal_origins VALUES (?, ?, ?, ?)", [pageId, workspaceId, session, generation]);
  return true;
}

/** After Discard: the record goes with the last unsent work of the page it was about. */
export function* forgetSettledOrigin(tx: WriteTransaction, pageId: string): Task<void> {
  if (!(yield* supportsDocumentHolds(tx))) return;
  yield* tx.run({ table: "document_personal_origins", key: pageId },
    `DELETE FROM document_personal_origins WHERE page_id = ?1 AND NOT EXISTS (SELECT 1 FROM (${pendingDocumentWork}) WHERE page_id = ?1)`, [pageId]);
}

/**
 * Whether every pending edit of a page that is still there began in a workspace of the account's own, by the record
 * each edit left (`recordPersonalDocumentOrigin`), and that workspace is confirmed as its own now. A write that
 * replaces rows by the text typed into them has to ask before it deletes them: afterwards nothing can prove it.
 */
export function* confirmsPersonalOrigin(
  tx: ReadTransaction, replica: Replica, pageId: string, { session, generation }: { session: string; generation: string },
): Task<boolean> {
  if (!(yield* supportsDocumentHolds(tx))) return false;
  const [origin] = yield* tx.all<{ workspace_id: string }>(
    `SELECT o.workspace_id FROM document_personal_origins o
     WHERE o.page_id = ? AND o.session = ? AND o.generation = ? AND o.workspace_id = ${editableWorkspace("o.page_id")}`,
    [pageId, session, generation],
  );
  return !!origin && (yield* personalWorkspaceCheck(tx, replica, session, generation, origin.workspace_id))();
}

export type HeldPersonalWork = {
  /** All of it is text already isolated from personal pages. It is shown and exported, never sent. */
  recovered: boolean;
  /** The workspace every edit of it began in, confirmed as personal at each edit in this session and generation. */
  origin?: string;
};

/** Whether all of the page's unsent work is text already isolated from the account's own pages. No fence locks it either. */
export function* onlyPersonalRecovery(tx: ReadTransaction, pageId: string): Task<boolean> {
  if (!(yield* supportsDocumentHolds(tx))) return false;
  const [work] = yield* tx.all<{ personal: number | null }>(`SELECT min(personal) AS personal FROM (${pendingDocumentWork}) WHERE page_id = ?`, [pageId]);
  return work?.personal === 1;
}

/** What this iPad recorded about held work typed in the account's own workspaces. Work of unknown origin has no entry. */
export function* readHeldPersonalWork(tx: ReadTransaction, session: string, generation: string): Task<Map<string, HeldPersonalWork>> {
  const rows = yield* tx.all<{ page_id: string; recovered: number; origin: string | null }>(
    `SELECT h.page_id, p.personal AS recovered, o.workspace_id AS origin
     FROM ${documentEditHolds} h JOIN (SELECT page_id, min(personal) AS personal FROM (${pendingDocumentWork}) GROUP BY page_id) p USING (page_id)
     LEFT JOIN document_personal_origins o ON o.page_id = h.page_id AND o.workspace_id = h.workspace_id AND o.session = ? AND o.generation = h.generation
       AND NOT EXISTS (SELECT 1 FROM sync_detached_updates d WHERE d.page_id = h.page_id AND d.personal_recovery = 0)
     WHERE h.generation = ? AND (p.personal = 1 OR o.page_id IS NOT NULL)`,
    [session, generation],
  );
  return new Map(rows.map(({ page_id, recovered, origin }) => [page_id, { recovered: recovered === 1, ...(origin !== null && { origin }) }]));
}

/** Edits released after their page moved between two personal workspaces belong to the one it is in now. */
export function* movePersonalDocumentOrigin(tx: WriteTransaction, pageId: string, workspaceId: string) {
  yield* tx.run({ table: "document_personal_origins", key: pageId },
    "UPDATE document_personal_origins SET workspace_id = ? WHERE page_id = ?", [workspaceId, pageId]);
}

/**
 * Pages whose unsent typing sign-out can isolate as recovery text: every pending edit began in a workspace confirmed as
 * the account's own in this session and generation, the page is still in it and keeps no isolated text of unknown origin.
 * That is a listed space, or the hidden workspace of Home, which has no space frame and no policy scope of its own. `confirmed` reads the live policy each
 * time, so the write can repeat it as it commits.
 */
export function* personalDocumentsForSignOut(
  tx: ReadTransaction, replica: Replica, session: string, generation: string,
): Task<{ pageId: string; confirmed: () => boolean }[]> {
  if (!(yield* supportsDocumentHolds(tx))) return [];
  const permits = yield* devicePolicyCheck(tx, replica, session, true);
  const origins = yield* tx.all<PersonalOrigin & { listed: number }>(
    `SELECT o.*, EXISTS (SELECT 1 FROM sync_frames s WHERE s.key = 'space:' || o.workspace_id) AS listed
     FROM document_personal_origins o
     WHERE o.session = ? AND o.generation = ? AND o.workspace_id = ${editableWorkspace("o.page_id")} AND ${visibleDocumentEdits("o.page_id")}
       AND NOT EXISTS (SELECT 1 FROM sync_detached_updates d WHERE d.page_id = o.page_id AND d.personal_recovery = 0)`,
    [session, generation],
  );
  const documents: { pageId: string; confirmed: () => boolean }[] = [];
  for (const { page_id, workspace_id, listed } of origins) {
    const owned = yield* personalWorkspaceCheck(tx, replica, session, generation, workspace_id);
    const scopes = listed ? ["", workspace_id] : [""];
    const confirmed = () => permits(scopes) && owned();
    if (confirmed()) documents.push({ pageId: page_id, confirmed });
  }
  return documents;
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

/** The authority of the stored frames that decide whose a page is: its own, its parent's, its database's, the spaces' and Home's. */
function* pageAuthority(tx: ReadTransaction, pageId: string, databaseId?: string | null): Task<Authority> {
  const frames = yield* tx.all<{ frame: string }>(
    `SELECT frame FROM sync_frames WHERE key IN (?1, ?2, 'sidebar') OR key LIKE 'space:%'
       OR key = (SELECT 'page:' || (frame->>'parentId') FROM sync_frames WHERE key = ?1)
       OR key = (SELECT 'page:' || (frame->>'homePageId') FROM sync_frames WHERE key = 'sidebar')`,
    ["page:" + pageId, databaseId ? "page:" + databaseId : null],
  );
  return frameAuthority(frames.map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry));
}

export function* confirmsPersonalDocument(tx: ReadTransaction, pageId: string) {
  if (!(yield* supportsDocumentHolds(tx))) return false;
  const [scope] = yield* tx.all<{ database_id: string | null; workspace_id: string | null }>(
    `SELECT coalesce((SELECT database_id FROM document_row_sources WHERE page_id = ?1),
                     (SELECT database_id FROM document_drafts WHERE page_id = ?1)) AS database_id,
            (SELECT workspace_id FROM document_trash WHERE page_id = ?1) AS workspace_id`, [pageId],
  );
  const access = yield* pageAuthority(tx, pageId, scope?.database_id);
  return access.isPersonal(access.pages.get(pageId)?.workspaceId ?? access.trash.get(pageId) ??
    (scope?.database_id ? access.pages.get(scope.database_id)?.workspaceId ?? access.trash.get(scope.database_id) : undefined) ??
    scope?.workspace_id ?? undefined);
}

function* pendingTargets(tx: ReadTransaction, access: Authority): Task<Target[]> {
  const rows = yield* tx.all<{
    page_id: string; database_id: string | null; workspace_id: string | null; trash_root: string | null;
    personal: number; creating: number; journal_count: number | null; journal_generation: string | null;
  }>(
    `WITH pending AS (${pendingDocumentWork})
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
    const parentId = page?.kind === "row" ? page.parentId ?? undefined : undefined;
    // The database a listed row is in now, before one the replica recorded earlier: the row can have moved since.
    const databaseId = parentId && access.pages.get(parentId)?.kind === "database" ? parentId : database_id ?? parentId;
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

/** `own`: the catalog alone tells that the workspace is the account's own, so that no end of access to a shared space locks it. */
export type DraftedDocument = { workspaceId: string; databaseId?: string; own?: true };

/** The space a page drafted on this iPad is in, and its database when it is a row. Nothing when its space is not known. */
export function* draftedDocumentScope(tx: ReadTransaction, pageId: string): Task<DraftedDocument | undefined> {
  if (!(yield* supportsDocumentHolds(tx))) return;
  const [draft] = yield* tx.all<{ database_id: string | null; workspace_id: string | null }>(
    `SELECT d.database_id, CASE WHEN q.command->>'type' = 'page.create' THEN q.command->>'$.payload.workspaceId' END AS workspace_id
     FROM document_drafts d LEFT JOIN sync_outbox q ON q.id = d.create_id WHERE d.page_id = ?`,
    [pageId],
  );
  const access = yield* pageAuthority(tx, pageId, draft?.database_id);
  const page = access.pages.get(pageId);
  const parentId = page?.kind === "row" ? page.parentId ?? undefined : undefined;
  // As `pendingTargets` has it: the database a listed row is in now comes before the one it was created in.
  const databaseId = parentId && access.pages.get(parentId)?.kind === "database" ? parentId : draft?.database_id ?? parentId;
  const workspaceId = page?.workspaceId ?? (databaseId ? access.pages.get(databaseId)?.workspaceId : undefined) ?? draft?.workspace_id ?? undefined;
  if (!workspaceId) return;
  return { workspaceId, ...(databaseId !== undefined && { databaseId }), ...(access.isPersonal(workspaceId) && { own: true as const }) };
}

/**
 * Whether nothing took the page away that would lock its unsent work, by the rules of `fenceCatalogDocuments`: it can
 * still be edited where it was, waits to be created there, or is in the trash of a space the account may still write in.
 * `ended`: access did end since (the draft retired with it), whatever the catalog lists by now.
 */
function* editsStand(tx: ReadTransaction, access: Authority, pageId: string, { workspaceId, databaseId }: DraftedDocument, ended: boolean): Task<boolean> {
  const role = access.workspaces.get(workspaceId)?.role;
  const writer = role === "owner" || role === "editor";
  // The trash holds a draft without locking it, but for a database row: one its database no longer lists is locked (`endAbsentRow`).
  if ((yield* tx.all("SELECT 1 FROM document_trash WHERE page_id = ?", [pageId])).length) return writer && databaseId === undefined;
  if (ended) return false;
  const page = access.pages.get(pageId);
  if (page) return canEdit(page) && page.workspaceId === workspaceId;
  const database = databaseId ? access.pages.get(databaseId) : undefined;
  if (canEdit(database) && database?.workspaceId === workspaceId) return true;
  return writer && (yield* tx.all(
    "SELECT 1 FROM document_drafts d JOIN sync_outbox q ON q.id = d.create_id WHERE d.page_id = ? AND q.state IN ('queued', 'sent')", [pageId],
  )).length > 0;
}

/**
 * Makes sure that a page is locked before a change is stored that was typed on it, in `target`, before access to it
 * ended, and whose save came after (`DocumentDrafts.keepOvertaken`). The write that ended access locked the page if it
 * had unsent work, and that lock stands as it is. With none it locked nothing, and the page is locked here, in the scope
 * the change was typed in, for the same exact proof to release. Nothing, with nothing locked, when the lock is of another
 * space or restore generation, the page became the account's own or is so no more, or no access ended: nothing may be
 * stored then. `personal`, of the change as it was typed (`recordPersonalDocumentOrigin`), and of all the page's unsent
 * work with it as the result.
 *
 * `expired`: the policy deadline has passed, which ends access whatever the catalog lists, and is all that locks a page
 * of the account's own (`own`). `checking`: the catalog awaits a grant check, which locks nothing by itself.
 */
export function* holdOvertakenDocument(
  tx: WriteTransaction,
  target: DraftedDocument & { pageId: string; session: string; generation: string; personal: boolean },
  state: { ended: boolean; expired: boolean; checking: boolean },
): Task<{ personal: boolean } | undefined> {
  if (!(yield* supportsDocumentHolds(tx))) return;
  const { pageId, workspaceId, databaseId, session, generation, own = false, personal } = target;
  const [hold] = yield* tx.all<HeldDocument>(`SELECT page_id, workspace_id, database_id, generation FROM ${documentEditHolds} WHERE page_id = ?`, [pageId]);
  if (hold) {
    if ((hold.workspace_id ?? workspaceId) !== workspaceId || (hold.generation ?? generation) !== generation) return;
  } else {
    if (!state.expired && (own || state.checking)) return;
    const access = yield* pageAuthority(tx, pageId, databaseId);
    if (access.isPersonal(workspaceId) !== own || (!state.expired && (yield* editsStand(tx, access, pageId, target, state.ended)))) return;
    yield* holdDocumentEdits(tx, target);
  }
  return { personal: yield* bindPersonalOrigin(tx, pageId, personal ? workspaceId : undefined, session, generation) };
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
    // A row the catalog listed itself (a favourite, one of the recents) follows its database once it is dropped from
    // those lists. The same write then asks the database's projection whether the row is still there (`settleDroppedRows`).
    const rowMayRemain = (!previous || previous.kind === "row") && !page && canEdit(database) && database?.workspaceId === workspaceId;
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
