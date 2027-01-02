import { isLinkCommand } from "../pageLinks/commands";
import type { MobileCatalogEntry } from "../reuse/contracts";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { resetStream } from "../storage/base/cursors";
import { guardCommit, storageTransaction } from "../storage/transaction";
import type { JournalCommand, LocalEffect } from "../sync/types";
import { noCopyRights, readCopyRights, type CopyRights, type NewRow } from "./copies";
import { devicePolicyCheck, fileDeadlineSalvage, workspacePluginCheck } from "./file-access";
import { readTimerDestination, timerDestinationGranted } from "../plugins/timer/tracking/destination";

const stream = "sync-pending-access";
export const pendingAccessChange = "sync_pending_access";
export const pendingAccessSalvage = {
  ...fileDeadlineSalvage,
  columns: ["stream", "scope"],
  where: `(${fileDeadlineSalvage.where}) OR stream = '${stream}'`,
};

type EditKind = "command" | "ink" | "capture" | "file-cell";
const prefix = (kind: EditKind) => stream + ":" + kind + ":";
const accessible = (kind: EditKind, id: string) =>
  `NOT EXISTS (SELECT 1 FROM replica_cursors a WHERE a.stream = '${stream}' AND a.scope = '${prefix(kind)}' || ${id})`;

export const visibleCommand = `NOT EXISTS (
  WITH RECURSIVE chain(id) AS (
    SELECT sync_outbox.id
    UNION
    SELECT d.value FROM chain JOIN sync_outbox prerequisite ON prerequisite.id = chain.id
    CROSS JOIN json_each(prerequisite.command, '$.dependsOn') d
  )
  SELECT 1 FROM chain WHERE NOT (${accessible("command", "chain.id")}))`;
export const visibleCapture = accessible("capture", "capture_queue.id");
export const visibleFileCell = (alias: string) => `${accessible("file-cell", alias + ".id")} AND NOT EXISTS (
  SELECT 1 FROM sync_outbox WHERE sync_outbox.id = ${alias}.command_id AND NOT (${visibleCommand})
)`;
/** Renaming or deleting a file of an item's section "Files" (`database_file_changes`), held like a file that is to be added. */
export const visibleFileChange = accessible("file-cell", "database_file_changes.id");
export const unappliedFileCell = `NOT EXISTS (
  SELECT 1 FROM sync_outbox WHERE sync_outbox.id = database_file_uploads.command_id AND sync_outbox.state = 'applied'
)`;
export const visibleInk = (column: string) => accessible("ink", column);

export function* editHeld(tx: ReadTransaction, kind: EditKind, id: string) {
  return !!(yield* tx.all("SELECT 1 FROM replica_cursors WHERE stream = ? AND scope = ?", [stream, prefix(kind) + id])).length;
}

export function* readPendingEditHolds(tx: ReadTransaction) {
  return (yield* tx.all<{ scope: string }>("SELECT scope FROM replica_cursors WHERE stream = ?", [stream])).map(({ scope }) => scope);
}

export function* rememberPendingEditHolds(tx: WriteTransaction, scopes: readonly string[]) {
  for (const scope of scopes) yield* resetStream(tx, { stream, scope });
}

export function* holdEdit(tx: WriteTransaction, kind: EditKind, id: string, held = true) {
  if ((yield* editHeld(tx, kind, id)) === held) return;
  const scope = prefix(kind) + id;
  const writer = storageTransaction(tx);
  if (held) yield* resetStream(tx, { stream, scope });
  else yield* writer.runInternal({ table: "replica_cursors", key: scope }, "DELETE FROM replica_cursors WHERE stream = ? AND scope = ?", [stream, scope]);
  writer.invalidate({ table: pendingAccessChange, key: id });
  writer.invalidate(
    kind === "ink"
      ? { table: "ink_access", key: id }
      : { table: kind === "capture" ? "capture_queue" : kind === "file-cell" ? "database_file_uploads" : "sync_outbox" },
  );
  if (kind === "file-cell") writer.invalidate({ table: "database_file_changes" });
}

type Page = Extract<MobileCatalogEntry, { type: "page" }>;
type Space = Extract<MobileCatalogEntry, { type: "space" }>;
type Role = "viewer" | "commenter" | "editor" | "full";
type Requirement = { page: string; role: Role; database?: string } | { some: readonly string[]; database: string } | { makes: NewRow } | { copies: string; database: string } | { space: string };
type Edit = { id: string; command: JournalCommand; effect: LocalEffect; state: string; reason?: string | null };

