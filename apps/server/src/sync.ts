import type { CoverCredit, PropertiesView } from "@nibloft/shared";
/**
 * Sync of a space between two Niblofts: the desktop app's local server and a Nibloft server.
 *
 * Every change of a page, a database column or a view is recorded in `sync_changes` by SQLite triggers (migration
 * 0034), which also stamp when each field changed (`field_clock`, `sync_clock`). A peer pulls what changed since
 * its last pull (`changesSince`) and pushes what changed on its side (`applyChanges`):
 *
 * - page content is a Yjs document: both sides' updates are merged, nothing is ever lost;
 * - every other field of a page, and each cell of a row ("p:<property id>"), is kept from whichever side changed it
 *   last;
 * - columns and views are kept whole from the side that changed them last;
 * - a page, column or view deleted for good on one side is deleted on the other;
 * - attached files are added or deleted, never changed: the file itself is fetched apart (`fetchFile`, or uploaded
 *   before a push);
 * - comment threads and comments are kept whole from the side that changed them last. On a server, a push can only
 *   add, change or delete its own comments.
 *
 * A push only reaches the space it is for: a page goes at the root of the space or under one of its pages (a row
 * only under a database), a column or a view never changes database, and a relation only points to a database the
 * pusher could link to through the API.
 *
 * People are sent along with the changes that name them (`users`): the desktop app creates a disabled account for
 * each one it doesn't know, so that comments keep their author.
 *
 * Changes applied from a peer are recorded with its id as `origin`, so they aren't sent back to it.
 */
import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { fileStore, keepFiles, isAttachmentId } from "./files.js";
import { cleanPdfPageCache } from "./pdf.js";
import { hashPassword } from "./auth/password.js";
import type { Collab } from "./collab.js";
import { editContent, encodeContent, saveDocumentContent } from "./collab.js";
import { assertDocumentBody, assertLegacySyncSpace, syncPageTypesUnsupported } from "./page-types.js";
import type { Db, DbLike } from "./db/index.js";
import { getChain, getPageRole, isTrashed } from "./permissions.js";
import { atLeast } from "@nibloft/shared";
import { listDescendants } from "./pages.js";
import { recoverDesktopPages } from "./desktop-recovery.js";
import { reservedPageId } from "./page-ids.js";
import { catalogReorder } from "./mobile/catalog/reorder.js";
import {
  attachments,
  commentThreads,
  comments,
  databaseProperties,
  databaseViews,
  pages,
  retiredPageIds,
  syncChanges,
  syncLinks,
  syncState,
  users,
} from "./db/schema.js";

/** The fields of a page kept from the side that changed them last, as named in `field_clock`. */
export const PAGE_FIELDS = [
  "parentId",
  "kind",
  "title",
  "icon",
  "fullWidth",
  "cover",
  "coverPosition",
  "position",
  "deletedAt",
  "deletedBy",
  "template",
  "defaultTemplateId",
  "locked",
  "description",
  "propertiesView",
] as const;
type PageField = (typeof PAGE_FIELDS)[number];

export interface SyncPage {
  id: string;
  workspaceId: string;
  parentId: string | null;
  kind: "page" | "database" | "row" | "block";
  title: string;
  icon: string | null;
  fullWidth: boolean;
  cover: string | null;
  coverPosition: number;
  position: number;
  createdBy: string | null;
  createdAt: number;
  deletedAt: number | null;
  deletedBy: string | null;
  props: Record<string, unknown> | null;
  template: boolean;
  defaultTemplateId: string | null;
  /** Absent from peers older than the lock. */
  locked?: boolean;
  /** Absent from peers older than database descriptions. */
  description?: string;
  /** Absent from peers older than hiding a row's properties. */
  propertiesView?: PropertiesView;
  /** Travels with `cover` (same clock). Absent from peers older than cover search. */
  coverCredit?: CoverCredit | null;
  fieldClock: Record<string, number>;
  /** Reserved for type-aware peers. Legacy sync refuses explicit non-document types. */
  pageType?: string | null;
  /** The Yjs document, base64. */
  content: string | null;
}

export interface SyncColumn {
  id: string;
  databaseId: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  position: number;
  createdAt: number;
  syncClock: number;
  /** Views of a linked view: the page showing it, and its block there. */
  ownerPageId?: string | null;
  ownerBlockId?: string | null;
}

export interface SyncAttachment {
  id: string;
  pageId: string;
  filename: string;
  mimeType: string;
  size: number;
  createdBy: string | null;
  createdAt: number;
}

export interface SyncThread {
  id: string;
  pageId: string;
  anchorStart: string | null;
  anchorEnd: string | null;
  quote: string;
  resolvedAt: number | null;
  resolvedBy: string | null;
  createdAt: number;
  syncClock: number;
}

export interface SyncComment {
  id: string;
  threadId: string;
  authorId: string;
  body: string;
  editedAt: number | null;
  createdAt: number;
  syncClock: number;
}

/** Someone named by the changes (author of a page or a comment…). */
export interface SyncUser {
  id: string;
  name: string;
}

export type SyncEntity = "page" | "property" | "view" | "attachment" | "thread" | "comment";

export type SyncChange =
  | { entity: "page"; id: string; deleted?: false; data: SyncPage }
  | { entity: "property" | "view"; id: string; deleted?: false; data: SyncColumn }
  | { entity: "attachment"; id: string; deleted?: false; data: SyncAttachment }
  | { entity: "thread"; id: string; deleted?: false; data: SyncThread }
  | { entity: "comment"; id: string; deleted?: false; data: SyncComment }
  | { entity: "page"; id: string; deleted: true; removedFromSpace?: true }
  | { entity: Exclude<SyncEntity, "page">; id: string; deleted: true };