function timerDatabase(command: JournalCommand) {
  if (command.type === "timer.log" && typeof command.payload.input.databaseId === "string") return command.payload.input.databaseId;
}

function* timerWorkspaceAccess(tx: ReadTransaction, frames: readonly MobileCatalogEntry[], replica: Replica, session?: string) {
  const workspaces = new Map(frames.flatMap((frame) => frame.type === "page" ? [[frame.id, frame.workspaceId] as const] : []));
  const allowed = session === undefined ? () => false : yield* workspacePluginCheck(tx, replica, session, "timer");
  return (command: JournalCommand) => {
    const database = timerDatabase(command);
    const workspace = database && workspaces.get(database);
    return !workspace || allowed(workspace);
  };
}

// Older planners used access_changed for an absent local projection too.
const accessRefusals = new Set(["no_permission", "comment_page_gone", "row_unavailable"]);
const trashGrantCommands = new Set<JournalCommand["type"]>([
  "page.trash", "page.restore", "page.deletePermanently", "page.setCover", "favorite.add", "favorite.remove", "favorites.reorder",
]);
const roles: Record<Role, number> = { viewer: 0, commenter: 1, editor: 2, full: 3 };
const page = (id: string, role: Role = "editor", database?: string): Requirement => ({ page: id, role, database });
const space = (id: string): Requirement => ({ space: id });

function requirements({ command, effect }: Edit, pages: ReadonlyMap<string, Page>, parentOf: (id: string) => string | undefined): Requirement[] {
  switch (command.type) {
    case "gallery.create":
      return [space(command.payload.workspaceId), ...(command.payload.parentId ? [page(command.payload.parentId)] : [])];
    case "page.create":
      return command.payload.parentId ? [page(command.payload.parentId)] : [space(command.payload.workspaceId)];
    case "page.move": {
      const { id, parentId, workspaceId } = command.payload;
      const source = pages.get(id)?.workspaceId ?? parentOf(id);
      const destination = workspaceId ?? source;
      return [
        page(id, "full"),
        ...(parentId ? [page(parentId)] : destination ? [space(destination)] : []),
        ...(source && destination && source !== destination ? [space(source), space(destination)] : []),
      ];
    }
    case "page.trash":
    case "page.restore":
    case "page.deletePermanently":
      return [page(command.payload.id, "full")];
    case "page.duplicate": {
      const source = pages.get(command.payload.id);
      const placement = source?.parentId ? [page(source.parentId)] : source ? [space(source.workspaceId)] : [];
      return [page(command.payload.id, "viewer"), ...placement];
    }
    case "page.rename":
    case "page.setIcon":
    case "page.setCover":
      return [page(command.payload.id)];
    case "row.create":
      return [{ makes: command.payload }];
    case "property.create":
    case "property.update":
    case "property.setMeaning":
    case "property.delete":
    case "properties.reorder":
    case "properties.setTaskColumns":
      return [
        page("databaseId" in command.payload ? command.payload.databaseId : command.payload.id),
        ...(effect.rollupTarget ? [page(effect.rollupTarget, "viewer")] : []),
        ...(command.type === "property.create" && command.payload.type === "relation" && command.payload.config.databaseId
          ? [page(command.payload.config.databaseId, command.payload.twoWay ? "editor" : "viewer")]
          : []),
      ];
    case "row.duplicate":
      return [{ copies: command.payload.id, database: command.payload.databaseId }, page(command.payload.id, "viewer", command.payload.databaseId)];
    case "row.setCells":
      return [
        page(command.payload.id, "editor", command.payload.databaseId),
        ...Object.values(effect.twinProperties ?? {}).map(({ databaseId }) => page(databaseId, "viewer")),
      ];
    case "rows.setCells":
      return [{ some: command.payload.ids, database: command.payload.databaseId }];
    case "presentation.update":
      // Whoever may still read the database sees their own arrangement of it, in "Not sent" with the reason.
      return [page(command.payload.databaseId, "viewer")];
    case "view.create":
    case "view.update":
    case "view.delete":
      return command.payload.owner
        ? [page(command.payload.databaseId, "viewer"), page(command.payload.owner.pageId, "viewer")]
        : [page(command.payload.databaseId)];
    case "task.check":
    case "task.setDueDate":
    case "task.setAssignees":
      return [page(command.payload.pageId)];
    case "webLink.add":
    case "webLink.rename":
    case "webLink.remove":
    case "pageLink.add":
    case "pageLink.remove":
      // Of a page link's other end nothing is asked: the server's refusal is what says that it can't be read.
      return [page(command.payload.id, "editor", effect.linkDatabase)];
    case "timer.log":
      return typeof command.payload.input.databaseId === "string" ? [page(command.payload.input.databaseId)] : [];
    case "comment.create":
    case "comment.reply":
    case "comment.edit":
    case "comment.delete":
    case "comment.resolve":
    case "comment.react":
      return effect.personal ? [page(effect.personal.pageId, "commenter", pages.has(effect.personal.pageId) ? undefined : effect.personal.source)] : [];
    case "favorite.add":
    case "favorite.remove":
      return [page(command.payload.id, "viewer")];
    case "favorites.reorder":
      return command.payload.pageIds.map((id) => page(id, "viewer"));
    case "spaces.reorder":
      return command.payload.workspaceIds.map((id) => space(id));
    case "button.press":
    case "form.submit": {
      const { source } = command.payload;
      return source.kind === "block" ? [page(source.pageId)] : [page(source.databaseId, "viewer"), page(source.rowId, "editor", source.databaseId)];
    }
    case "automation.run":
    case "automation.pause":
    case "automation.resume":
      return [
        page(command.payload.databaseId, "full"),
        ...("rowId" in command.payload && command.payload.rowId ? [page(command.payload.rowId, "editor", command.payload.databaseId)] : []),
      ];
    default:
      return effect.personal ? [page(effect.personal.pageId, "viewer")] : [];
  }
}