/** The ids of people a change names. */
export function usersOf(c: SyncChange): (string | null)[] {
  if (c.deleted) return [];
  switch (c.entity) {
    case "page":
      return [c.data.createdBy, c.data.deletedBy];
    case "attachment":
      return [c.data.createdBy];
    case "thread":
      return [c.data.resolvedBy];
    case "comment":
      return [c.data.authorId];
    default:
      return [];
  }
}

/**
 * The same changes with one person's id replaced by another (the desktop app's account and the account it has on
 * the server are the same person), mentions in comments included.
 */
export function renameUser(changes: SyncChange[], from: string, to: string): SyncChange[] {
  const swap = <T extends string | null>(id: T): T => (id === from ? (to as T) : id);
  return changes.map((c): SyncChange => {
    if (c.deleted) return c;
    switch (c.entity) {
      case "page":
        return { ...c, data: { ...c.data, createdBy: swap(c.data.createdBy), deletedBy: swap(c.data.deletedBy) } };
      case "attachment":
        return { ...c, data: { ...c.data, createdBy: swap(c.data.createdBy) } };
      case "thread":
        return { ...c, data: { ...c.data, resolvedBy: swap(c.data.resolvedBy) } };
      case "comment":
        return { ...c, data: { ...c.data, authorId: swap(c.data.authorId), body: c.data.body.split(`<@${from}>`).join(`<@${to}>`) } };
      default:
        return c;
    }
  });
}

/** The last change recorded, to start pulling from. */
export function currentSeq(db: Db): number {
  return (
    db
      .select({ seq: sql<number>`coalesce(max(${syncChanges.seq}), 0)` })
      .from(syncChanges)
      .get()?.seq ?? 0
  );
}

const toSyncPage = (r: typeof pages.$inferSelect): SyncPage => ({
  id: r.id,
  workspaceId: r.workspaceId,
  parentId: r.parentId,
  kind: r.kind,
  title: r.title,
  icon: r.icon,
  description: r.description,
  fullWidth: r.fullWidth,
  propertiesView: r.propertiesView,
  cover: r.cover,
  coverPosition: r.coverPosition,
  coverCredit: r.coverCredit ?? null,
  position: r.position,
  createdBy: r.createdBy,
  createdAt: r.createdAt.getTime(),
  deletedAt: r.deletedAt?.getTime() ?? null,
  deletedBy: r.deletedBy,
  props: r.props ?? null,
  template: r.template,
  defaultTemplateId: r.defaultTemplateId,
  locked: r.locked,
  fieldClock: r.fieldClock ?? {},
  content: r.contentState ? Buffer.from(r.contentState).toString("base64") : null,
});

const toSyncColumn = (r: typeof databaseProperties.$inferSelect | typeof databaseViews.$inferSelect): SyncColumn => ({
  id: r.id,
  databaseId: r.databaseId,
  name: r.name,
  type: r.type,
  config: r.config,
  position: r.position,
  createdAt: r.createdAt.getTime(),
  syncClock: r.syncClock,
  ...("ownerPageId" in r && r.ownerPageId ? { ownerPageId: r.ownerPageId, ownerBlockId: r.ownerBlockId } : {}),
});

const ms = (d: Date | null) => d?.getTime() ?? null;

const toSyncAttachment = (r: typeof attachments.$inferSelect): SyncAttachment => ({
  id: r.id,
  pageId: r.pageId,
  filename: r.filename,
  mimeType: r.mimeType,
  size: r.size,
  createdBy: r.createdBy,
  createdAt: r.createdAt.getTime(),
});

const toSyncThread = (r: typeof commentThreads.$inferSelect): SyncThread => ({
  id: r.id,
  pageId: r.pageId,
  anchorStart: r.anchorStart,
  anchorEnd: r.anchorEnd,
  quote: r.quote,
  resolvedAt: ms(r.resolvedAt),
  resolvedBy: r.resolvedBy,
  createdAt: r.createdAt.getTime(),
  syncClock: r.syncClock,
});

const toSyncComment = (r: typeof comments.$inferSelect): SyncComment => ({
  id: r.id,
  threadId: r.threadId,
  authorId: r.authorId,
  body: r.body,
  editedAt: ms(r.editedAt),
  createdAt: r.createdAt.getTime(),
  syncClock: r.syncClock,
});

/**
 * What changed in a space after `since`, as the objects are now (or their deletion), oldest change first.
 * Changes applied from `peer` are left out. `seq` is where the next pull starts; `more` says it should come at once.
 */