function authority(frames: readonly MobileCatalogEntry[], edits: readonly Edit[], copies: CopyRights = noCopyRights, verifiedRows?: ReadonlyMap<string, Role>) {
  const pages = new Map<string, Page>();
  const spaces = new Map<string, Space>();
  const trash = new Map<string, string>();
  for (const frame of frames) {
    if (frame.type === "page") pages.set(frame.id, frame);
    if (frame.type === "space") spaces.set(frame.id, frame);
    if (frame.type === "sidebar") for (const { id, workspaceId } of frame.trash?.pages ?? []) trash.set(id, workspaceId);
  }
  const creates = new Map<string, Edit>();
  for (const edit of edits) {
    if ((edit.state === "queued" || edit.state === "sent") && (edit.command.type === "page.create" || edit.command.type === "row.create")) {
      creates.set(edit.command.payload.id, edit);
    }
  }
  function workspace(id: string) {
    const command = creates.get(id)?.command;
    return command?.type === "page.create" ? command.payload.workspaceId : undefined;
  }
  function inspect(needs: Requirement[], allowTrash = false) {
    const scopes = new Set([""]);
    const visited = new Set<string>();
    const confirmed = new Set<string>();
    let granted = true;
    let denied = false;
    for (const need of needs) {
      if ("space" in need) {
        scopes.add(need.space);
        const frame = spaces.get(need.space);
        const allowed = frame?.role === "owner" || frame?.role === "editor";
        granted &&= allowed;
        denied ||= !!frame && !allowed;
        if (allowed) confirmed.add("space:" + need.space);
        continue;
      }
      if ("makes" in need || "copies" in need) {
        const databaseId = "makes" in need ? need.makes.databaseId : need.database;
        const source = pages.get(databaseId);
        const allowed =
          !!source && (roles[source.role] >= roles.editor || ("makes" in need ? copies.makes(need.makes) === true : copies.copies(need.copies, databaseId)));
        if (source) {
          if (spaces.has(source.workspaceId)) scopes.add(source.workspaceId);
          confirmed.add("source:" + databaseId);
        }
        granted &&= allowed;
        denied ||= !!source && !allowed;
        if (allowed) confirmed.add("page:" + databaseId);
        continue;
      }
      if ("some" in need) {
        // Of many rows each is the server's to judge. The change waits as a whole while none of them can be edited.
        const source = pages.get(need.database);
        const allowed = !!source && (roles[source.role] >= roles.editor || need.some.some((id) => creates.has(id) || roles[pages.get(id)?.role ?? copies.role(id, need.database) ?? "viewer"] >= roles.editor));
        if (source && spaces.has(source.workspaceId)) scopes.add(source.workspaceId);
        granted &&= allowed;
        denied ||= !!source && !allowed;
        if (allowed) confirmed.add("page:" + need.database);
        continue;
      }
      const frame = pages.get(need.page);
      const source = need.database ? pages.get(need.database) : undefined;
      const id = frame?.workspaceId ?? trash.get(need.page) ?? source?.workspaceId;
      if (!frame && source) confirmed.add("source:" + source.id);
      if (id && spaces.has(id)) scopes.add(id);
      if (frame) {
        // A direct row grant can hide the parent database. The row route still checks the actual pair.
        const sharedRow = frame.parentId === null && frame.tree?.section === "shared" && !source;
        const matches = !need.database || (frame.kind === "row" && (frame.parentId === need.database || sharedRow));
        const authorized = matches && roles[frame.role] >= roles[need.role];
        granted &&= authorized;
        denied ||= !authorized;
        if (authorized) confirmed.add("page:" + need.page);
      } else if (
        need.database &&
        pages.has(need.database) &&
        roles[verifiedRows?.get(need.page) ?? "viewer"] >= roles[need.role] &&
        verifiedRows?.has(need.page)
      ) {
        confirmed.add("page:" + need.page);
      } else if (trash.has(need.page)) {
        // The server lists an item in Trash only for a workspace member with full page access.
        if (allowTrash) confirmed.add("page:" + need.page);
        else granted = false;
      } else if (source && roles[source.role] < roles[need.role] && roles[copies.role(need.page, source.id) ?? "viewer"] >= roles[need.role]) {
        confirmed.add("page:" + need.page);
      } else if (source && roles[source.role] < roles[need.role] && !creates.has(need.page)) {
        // A visible database with a downgraded grant is no evidence that one of its
        // uncatalogued rows is editable. Only a fresh proof of the row can restore it.
        granted = false;
        denied = true;
      } else if (!visited.has(need.page)) {
        visited.add(need.page);
        const local = creates.get(need.page);
        if (local) needs.push(...requirements(local, pages, workspace));
        else granted = false;
      }
    }
    return { scopes: [...scopes], granted, denied, confirmed };
  }
  return {
    command(edit: Edit) {
      const requirementsForEdit = requirements(edit, pages, workspace);
      const view =
        edit.command.type === "view.create" || edit.command.type === "view.update" || edit.command.type === "view.delete" ? edit.command.payload : undefined;
      const result = inspect(requirementsForEdit, trashGrantCommands.has(edit.command.type));
      if (edit.command.type === "timer.log") {
        const { databaseId, destination: binding } = edit.command.payload.input;
        const destination = readTimerDestination(binding);
        if (destination) {
          if (spaces.has(destination.workspaceId) && !result.scopes.includes(destination.workspaceId)) result.scopes.push(destination.workspaceId);
          const granted = databaseId === destination.databaseId && timerDestinationGranted(
            destination,
            edit.effect.timer?.log?.workspaceGrant,
            pages.get(destination.databaseId),
            spaces.get(destination.workspaceId),
          );
          result.granted &&= granted;
          result.denied ||= !granted;
        }
        if ((binding !== undefined && !destination) || edit.effect.timer?.log?.originUnverified) {
          result.granted = false;
          result.denied = true;
        }
      }
      if (
        view?.owner &&
        ![view.databaseId, view.owner.pageId].some((id) => {
          const frame = pages.get(id);
          return frame && roles[frame.role] >= roles.editor;
        })
      ) {
        result.granted = false;
        result.denied ||= pages.has(view.databaseId) && pages.has(view.owner.pageId);
      }
      return result;
    },
    capture(id: string | null) {
      return inspect(id ? [page(id)] : []);
    },
    fileCell(id: string, database: string) {
      return inspect([page(id, "editor", database)]);
    },
    ink(id: string, surface: boolean, database?: string) {
      return inspect([page(id, surface ? "editor" : "commenter", database)]);
    },
  };
}

function* readEdits(tx: ReadTransaction): Task<Edit[]> {
  const rows = yield* tx.all<{ id: string; state: string; reason: string | null; command: string; effect: string }>(
    "SELECT id, state, reason, command, effect FROM sync_outbox WHERE state <> 'applied' ORDER BY sequence",
  );
  return rows.map(({ command, effect, ...row }) => ({ ...row, command: JSON.parse(command), effect: JSON.parse(effect) }));
}

export function* pendingInkPages(tx: ReadTransaction): Task<{ id: string; database: string | null; surface: number; refused: number }[]> {
  return yield* tx.all<{ id: string; database: string | null; surface: number; refused: number }>(
    `SELECT j.id, i.database_id AS [database], max(j.surface) AS surface, max(j.refused) AS refused FROM (
       SELECT page_id AS id, 1 AS surface, coalesce(error IN ('no_permission','not_found'), 0) AS refused FROM surface_ink_ops
       UNION SELECT page_id, 0, coalesce(error = 'no_permission', 0) FROM file_ink_commands
     ) j LEFT JOIN ink_sources i ON i.page_id = j.id GROUP BY j.id`,
  );
}

function* captureTargets(tx: ReadTransaction) {
  return yield* tx.all<{ id: string; destination_id: string | null }>("SELECT id, destination_id FROM capture_queue");
}