export function changesSince(
  db: Db,
  workspaceId: string,
  since: number,
  peer: string | null,
  limit = 200,
): { seq: number; more: boolean; changes: SyncChange[]; users: SyncUser[] } {
  assertLegacySyncSpace(db, workspaceId);
  const rows = db
    .select()
    .from(syncChanges)
    .where(and(eq(syncChanges.workspaceId, workspaceId), gt(syncChanges.seq, since)))
    .orderBy(syncChanges.seq)
    .limit(limit * 5)
    .all();
  if (!rows.length) return { seq: since, more: false, changes: [], users: [] };
  // Each object once; one only changed by the peer itself (its own changes coming back) stays out.
  const latest = new Map<string, (typeof rows)[number]>();
  const fromOthers = new Set<string>();
  let seq = since;
  for (const r of rows) {
    const key = `${r.entity}:${r.entityId}`;
    if (latest.size >= limit && !latest.has(key)) break;
    seq = r.seq;
    latest.set(key, r);
    if (!peer || r.origin !== peer) fromOthers.add(key);
  }
  const more = seq < rows[rows.length - 1].seq || rows.length === limit * 5;
  const wanted = [...latest.entries()].filter(([key]) => fromOthers.has(key)).map(([, r]) => r);
  const ids = (entity: string) => wanted.filter((r) => r.entity === entity).map((r) => r.entityId);
  const pageRows = new Map(
    ids("page").length
      ? db
          .select()
          .from(pages)
          .where(inArray(pages.id, ids("page")))
          .all()
          .map((r) => [r.id, r])
      : [],
  );
  // Columns and views belong to a database: they count only while it is in this space (one moved to another space is
  // gone from this one, like its pages).
  const propRows = new Map(
    ids("property").length
      ? db
          .select({ r: databaseProperties })
          .from(databaseProperties)
          .innerJoin(pages, eq(pages.id, databaseProperties.databaseId))
          .where(and(inArray(databaseProperties.id, ids("property")), eq(pages.workspaceId, workspaceId)))
          .all()
          .map(({ r }) => [r.id, r])
      : [],
  );
  const viewRows = new Map(
    ids("view").length
      ? db
          .select({ r: databaseViews })
          .from(databaseViews)
          .innerJoin(pages, eq(pages.id, databaseViews.databaseId))
          .where(and(inArray(databaseViews.id, ids("view")), eq(pages.workspaceId, workspaceId)))
          .all()
          .map(({ r }) => [r.id, r])
      : [],
  );
  // Attachments and threads belong to a page, comments to a thread: they count only while it is in this space.
  const attachmentRows = new Map(
    ids("attachment").length
      ? db
          .select({ a: attachments })
          .from(attachments)
          .innerJoin(pages, eq(pages.id, attachments.pageId))
          .where(and(inArray(attachments.id, ids("attachment")), eq(pages.workspaceId, workspaceId)))
          .all()
          .map((r) => [r.a.id, r.a])
      : [],
  );
  const threadRows = new Map(
    ids("thread").length
      ? db
          .select({ t: commentThreads })
          .from(commentThreads)
          .innerJoin(pages, eq(pages.id, commentThreads.pageId))
          .where(and(inArray(commentThreads.id, ids("thread")), eq(pages.workspaceId, workspaceId)))
          .all()
          .map((r) => [r.t.id, r.t])
      : [],
  );
  const commentRows = new Map(
    ids("comment").length
      ? db
          .select({ c: comments })
          .from(comments)
          .innerJoin(commentThreads, eq(commentThreads.id, comments.threadId))
          .innerJoin(pages, eq(pages.id, commentThreads.pageId))
          .where(and(inArray(comments.id, ids("comment")), eq(pages.workspaceId, workspaceId)))
          .all()
          .map((r) => [r.c.id, r.c])
      : [],
  );
  const changes: SyncChange[] = [];
  for (const r of wanted) {
    if (r.entity === "attachment" || r.entity === "thread" || r.entity === "comment") {
      const id = r.entityId;
      const a = r.entity === "attachment" ? attachmentRows.get(id) : undefined;
      const t = r.entity === "thread" ? threadRows.get(id) : undefined;
      const c = r.entity === "comment" ? commentRows.get(id) : undefined;
      if (a) changes.push({ entity: "attachment", id, data: toSyncAttachment(a) });
      else if (t) changes.push({ entity: "thread", id, data: toSyncThread(t) });
      else if (c) changes.push({ entity: "comment", id, data: toSyncComment(c) });
      else changes.push({ entity: r.entity, id, deleted: true });
    } else if (r.entity === "page") {
      const row = pageRows.get(r.entityId);
      // Moved to another space: gone from this one.
      if (row && row.workspaceId === workspaceId) changes.push({ entity: "page", id: r.entityId, data: toSyncPage(row) });
      else if (row) changes.push({ entity: "page", id: r.entityId, deleted: true, removedFromSpace: true });
      else changes.push({ entity: "page", id: r.entityId, deleted: true });
    } else {
      const row = (r.entity === "property" ? propRows : viewRows).get(r.entityId);
      if (row) changes.push({ entity: r.entity, id: r.entityId, data: toSyncColumn(row) });
      else changes.push({ entity: r.entity, id: r.entityId, deleted: true });
    }
  }
  const named = [...new Set(changes.flatMap(usersOf).filter((u): u is string => !!u))];
  const people = named.length ? db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, named)).all() : [];
  return { seq, more, changes, users: people };
}

/** Runs `fn` with the changes it makes recorded as `peer`'s, and their clocks kept as given. */
function asPeer<T>(db: Db, peer: string, fn: () => T): T {
  db.insert(syncState)
    .values({ key: "applying", value: peer })
    .onConflictDoUpdate({ target: syncState.key, set: { value: peer } })
    .run();
  try {
    return fn();
  } finally {
    db.update(syncState).set({ value: null }).where(eq(syncState.key, "applying")).run();
  }
}

const date = (ms: number | null) => (ms === null ? null : new Date(ms));

/** A user id kept only if that account exists here (the author of a page made elsewhere may not). */
function knownUser(db: Db, id: string | null): string | null {
  if (!id) return null;
  return db.select({ id: users.id }).from(users).where(eq(users.id, id)).get() ? id : null;
}

/**
 * Who a pushed object is by. On a server it is always the one who pushed: what the peer says is left out, so that a
 * push can't put a page, a file or a resolved thread under someone else's name. (The desktop app sends its changes
 * under the account it has on the server, so what its person made shows as theirs.) The desktop app, applying the
 * server's changes, keeps the names they carry.
 */
function authorOf(db: Db, opts: ApplyOptions, id: string | null): string | null {
  return opts.pusher ?? knownUser(db, id);
}

/** On ties the current replica keeps its value. */
export const newerSyncClock = (incoming: number, current = 0) => incoming > current;