function* fileCellTargets(tx: ReadTransaction) {
  return yield* tx.all<{ id: string; database_id: string; row_id: string; workspace_id: string | null; reason: string | null }>(
    `SELECT id, database_id, row_id, selection->>'fileCellWorkspaceId' AS workspace_id, failure->>'reason' AS reason
     FROM database_file_uploads WHERE ${unappliedFileCell}
     UNION ALL SELECT id, database_id, row_id, selection->>'fileCellWorkspaceId', failure FROM database_file_changes`,
  );
}

function* pendingCopyRights(tx: ReadTransaction, edits: readonly Edit[], files: readonly { row_id: string }[] = [], ink: readonly { id: string }[] = []) {
  const rows = edits.flatMap(({ command: { payload }, effect }) => {
    const { id, source } = (payload ?? {}) as { id?: string; source?: { rowId?: string } };
    const many = (payload as { databaseId?: string; ids?: string[] } | undefined)?.databaseId ? (payload as { ids?: string[] }).ids : undefined;
    return [id, source?.rowId, effect.personal?.source && effect.personal.pageId, ...(many ?? [])].filter((row) => row !== undefined);
  });
  return yield* readCopyRights(tx, [...rows, ...files.map(({ row_id }) => row_id), ...ink.map(({ id }) => id)]);
}

function lostGrant(previous: { confirmed: ReadonlySet<string> }, current: { granted: boolean; denied: boolean; confirmed: ReadonlySet<string> }) {
  return current.denied || (!current.granted && [...previous.confirmed].some((grant) => !current.confirmed.has(grant)));
}

export function* supportsPendingEdits(tx: ReadTransaction) {
  // Older migration prefixes can receive a catalog while the upgrade harness seeds them.
  const [schema] = yield* tx.all<{ ready: number }>("SELECT count(*) AS ready FROM sqlite_schema WHERE name IN ('database_file_uploads','database_file_changes','ink_sources')");
  return schema?.ready === 3;
}

/** Record a lost grant before its old catalog frame disappears. */
export function* fenceCatalogEdits(tx: WriteTransaction, before: readonly MobileCatalogEntry[], after: readonly MobileCatalogEntry[]) {
  if (!(yield* supportsPendingEdits(tx))) return;
  const edits = yield* readEdits(tx);
  const captures = yield* captureTargets(tx);
  const files = yield* fileCellTargets(tx);
  const ink = yield* pendingInkPages(tx);
  if (!edits.length && !captures.length && !files.length && !ink.length) return;
  const copies = yield* pendingCopyRights(tx, edits, files, ink);
  const old = authority(before, edits, copies);
  const current = authority(after, edits, copies);
  for (const edit of edits) {
    const access = current.command(edit);
    if (lostGrant(old.command(edit), access)) yield* holdEdit(tx, "command", edit.id);
  }
  for (const { id, destination_id } of captures) {
    const access = current.capture(destination_id);
    if (lostGrant(old.capture(destination_id), access)) yield* holdEdit(tx, "capture", id);
  }
  for (const { id, database_id, row_id } of files) {
    if (lostGrant(old.fileCell(row_id, database_id), current.fileCell(row_id, database_id))) yield* holdEdit(tx, "file-cell", id);
  }
  const priorPages = new Map(before.flatMap((frame) => (frame.type === "page" ? [[frame.id, frame] as const] : [])));
  const livePages = new Map(after.flatMap((frame) => (frame.type === "page" ? [[frame.id, frame] as const] : [])));
  for (const { id, database, surface } of ink) {
    const prior = priorPages.get(id);
    const parent = prior?.parentId ? livePages.get(prior.parentId) : undefined;
    // A row can leave favorites and recents while the same database still supplies its grant.
    if (!livePages.has(id) && prior?.kind === "row" && parent?.kind === "database" && parent.workspaceId === prior.workspaceId) continue;
    const access = current.ink(id, !!surface, database ?? undefined);
    if (lostGrant(old.ink(id, !!surface, database ?? undefined), access)) yield* holdEdit(tx, "ink", id);
  }
}

/** While an item couldn't be opened, its comments were answered with "not found". A comment that is no longer held asks for them anew. */
function* findComments(tx: WriteTransaction, { id, command, effect, state }: Edit) {
  if (state === "queued" && command.type.startsWith("comment.") && effect.personal?.source && !(yield* editHeld(tx, "command", id))) {
    yield* tx.run({ table: "personal_comment_pages" }, "UPDATE personal_comment_pages SET unavailable = 0 WHERE page_id = ? AND unavailable = 1", [effect.personal.pageId]);
  }
}

/** No unlock from an offline timer, cached frames, or an account policy read alone. */
export function* reconcilePendingEdits(
  tx: WriteTransaction,
  replica: Replica,
  session?: string,
  freshCatalog = false,
  ended = false,
  verifiedRows?: ReadonlyMap<string, Role>,
  timerDestinationSupported?: boolean,
) {
  if (!(yield* supportsPendingEdits(tx))) return;
  const edits = yield* readEdits(tx);
  const ink = yield* pendingInkPages(tx);
  const captures = yield* captureTargets(tx);
  const files = yield* fileCellTargets(tx);
  if (!edits.length && !ink.length && !captures.length && !files.length) return;
  const frames = (yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames")).map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry);
  const access = authority(frames, edits, yield* pendingCopyRights(tx, edits, files, ink), verifiedRows);
  const check = yield* devicePolicyCheck(tx, replica, session, false);
  const renewed = yield* devicePolicyCheck(tx, replica, session, true);
  const timerAllowed = yield* timerWorkspaceAccess(tx, frames, replica, session);
  function* reconcile(kind: EditKind, id: string, { granted, scopes, denied }: ReturnType<typeof access.ink>, refused = false) {
    if (ended || denied || !check(scopes) || (refused && !granted)) yield* holdEdit(tx, kind, id);
    else if (freshCatalog && granted && renewed(scopes)) yield* holdEdit(tx, kind, id, false);
  }
  for (const edit of edits) {
    const grant = access.command(edit);
    const unsupportedTimerDestination = timerDestinationSupported === false && edit.command.type === "timer.log" &&
      edit.command.payload.input.destination !== undefined;
    if (unsupportedTimerDestination || !timerAllowed(edit.command)) grant.denied = true;
    // A link can be refused for its other end, on a page that this person still edits: they are told of it.
    yield* reconcile("command", edit.id, grant, accessRefusals.has(edit.reason ?? "") && !isLinkCommand(edit.command));
    yield* findComments(tx, edit);
  }
  for (const { id, destination_id } of captures) {
    yield* reconcile("capture", id, access.capture(destination_id));
  }
  for (const { id, database_id, row_id, workspace_id, reason } of files) {
    const grant = access.fileCell(row_id, database_id);
    if (workspace_id && !grant.scopes.includes(workspace_id)) grant.scopes.push(workspace_id);
    yield* reconcile("file-cell", id, grant, accessRefusals.has(reason ?? ""));
  }
  for (const { id, database, surface, refused } of ink) {
    yield* reconcile("ink", id, access.ink(id, !!surface, database ?? undefined), !!refused);
  }
}

/**
 * A change of access clears the copies, and a catalog that lists a database for reading only can't tell which of its rows may be
 * edited: the edits of them wait until the copy is here again. It was fetched under the catalog of now, so it is as good as a frame.
 */
export function* releaseCopiedEdits(tx: WriteTransaction, replica: Replica, session: string, databaseId: string) {
  if (!(yield* supportsPendingEdits(tx)) || !(yield* readPendingEditHolds(tx)).length) return;
  const edits = yield* readEdits(tx);
  const files = (yield* fileCellTargets(tx)).filter((file) => file.database_id === databaseId);
  const ink = (yield* pendingInkPages(tx)).filter(({ database }) => database === databaseId);
  const frames = (yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames")).map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry);
  const access = authority(frames, edits, yield* pendingCopyRights(tx, edits, files, ink));
  const renewed = yield* devicePolicyCheck(tx, replica, session, true);
  function* release(kind: EditKind, id: string, { granted, denied, scopes }: ReturnType<typeof access.ink>) {
    if (granted && !denied && renewed(scopes)) yield* holdEdit(tx, kind, id, false);
  }
  for (const edit of edits) {
    const { databaseId: target, source } = (edit.command.payload ?? {}) as { databaseId?: string; source?: { databaseId?: string } };
    if ((target ?? source?.databaseId ?? edit.effect.personal?.source ?? edit.effect.linkDatabase) !== databaseId) continue;
    yield* release("command", edit.id, access.command(edit));
    yield* findComments(tx, edit);
  }
  for (const { id, row_id, workspace_id } of files) {
    const grant = access.fileCell(row_id, databaseId);
    yield* release("file-cell", id, { ...grant, scopes: workspace_id ? [...grant.scopes, workspace_id] : grant.scopes });
  }
  for (const { id, surface } of ink) yield* release("ink", id, access.ink(id, !!surface, databaseId));
}

/**
 * The databases that locked edits wait for, and what the catalog says of somebody's rights around them. Where they edit some rows only,
 * nothing but the copy of the database can tell whether the edits may go out (`releaseCopiedEdits`).
 */
export function* readLockedSources(tx: ReadTransaction): Task<{ databases: string[]; grants: string } | undefined> {
  if (!(yield* supportsPendingEdits(tx)) || !(yield* readPendingEditHolds(tx)).length) return;
  const databases = yield* tx.all<{ id: string }>(
    `SELECT DISTINCT held.id FROM (
       SELECT coalesce(command->>'$.payload.databaseId', command->>'$.payload.source.databaseId', effect->>'$.personal.source') AS id
         FROM sync_outbox WHERE state <> 'applied' AND NOT (${visibleCommand})
       UNION ALL SELECT database_id FROM database_file_uploads WHERE ${unappliedFileCell} AND NOT (${visibleFileCell("database_file_uploads")})
       UNION ALL SELECT database_id FROM database_file_changes WHERE NOT (${visibleFileChange})
       UNION ALL SELECT database_id FROM ink_sources WHERE NOT (${visibleInk("ink_sources.page_id")})
     ) held JOIN sync_frames f ON f.key = 'page:' || held.id AND f.frame->>'kind' = 'database' AND f.frame->>'role' NOT IN ('editor', 'full')`,
  );
  if (!databases.length) return;
  const rows = yield* tx.all<{ id: string; role: string }>(
    "SELECT frame->>'id' AS id, frame->>'role' AS role FROM sync_frames WHERE frame->>'kind' = 'row' AND frame->>'role' <> 'viewer' ORDER BY id",
  );
  // Who may change no row by a share of its own, or of its project, learns nothing from a copy.
  return rows.length ? { databases: databases.map(({ id }) => id), grants: JSON.stringify(rows.map(({ id, role }) => [id, role])) } : undefined;
}

export function* commandDeadlineChecks(tx: ReadTransaction, replica: Replica, session: string, batch: readonly Edit[], replay: boolean) {
  const check = yield* devicePolicyCheck(tx, replica, session, replay);
  if (!batch.length) return (_id: string) => true;
  const frames = (yield* tx.all<{ frame: string }>("SELECT frame FROM sync_frames")).map(({ frame }) => JSON.parse(frame) as MobileCatalogEntry);
  const edits = yield* readEdits(tx);
  const access = authority(frames, edits, yield* pendingCopyRights(tx, edits));
  const grants = new Map(batch.map((entry) => [entry.id, access.command(entry)]));
  const timerAllowed = yield* timerWorkspaceAccess(tx, frames, replica, session);
  const commands = new Map(batch.map(({ id, command }) => [id, command]));
  return (id: string) => {
    const command = commands.get(id);
    const grant = grants.get(id);
    const original = command?.type === "timer.log" && command.payload.input.destination !== undefined;
    return check(grant?.scopes ?? [""]) && (!replay || !command || (timerAllowed(command) && (!original || grant?.granted === true)));
  };
}

export function* pageDeadlineCheck(tx: ReadTransaction, replica: Replica, id: string, session: string | undefined, database?: string, replay = false) {
  const [frame] = yield* tx.all<{ workspace: string }>(
    `SELECT frame->>'workspaceId' AS workspace FROM sync_frames WHERE key IN (?, ?) ORDER BY key = ? DESC LIMIT 1`,
    ["page:" + id, "page:" + (database ?? ""), "page:" + id],
  );
  const [local] = !frame
    ? yield* tx.all<{ workspace: string }>(
        `SELECT coalesce(command->>'$.payload.workspaceId', f.frame->>'workspaceId') AS workspace FROM sync_outbox
     LEFT JOIN sync_frames f ON f.key = 'page:' || (command->>'$.payload.databaseId')
     WHERE command->>'$.payload.id' = ? AND command->>'type' IN ('page.create','row.create') LIMIT 1`,
        [id],
      )
    : [];
  const workspace = frame?.workspace ?? local?.workspace;
  const member = workspace && (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["space:" + workspace])).length > 0;
  const check = yield* devicePolicyCheck(tx, replica, session, replay);
  return () => check(member ? ["", workspace] : [""]);
}

/** The space a page or database row is in, if it is one of the person's own spaces. A page shared on its own has none here. */
export function* listedSpace(tx: ReadTransaction, id: string, database?: string) {
  const [page] = yield* tx.all<{ workspace: string }>(
    `SELECT p.frame->>'workspaceId' AS workspace FROM sync_frames p JOIN sync_frames s ON s.key = 'space:' || (p.frame->>'workspaceId')
     WHERE p.key IN (?, ?) ORDER BY p.key = ? DESC LIMIT 1`,
    ["page:" + id, "page:" + (database ?? ""), "page:" + id],
  );
  return page?.workspace;
}

export function* hasHeldEdits(tx: ReadTransaction) {
  return !!(yield* tx.all(
    `SELECT 1 FROM sync_outbox WHERE state <> 'applied' AND NOT (${visibleCommand})
     UNION ALL SELECT 1 FROM surface_ink_ops WHERE NOT (${visibleInk("surface_ink_ops.page_id")})
     UNION ALL SELECT 1 FROM file_ink_commands WHERE NOT (${visibleInk("file_ink_commands.page_id")})
     UNION ALL SELECT 1 FROM capture_queue WHERE NOT (${visibleCapture})
     UNION ALL SELECT 1 FROM database_file_uploads WHERE ${unappliedFileCell} AND NOT (${visibleFileCell("database_file_uploads")})
     UNION ALL SELECT 1 FROM database_file_changes WHERE NOT (${visibleFileChange}) LIMIT 1`,
  )).length;
}

export function* inkReviewPermission(tx: ReadTransaction, replica: Replica, id: string) {
  if ((yield* editHeld(tx, "ink", id)) || (yield* tx.all("SELECT 1 FROM sync_recovery")).length) return () => false;
  const [catalog] = yield* tx.all<{ session: string }>("SELECT session FROM sync_catalog WHERE reset IS NULL");
  const [source] = yield* tx.all<{ database_id: string }>("SELECT database_id FROM ink_sources WHERE page_id = ?", [id]);
  return yield* pageDeadlineCheck(tx, replica, id, catalog?.session, source?.database_id);
}

export function* canDiscardInk(tx: WriteTransaction, replica: Replica, id: string) {
  const permitted = yield* inkReviewPermission(tx, replica, id);
  if (!permitted()) return false;
  guardCommit(tx, () => {
    if (!permitted()) throw new Error("Ink is unavailable. Reopen this page.");
  });
  return true;
}

export function* capturePermission(tx: ReadTransaction, replica: Replica, id: string, replay = false) {
  const [capture] = yield* tx.all<{ destination_id: string | null }>(`SELECT destination_id FROM capture_queue WHERE id = ? AND ${visibleCapture}`, [id]);
  if (!capture) return () => false;
  const [catalog] = yield* tx.all<{ session: string }>("SELECT session FROM sync_catalog WHERE reset IS NULL");
  const [sidebar] = replay
    ? yield* tx.all<{ target: string | null }>("SELECT frame->>'captureTargetPageId' AS target FROM sync_frames WHERE key = 'sidebar'")
    : [];
  const checks: (() => boolean)[] = [];
  for (const pageId of new Set([capture.destination_id, sidebar?.target])) {
    checks.push(yield* pageDeadlineCheck(tx, replica, pageId ?? "", catalog?.session, undefined, replay));
  }
  return () => checks.every((check) => check());
}

export function* fileCellPermission(tx: ReadTransaction, replica: Replica, id: string, replay = false) {
  const [file] = yield* tx.all<{ database_id: string; row_id: string; workspace_id: string | null }>(
    `SELECT database_id, row_id, selection->>'fileCellWorkspaceId' AS workspace_id
     FROM database_file_uploads WHERE id = ? AND ${visibleFileCell("database_file_uploads")}
     UNION ALL SELECT database_id, row_id, selection->>'fileCellWorkspaceId' FROM database_file_changes WHERE id = ? AND ${visibleFileChange}`,
    [id, id],
  );
  if (!file || (yield* tx.all("SELECT 1 FROM sync_recovery")).length) return () => false;
  const [catalog] = yield* tx.all<{ session: string }>("SELECT session FROM sync_catalog WHERE reset IS NULL");
  const database = yield* pageDeadlineCheck(tx, replica, file.database_id, catalog?.session, undefined, replay);
  const row = yield* pageDeadlineCheck(tx, replica, file.row_id, catalog?.session, file.database_id, replay);
  const check = yield* devicePolicyCheck(tx, replica, catalog?.session, replay);
  return () => database() && row() && (!file.workspace_id || check([file.workspace_id]));
}