/** Merges the incoming fields and cells into the page as it is here. Returns the fields to write, or null if nothing changes. */
export function mergePage(
  local: SyncPage,
  incoming: SyncPage,
): {
  fields: Partial<Record<PageField, unknown>>;
  props: Record<string, unknown> | null;
  fieldClock: Record<string, number>;
  coverCredit?: CoverCredit | null;
} | null {
  const clock = { ...local.fieldClock };
  const fields: Partial<Record<PageField, unknown>> = {};
  let changed = false;
  for (const f of PAGE_FIELDS) {
    const theirs = incoming.fieldClock[f] ?? 0;
    if (newerSyncClock(theirs, clock[f])) {
      clock[f] = theirs;
      changed = true;
      if (JSON.stringify(local[f]) !== JSON.stringify(incoming[f])) fields[f] = incoming[f];
    }
  }
  let props = local.props ? { ...local.props } : null;
  const keys = new Set([
    ...Object.keys(incoming.fieldClock)
      .filter((k) => k.startsWith("p:"))
      .map((k) => k.slice(2)),
  ]);
  let propsChanged = false;
  for (const k of keys) {
    const theirs = incoming.fieldClock[`p:${k}`] ?? 0;
    if (!newerSyncClock(theirs, clock[`p:${k}`])) continue;
    clock[`p:${k}`] = theirs;
    changed = true;
    const inValue = incoming.props && k in incoming.props ? incoming.props[k] : undefined;
    const localValue = props && k in props ? props[k] : undefined;
    if (JSON.stringify(inValue) === JSON.stringify(localValue)) continue;
    props = props ?? {};
    if (inValue === undefined) delete props[k];
    else props[k] = inValue;
    propsChanged = true;
  }
  if (!changed) return null;
  // The credit has no clock of its own: it comes with the cover that won. An older peer sends none: a new cover of
  // theirs has no credit, the same cover keeps its own.
  const coverWon = (incoming.fieldClock.cover ?? 0) > (local.fieldClock.cover ?? 0);
  const credit = incoming.coverCredit !== undefined ? incoming.coverCredit : incoming.cover === local.cover ? (local.coverCredit ?? null) : null;
  const creditChanged = coverWon && JSON.stringify(credit ?? null) !== JSON.stringify(local.coverCredit ?? null);
  return { fields, props: propsChanged ? props : (local.props ?? null), fieldClock: clock, ...(creditChanged ? { coverCredit: credit } : {}) };
}

/** Merges two Yjs states. Returns the merged state, or null when `incoming` brings nothing new. */
export function mergeContent(local: Buffer | null, incoming: string | null): Buffer | null {
  if (!incoming) return null;
  const update = new Uint8Array(Buffer.from(incoming, "base64"));
  if (!local) return Buffer.from(update);
  const before = Y.encodeStateVectorFromUpdate(new Uint8Array(local));
  const merged = Y.mergeUpdates([new Uint8Array(local), update]);
  const after = Y.encodeStateVectorFromUpdate(merged);
  return Buffer.compare(Buffer.from(before), Buffer.from(after)) === 0 ? null : Buffer.from(merged);
}

export interface ApplyOptions {
  /** Where attached files are kept. Without it, attachments are left out. */
  dataDir?: string;
  /** Gets an attached file this side doesn't have yet (the desktop app, from the server). */
  fetchFile?: (id: string) => Promise<Buffer | null>;
  /** The people the changes name: those unknown here get a disabled account (the desktop app only). */
  users?: SyncUser[];
  /** Who pushed the changes, on a server: comments other than theirs are left alone. */
  pusher?: string;
  /** The desktop app, applying the server's changes: pages the server moved between two synced spaces follow. */
  followMoves?: boolean;
  /** Filled with the pages the changes moved, trashed or deleted for good, for the caller to act on (open editors…). */
  relocated?: Set<string>;
}

/** The sync_state key that records who uploaded an attached file through sync, and for which space. */
const uploadKey = (id: string) => `upload:${id}`;

/**
 * Records a file uploaded before the push that adds its attachment: on a server, a push only attaches files its
 * pusher uploaded for that space, so that a file left in storage (by an attachment deleted, say) can't be attached
 * again by someone who knows its id.
 */
export function recordUpload(db: Db, id: string, workspaceId: string, userId: string): void {
  const value = JSON.stringify({ workspaceId, userId });
  db.insert(syncState)
    .values({ key: uploadKey(id), value })
    .onConflictDoUpdate({ target: syncState.key, set: { value } })
    .run();
}

function uploadedBy(db: Db, id: string): { workspaceId: string; userId: string } | null {
  const value = db
    .select({ value: syncState.value })
    .from(syncState)
    .where(eq(syncState.key, uploadKey(id)))
    .get()?.value;
  try {
    return value ? (JSON.parse(value) as { workspaceId: string; userId: string }) : null;
  } catch {
    return null;
  }
}

/** Keys of a column's config that only a relation has (its target, its other side, its sub-item role). */
const RELATION_KEYS = ["databaseId", "twinPropertyId", "role"] as const;

/**
 * Whether a page of the space may be at this place: at the root or under a page of the same space, never under
 * itself or one of its subpages, and a row only under a database. A page under a page of another space would show
 * there (a row in its database, feeding its rollups and automations), so the peer can't put one there.
 */
function placeable(tx: DbLike, workspaceId: string, pageId: string, parentId: string | null, kind: SyncPage["kind"]): boolean {
  if (parentId === null) return kind !== "row";
  const parent = tx.select({ ws: pages.workspaceId, kind: pages.kind }).from(pages).where(eq(pages.id, parentId)).get();
  if (!parent || parent.ws !== workspaceId) return false;
  if (kind === "row" && parent.kind !== "database") return false;
  let up: string | null = parentId;
  for (let depth = 0; up && depth < 1000; depth++) {
    if (up === pageId) return false;
    up = tx.select({ parentId: pages.parentId }).from(pages).where(eq(pages.id, up)).get()?.parentId ?? null;
  }
  return true;
}

/** The pages of a batch, each after its parent when both are in it: a page made offline can be under one made with it. */
function parentsFirst<T extends { id: string; data: { parentId: string | null } }>(list: T[]): T[] {
  const byId = new Map(list.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const out: T[] = [];
  const visit = (c: T) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    const parent = c.data.parentId ? byId.get(c.data.parentId) : undefined;
    if (parent) visit(parent);
    out.push(c);
  };
  for (const c of list) visit(c);
  return out;
}

/**
 * On a server, a relation column whose target changes must point where the pusher could link it through the API: a
 * database they can see, one they can edit when the link is two-way, with its other side in that database.
 */
function relationAllowed(db: Db, pusher: string, col: SyncColumn, before: { type: string; config: Record<string, unknown> } | undefined): boolean {
  if (col.type !== "relation") return true;
  const target = typeof col.config.databaseId === "string" ? col.config.databaseId : null;
  const twin = typeof col.config.twinPropertyId === "string" ? col.config.twinPropertyId : null;
  // Unchanged only if it already was this relation: a column turned into one is checked like a new one.
  if (before?.type === "relation" && before.config.databaseId === col.config.databaseId && (before.config.twinPropertyId ?? null) === twin) return true;
  if (!target) return !twin;
  const kind = db.select({ kind: pages.kind }).from(pages).where(eq(pages.id, target)).get()?.kind;
  if (kind !== "database" || !atLeast(getPageRole(db, pusher, target), twin ? "editor" : "viewer")) return false;
  if (!twin) return true;
  // The other side may come later in the same push (both databases made offline); one that exists is in the target.
  const other = db.select({ databaseId: databaseProperties.databaseId }).from(databaseProperties).where(eq(databaseProperties.id, twin)).get();
  return !other || other.databaseId === target;
}

/** Prepares disabled accounts for the authors in a server's batch. Write them only if the batch can be applied. */
async function preparePeople(db: Db, people: SyncUser[]): Promise<(typeof users.$inferInsert)[]> {
  const newcomers: (typeof users.$inferInsert)[] = [];
  for (const u of people) {
    if (db.select({ id: users.id }).from(users).where(eq(users.id, u.id)).get()) continue;
    const passwordHash = await hashPassword(randomBytes(32).toString("base64url"));
    newcomers.push({ id: u.id, name: u.name.slice(0, 200) || "?", email: `${u.id}@sync.invalid`, passwordHash, disabled: true });
  }
  return newcomers;
}

/**
 * Applies a peer's changes to a space. Pages come first (columns, views, files and comments belong to a page),
 * deletions last. Changes for another space are refused. Returns how many objects changed here.
 */
export async function applyChanges(
  db: Db,
  collab: Collab | null,
  workspaceId: string,
  peer: string,
  changes: SyncChange[],
  opts: ApplyOptions = {},
): Promise<number> {
  const pullingFromServer = opts.followMoves && !opts.pusher;
  const assertBatchSupported = (tx: DbLike) => {
    assertLegacySyncSpace(tx, workspaceId);
    for (const change of changes) {
      if (change.entity !== "page" || change.deleted || change.data.workspaceId !== workspaceId || change.id !== change.data.id) continue;
      const type = change.data.pageType;
      if (type !== undefined && type !== null && type !== "document") throw syncPageTypesUnsupported();
      if (opts.followMoves) {
        const existing = tx.select({ pageType: pages.pageType }).from(pages).where(eq(pages.id, change.id)).get();
        if (existing?.pageType != null && existing.pageType !== "document") throw syncPageTypesUnsupported();
      }
    }
  };
  assertBatchSupported(db);
  let applied = 0;
  const order = { page: 0, property: 1, view: 2, attachment: 3, thread: 4, comment: 5 } as const;
  const sorted = changes.filter((c) => !c.deleted).sort((a, b) => order[a.entity] - order[b.entity]);
  const pageUpserts = sorted.filter((c): c is Extract<SyncChange, { entity: "page"; data: SyncPage }> => c.entity === "page" && !c.deleted);
  const upserts: SyncChange[] = [...parentsFirst(pageUpserts), ...sorted.filter((c) => c.entity !== "page")];
  const deletions = changes.filter((c) => c.deleted === true).sort((a, b) => order[b.entity] - order[a.entity]);
  const contentToMerge: { id: string; update: Uint8Array }[] = [];
  const filesToRemove: string[] = [];
  let cleanThumbnails = false;
  // Pages moved, put in the trash or deleted: their open editors are checked again once the changes are in.
  const pagesToClose: string[] = [];
  // What the changes moved, trashed or deleted, also reported to the caller when it asks.
  const relocated = opts.relocated ?? new Set<string>();

  const newcomers = opts.users?.length && !opts.pusher ? await preparePeople(db, opts.users) : [];
  // Files first, outside the transaction: an attachment is added only once its file is here.
  const { dataDir } = opts;
  const filed = new Set<string>();
  // Kept from the orphan cleaner until their rows are in.
  const release = keepFiles(upserts.filter((c) => c.entity === "attachment").map((c) => c.id));
  try {
    for (const c of upserts) {
      if (c.entity !== "attachment" || c.deleted || !dataDir || !isAttachmentId(c.id) || c.data.id !== c.id) continue;
      if (db.select({ id: attachments.id }).from(attachments).where(eq(attachments.id, c.id)).get()) continue;
      if (opts.pusher) {
        const upload = uploadedBy(db, c.id);
        if (upload?.workspaceId !== workspaceId || upload.userId !== opts.pusher) continue;
      }
      const store = fileStore(dataDir);
      let here = (await store.size(c.id)) !== null;
      if (!here && opts.fetchFile) {
        const bytes = await opts.fetchFile(c.id);
        if (bytes) {
          await store.putBuffer(c.id, bytes);
          here = true;
        }
      }
      if (here) filed.add(c.id);
    }
    const pageIn = (tx: Pick<Db, "select">, pageId: string) =>
      tx.select({ ws: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get()?.ws === workspaceId;
    const threadIn = (tx: Pick<Db, "select">, threadId: string) => {
      const t = tx.select({ pageId: commentThreads.pageId }).from(commentThreads).where(eq(commentThreads.id, threadId)).get();
      return !!t && pageIn(tx, t.pageId);
    };

    asPeer(db, peer, () =>
      catalogReorder(db, (tx) => {
        assertBatchSupported(tx);
        if (pullingFromServer) {
          recoverDesktopPages(tx, workspaceId, deletions.flatMap((c) => c.entity === "page" && c.deleted && !c.removedFromSpace ? [c.id] : []));
        }
        for (const person of newcomers) tx.insert(users).values(person).onConflictDoNothing().run();
        for (const c of upserts) {
          if (c.deleted) continue;
          if (c.entity === "attachment") {
            const a = c.data;
            if (!filed.has(c.id) || !pageIn(tx, a.pageId)) continue;
            tx.insert(attachments)
              .values({
                id: a.id,
                pageId: a.pageId,
                filename: a.filename,
                mimeType: a.mimeType,
                size: a.size,
                createdBy: authorOf(db, opts, a.createdBy),
                createdAt: new Date(a.createdAt),
              })
              .onConflictDoNothing()
              .run();
            tx.delete(syncState)
              .where(eq(syncState.key, uploadKey(a.id)))
              .run();
            applied++;
            continue;
          }
          if (c.entity === "thread") {
            const th = c.data;
            if (th.id !== c.id || !pageIn(tx, th.pageId)) continue;
            const row = tx.select().from(commentThreads).where(eq(commentThreads.id, th.id)).get();
            if (row && row.pageId !== th.pageId) continue;
            // Resolved by whoever resolved it here; on a server, a thread resolved by the push is the pusher's.
            const sameResolution = !!row && (row.resolvedAt?.getTime() ?? null) === th.resolvedAt;
            const resolvedBy = th.resolvedAt === null ? null : opts.pusher && sameResolution ? row!.resolvedBy : authorOf(db, opts, th.resolvedBy);
            const values = {
              anchorStart: th.anchorStart,
              anchorEnd: th.anchorEnd,
              quote: th.quote,
              resolvedAt: date(th.resolvedAt),
              resolvedBy,
              syncClock: th.syncClock,
            };
            if (!row)
              tx.insert(commentThreads)
                .values({ id: th.id, pageId: th.pageId, createdAt: new Date(th.createdAt), ...values })
                .run();
            else if (th.syncClock > row.syncClock) tx.update(commentThreads).set(values).where(eq(commentThreads.id, th.id)).run();
            else continue;
            applied++;
            continue;
          }
          if (c.entity === "comment") {
            const cm = c.data;
            if (cm.id !== c.id || !threadIn(tx, cm.threadId) || !knownUser(db, cm.authorId)) continue;
            if (opts.pusher && cm.authorId !== opts.pusher) continue;
            const row = tx.select().from(comments).where(eq(comments.id, cm.id)).get();
            if (row && (row.threadId !== cm.threadId || row.authorId !== cm.authorId)) continue;
            if (!row) {
              tx.insert(comments)
                .values({
                  id: cm.id,
                  threadId: cm.threadId,
                  authorId: cm.authorId,
                  body: cm.body,
                  editedAt: date(cm.editedAt),
                  createdAt: new Date(cm.createdAt),
                  syncClock: cm.syncClock,
                })
                .run();
            } else if (cm.syncClock > row.syncClock) {
              tx.update(comments)
                .set({ body: cm.body, editedAt: date(cm.editedAt), syncClock: cm.syncClock })
                .where(eq(comments.id, cm.id))
                .run();
            } else continue;
            applied++;
            continue;
          }
          if (c.entity === "page") {
            const p = c.data;
            if (p.workspaceId !== workspaceId || p.id !== c.id) continue;
            let row = tx.select().from(pages).where(eq(pages.id, p.id)).get();
            if (row && row.workspaceId !== workspaceId) {
              // Moved on the server from another space it keeps in sync here: moved here too (its old space's
              // deletion, pulled later, then leaves it alone). Any other page of another space stays out of reach.
              if (!opts.followMoves || !tx.select({ id: syncLinks.workspaceId }).from(syncLinks).where(eq(syncLinks.workspaceId, row.workspaceId)).get())
                continue;
              tx.update(pages).set({ workspaceId }).where(eq(pages.id, p.id)).run();
              pagesToClose.push(p.id);
              row = { ...row, workspaceId };
            }
            if (!row) {
              if (!placeable(tx, workspaceId, p.id, p.parentId, p.kind)) continue;
              if (reservedPageId(tx, p.id)) {
                if (!pullingFromServer || !tx.select({ id: syncLinks.workspaceId }).from(syncLinks).where(eq(syncLinks.workspaceId, workspaceId)).get()) continue;
                // Only the linked server can bring back an ID retired by a desktop replica.
                // The insert and its journal entry commit with this removal.
                tx.delete(retiredPageIds).where(eq(retiredPageIds.id, p.id)).run();
              }
              tx.insert(pages)
                .values({
                  id: p.id,
                  workspaceId,
                  parentId: p.parentId,
                  kind: p.kind,
                  title: p.title,
                  icon: p.icon,
                  fullWidth: p.fullWidth,
                  cover: p.cover,
                  coverPosition: p.coverPosition,
                  coverCredit: p.coverCredit ?? null,
                  position: p.position,
                  createdBy: authorOf(db, opts, p.createdBy),
                  ...(opts.pusher ? { updatedBy: opts.pusher } : {}),
                  createdAt: new Date(p.createdAt),
                  deletedAt: date(p.deletedAt),
                  deletedBy: p.deletedAt === null ? null : authorOf(db, opts, p.deletedBy),
                  props: p.props,
                  template: p.template,
                  defaultTemplateId: p.defaultTemplateId,
                  locked: p.locked ?? false,
                  description: p.description ?? "",
                  propertiesView: p.propertiesView ?? "all",
                  fieldClock: p.fieldClock,
                  syncClock: Math.max(0, ...Object.values(p.fieldClock)),
                })
                .run();
              if (p.content) contentToMerge.push({ id: p.id, update: new Uint8Array(Buffer.from(p.content, "base64")) });
              applied++;
              continue;
            }
            const merged = mergePage(toSyncPage(row), p);
            // A move (or a change of kind) to a place it can't be is left out, the rest of the change is kept. The
            // field keeps its clock here, so that the move comes again with the page's next change.
            if (merged && ("parentId" in merged.fields || "kind" in merged.fields)) {
              const parentId = "parentId" in merged.fields ? (merged.fields.parentId as string | null) : row.parentId;
              const kind = "kind" in merged.fields ? (merged.fields.kind as SyncPage["kind"]) : row.kind;
              if (!placeable(tx, workspaceId, p.id, parentId, kind)) {
                for (const f of ["parentId", "kind"] as const) {
                  delete merged.fields[f];
                  if (row.fieldClock?.[f] === undefined) delete merged.fieldClock[f];
                  else merged.fieldClock[f] = row.fieldClock[f];
                }
              }
            }
            if (merged) {
              const f = merged.fields;
              const set: Partial<typeof pages.$inferInsert> = { fieldClock: merged.fieldClock, props: merged.props };
              if ("parentId" in f) set.parentId = f.parentId as string | null;
              if ("parentId" in f || ("deletedAt" in f && f.deletedAt !== null)) relocated.add(p.id);
              if ("kind" in f) set.kind = f.kind as SyncPage["kind"];
              if ("title" in f) set.title = f.title as string;
              if ("icon" in f) set.icon = f.icon as string | null;
              if ("fullWidth" in f) set.fullWidth = f.fullWidth as boolean;
              if ("cover" in f) set.cover = f.cover as string | null;
              if ("coverCredit" in merged) set.coverCredit = merged.coverCredit ?? null;
              if ("coverPosition" in f) set.coverPosition = f.coverPosition as number;
              if ("position" in f) set.position = f.position as number;
              if ("deletedAt" in f) set.deletedAt = date(f.deletedAt as number | null);
              // On a server, the page is trashed (or put back) by the pusher, whoever the peer names.
              if (opts.pusher) {
                if ("deletedAt" in f) set.deletedBy = f.deletedAt === null ? null : opts.pusher;
              } else if ("deletedBy" in f) set.deletedBy = knownUser(db, f.deletedBy as string | null);
              if ("template" in f) set.template = f.template as boolean;
              if ("defaultTemplateId" in f) set.defaultTemplateId = f.defaultTemplateId as string | null;
              if ("locked" in f) set.locked = Boolean(f.locked);
              if ("description" in f) set.description = (f.description as string | undefined) ?? "";
              if ("propertiesView" in f) set.propertiesView = (f.propertiesView as PropertiesView | undefined) ?? "all";
              if (opts.pusher) set.updatedBy = opts.pusher;
              tx.update(pages).set(set).where(eq(pages.id, p.id)).run();
              if ("parentId" in f || "deletedAt" in f) pagesToClose.push(p.id);
              applied++;
            }
            if (p.content && mergeContent(row.contentState, p.content)) {
              contentToMerge.push({ id: p.id, update: new Uint8Array(Buffer.from(p.content, "base64")) });
              if (!merged) {
                if (opts.pusher) tx.update(pages).set({ updatedBy: opts.pusher }).where(eq(pages.id, p.id)).run();
                applied++;
              }
            }
          } else {
            const col = c.data;
            const table = c.entity === "property" ? databaseProperties : databaseViews;
            const db_ = tx.select({ ws: pages.workspaceId, kind: pages.kind }).from(pages).where(eq(pages.id, col.databaseId)).get();
            if (!db_ || db_.ws !== workspaceId || db_.kind !== "database" || col.id !== c.id) continue;
            const row = tx.select().from(table).where(eq(table.id, col.id)).get();
            // A column or a view never changes database: one of another database, maybe of another space, stays there.
            if (row && row.databaseId !== col.databaseId) continue;
            if (c.entity === "property" && opts.pusher && !relationAllowed(db, opts.pusher, col, row)) continue;
            // On a server, a column that isn't a relation keeps no relation settings, which would count once it became one.
            const config =
              c.entity === "property" && opts.pusher && col.type !== "relation"
                ? Object.fromEntries(Object.entries(col.config).filter(([k]) => !(RELATION_KEYS as readonly string[]).includes(k)))
                : col.config;
            const values = { name: col.name, type: col.type, config, position: col.position, syncClock: col.syncClock };
            // A linked view's views need its page, in this space (pages come first in a batch).
            const owner =
              c.entity === "view" && col.ownerPageId && col.ownerBlockId
                ? tx.select({ ws: pages.workspaceId }).from(pages).where(eq(pages.id, col.ownerPageId)).get()?.ws === workspaceId
                  ? { ownerPageId: col.ownerPageId, ownerBlockId: col.ownerBlockId }
                  : null
                : {};
            if (!owner) continue;
            if (!row) {
              tx.insert(table)
                .values({ id: col.id, databaseId: col.databaseId, createdAt: new Date(col.createdAt), ...values, ...owner })
                .run();
              applied++;
            } else if (col.syncClock > row.syncClock) {
              tx.update(table).set(values).where(eq(table.id, col.id)).run();
              applied++;
            }
          }
        }
        // On a server, a push deletes for good only pages in the trash (themselves or through a page above them), as
        // the API does: the desktop app sends the deletion of a page emptied from its trash, and of its subpages. A
        // page still in use here goes to the trash instead, so that a push can't make it vanish at once. Decided
        // before any deletion, since a subpage's deletion may come after its trashed parent is gone.
        const forGood = new Set(
          deletions
            .filter((c) => c.entity === "page")
            .map((c) => c.id)
            .filter((id) => !opts.pusher || isTrashed(getChain(db, id))),
        );
        for (const c of deletions) {
          if (c.entity === "attachment") {
            const row = tx.select({ pageId: attachments.pageId }).from(attachments).where(eq(attachments.id, c.id)).get();
            if (!row || !pageIn(tx, row.pageId)) continue;
            tx.delete(attachments).where(eq(attachments.id, c.id)).run();
            if (dataDir && isAttachmentId(c.id)) filesToRemove.push(c.id);
            cleanThumbnails = true;
            applied++;
            continue;
          }
          if (c.entity === "thread") {
            const row = tx.select({ pageId: commentThreads.pageId }).from(commentThreads).where(eq(commentThreads.id, c.id)).get();
            if (!row || !pageIn(tx, row.pageId)) continue;
            // On a server, a thread goes only with comments of the one who pushed.
            if (
              opts.pusher &&
              tx
                .select({ a: comments.authorId })
                .from(comments)
                .where(eq(comments.threadId, c.id))
                .all()
                .some((r) => r.a !== opts.pusher)
            )
              continue;
            tx.delete(commentThreads).where(eq(commentThreads.id, c.id)).run();
            applied++;
            continue;
          }
          if (c.entity === "comment") {
            const row = tx.select({ threadId: comments.threadId, authorId: comments.authorId }).from(comments).where(eq(comments.id, c.id)).get();
            if (!row || !threadIn(tx, row.threadId)) continue;
            if (opts.pusher && row.authorId !== opts.pusher) continue;
            tx.delete(comments).where(eq(comments.id, c.id)).run();
            applied++;
            continue;
          }
          if (c.entity === "page") {
            const row = tx.select({ ws: pages.workspaceId }).from(pages).where(eq(pages.id, c.id)).get();
            if (row?.ws !== workspaceId) continue;
            if (!forGood.has(c.id)) {
              // On a server, a page still in use goes to the trash rather than away for good (see forGood).
              tx.update(pages).set({ deletedAt: new Date(), deletedBy: opts.pusher }).where(eq(pages.id, c.id)).run();
              relocated.add(c.id);
              applied++;
              continue;
            }
            // Its files go with it (their rows go with the page): left in storage, they could be attached again.
            if (dataDir)
              for (const a of tx.select({ id: attachments.id }).from(attachments).where(eq(attachments.pageId, c.id)).all())
                if (isAttachmentId(a.id)) filesToRemove.push(a.id);
            // Columns, views and rows of a database go with it; rows' pages are its children.
            pagesToClose.push(c.id, ...listDescendants(db, c.id, { includeTrashed: true }).map((d) => d.id));
            // Only a trusted desktop pull can evict a page that still exists on
            // the server. Its next pull may deliver that same page in another space.
            const evicting = pullingFromServer && c.removedFromSpace;
            if (evicting) tx.insert(syncState).values({ key: "evicting_page", value: c.id }).run();
            tx.delete(pages).where(eq(pages.id, c.id)).run();
            if (evicting) tx.delete(syncState).where(eq(syncState.key, "evicting_page")).run();
            relocated.add(c.id);
            cleanThumbnails = true;
            applied++;
          } else {
            const table = c.entity === "property" ? databaseProperties : databaseViews;
            const row = tx.select({ ws: pages.workspaceId }).from(table).innerJoin(pages, eq(pages.id, table.databaseId)).where(eq(table.id, c.id)).get();
            if (row?.ws !== workspaceId) continue;
            tx.delete(table).where(eq(table.id, c.id)).run();
            applied++;
          }
        }
      }),
    );
  } finally {
    release();
  }
  collab?.closePages([...new Set([...pagesToClose, ...relocated])]);

  if (dataDir) {
    for (const id of filesToRemove)
      await fileStore(dataDir)
        .remove(id)
        .catch(() => undefined);
    if (cleanThumbnails) await cleanPdfPageCache(db, dataDir).catch(() => undefined);
  }

  // Content goes through the live editing server when someone has the page open, so their editor gets it too.
  for (const { id, update } of contentToMerge) {
    if (collab) {
      await editContent(collab, db, id, (doc) => Y.applyUpdate(doc, update));
      continue;
    }
    const y = new Y.Doc();
    const row = db.select({ id: pages.id, kind: pages.kind, pageType: pages.pageType, state: pages.contentState }).from(pages).where(eq(pages.id, id)).get();
    if (row) assertDocumentBody(row);
    if (row?.state) Y.applyUpdate(y, new Uint8Array(row.state));
    Y.applyUpdate(y, update);
    saveDocumentContent(db, id, encodeContent(y));
  }
  return applied;
}
