import { bindNewInk, type InkAdmission } from "../../teams/recovery/journal";
import { visibleInk } from "../../policy/pending";
import { isStorageLimit, storedStorageLimit } from "../../policy/storage-limit";
import type { InkReadGuard } from "../../downloads/queue";
import { DownloadFenced } from "../../downloads/store";
import type { Replica, WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import {
  compareByOrder,
  keyBetween,
  type MergePatch,
  type NewSheet,
  type SurfaceEpoch,
  type SurfaceItemsPage,
  type SurfaceManifest,
  type SurfaceMutation,
  type SurfaceOpResult,
  type SurfaceOperation,
  type SurfaceScope,
  type StrokePayload,
  SURFACE_LIMITS,
} from "../../reuse/surface";
import type { InkEdit, SurfaceInkItem } from "../store";
import { InkAccess } from "./access";
import { activeSurfaceInk } from "./cache";
import { InkRefresh } from "./refresh";
import { confirmedItem, sameEpoch } from "./snapshot";
import { advertised, canonicalJson, nextRequest } from "./requests";
import {
  applyScopeMutations,
  chosenPaper,
  DEFAULT_PAPER,
  insertOrder,
  liveSheets,
  moveOrder,
  replacePatch,
  sameItemSet,
  wireMutation,
  type LocalMutation,
  type PaperKind,
} from "./sheets";
import { discardedInk } from "./refused";
import { newUuid } from "./uuid";
import { forgetSeen, rememberSeen } from "../objects/seen";

/**
 * The iPad side of docs/SURFACE_SYNC.md for one Notebook or Whiteboard page.
 *
 * Every finished gesture is one surface operation, written to `surface_ink_ops` in the same SQLite transaction that
 * makes it visible locally, before any network use. Confirmed items mirror the server. The view is the confirmed items
 * with the queued operations applied in journal order, so a stroke survives a force quit right after the Pencil lifts
 * and shows again offline. A pull never turns remote differences into outbound edits.
 */

export type LocalItem = { id: string; scopeId: string; type: string; order: string; rev: number; payload: Record<string, unknown> };
// Local evidence only. A complete authored base can be edited before its first
// read. An incomplete Build 6 drawing can only be previewed.
type LocalHead = SurfaceManifest & { authoredSheets?: string[]; incompleteSheets?: string[] };
type Frozen = { incarnation: string; generation: number; baseSeq: number };
type PendingOp = { sequence: number; opId: string; mutations: LocalMutation[]; frozen: Frozen | null };

export class ResyncRequired extends Error {
  constructor(readonly reason: string) {
    super(`Surface resync required: ${reason}`);
  }
}
export class SurfaceUnavailable extends Error {
  constructor(
    /**
     * `rejected` and `too_large`: the server refused a request as a whole (400 `invalid_input`, 413
     * `payload_too_large`). `proxy`: a 400 or 413 not in the server's words, so no verdict on the ink sent.
     * `unsupported`: the page's body has a stored version this app does not speak (409 `unsupported_surface_version`).
     */
    readonly reason: "read_only" | "offline" | "rejected" | "throttled" | "too_large" | "proxy" | "unsupported",
    readonly retryAfterMs?: number,
  ) {
    super(`Surface unavailable: ${reason}`);
  }
}

/** The space has no room for this operation. It left no receipt, so the same operation can be sent again later. */
export type SurfaceStorageRefusal = { opId: string; outcome: "rejected"; status: 413; error: "storage_limit"; message: string; reason?: string };

export interface SurfaceTransport {
  manifest(
    pageId: string,
    etag: string | null,
    beforeSend?: InkReadGuard["beforeSend"],
  ): Promise<{ notModified: true } | { notModified: false; manifest: SurfaceManifest; etag: string | null }>;
  items(
    pageId: string,
    scopeId: string,
    query: { since?: number; epoch?: SurfaceEpoch; next?: string },
    beforeSend?: InkReadGuard["beforeSend"],
  ): Promise<SurfaceItemsPage>;
  ops(pageId: string, operations: SurfaceOperation[], beforeSend: ReturnType<InkAccess["beforeSend"]>): Promise<(SurfaceOpResult | SurfaceStorageRefusal)[]>;
}

/**
 * A failed sync the page does not show as an error: no connection, the server asked to wait, or a body in a newer
 * version, which the page's read-only line explains in the person's language.
 */
export function quietSyncError(error: unknown): boolean {
  return error instanceof SurfaceUnavailable && (error.reason === "offline" || error.reason === "throttled" || error.reason === "unsupported");
}

/** A sheet operation this app refuses before journalling it, with the reason the person is shown. */
export class SheetRefused extends Error {
  constructor(readonly reason: "last_sheet" | "full" | "not_loaded" | "missing") {
    super(`Sheet operation refused: ${reason}`);
  }
}

export type SurfaceSnapshot = {
  manifest: SurfaceManifest | null;
  /** Live sheets or the board, in order, including sheets added on this iPad and not yet sent, with queued sheet changes applied. */
  scopes: readonly SurfaceScope[];
  incompleteSheets: readonly string[];
  items: readonly LocalItem[];
  pending: number;
  failed: number;
  editable: boolean;
  /** The server keeps this body in a newer version than this app speaks: it is shown, never written to. */
  unsupported: boolean;
  /** Queued operations that change items on each sheet, by sheet id. */
  unsent: Readonly<Record<string, number>>;
};

type PullGuard = Pick<InkReadGuard, "current" | "commit"> & {
  beforeSend?: InkReadGuard["beforeSend"];
  checkProjection(): void;
};
type ItemRow = { id: string; scope_id: string; type: string; ord: string; rev: number; payload: string };
type OpRow = { sequence: number; op_id: string; mutations: string; frozen: string | null };
type RefusedOpRow = OpRow & { error: string | null };

/** Apply mutations to a map of items. Returns false if a mutation's precondition no longer holds. */
export function applyMutations(items: Map<string, LocalItem>, mutations: readonly SurfaceMutation[]): boolean {
  let ok = true;
  for (const mutation of mutations) {
    if (mutation.op === "create") {
      const { item } = mutation;
      if (items.has(item.id)) ok = false;
      items.set(item.id, { id: item.id, scopeId: item.scopeId, type: item.type, order: item.order, rev: 1, payload: item.payload as Record<string, unknown> });
    } else if (mutation.op === "delete") {
      if (!items.delete(mutation.id)) ok = false;
    } else if (mutation.op === "update") {
      const current = items.get(mutation.id);
      if (!current) {
        ok = false;
        continue;
      }
      items.set(mutation.id, {
        ...current,
        rev: current.rev + 1,
        order: mutation.order ?? current.order,
        payload: mutation.payload ? mergePatch(current.payload, mutation.payload) : current.payload,
      });
    }
  }
  return ok;
}

function mergePatch(target: Record<string, unknown>, patch: MergePatch): Record<string, unknown> {
  const result = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (typeof value === "object" && !Array.isArray(value) && typeof result[key] === "object" && result[key] && !Array.isArray(result[key]))
      result[key] = mergePatch(result[key] as Record<string, unknown>, value as MergePatch);
    else result[key] = value;
  }
  return result;
}

export const sortItems = (items: Iterable<LocalItem>) => [...items].sort(compareByOrder);

/** Mutations for one native gesture on one scope: deletes at the expected revs, creates with order keys in place. */
export function gestureMutations(view: readonly LocalItem[], scopeId: string, edits: readonly InkEdit[]): SurfaceMutation[] {
  const scoped = sortItems(view.filter((item) => item.scopeId === scopeId));
  const byId = new Map(scoped.map((item) => [item.id, item]));
  const mutations: SurfaceMutation[] = [];
  let top = scoped.at(-1)?.order ?? null;
  for (const edit of edits) {
    const strokes = edit.items.filter((item): item is SurfaceInkItem => "payload" in item);
    const target = edit.replace === undefined ? undefined : byId.get(edit.replace);
    if (edit.replace !== undefined && !target) throw new Error("Ink changed while erasing. Retry on the latest drawing.");
    let low: string | null;
    let high: string | null;
    if (target) {
      const index = scoped.indexOf(target);
      low = scoped[index - 1]?.order ?? null;
      high = scoped[index + 1]?.order ?? null;
      mutations.push({ op: "delete", id: target.id, baseRev: target.rev });
    } else {
      low = top;
      high = null;
    }
    for (const stroke of strokes) {
      const order = keyBetween(low, high);
      low = order;
      if (!target) top = order;
      mutations.push({ op: "create", item: { id: stroke.id, scopeId, type: "stroke", order, payload: stroke.payload } });
    }
  }
  return mutations;
}

function localSheet(sheet: NewSheet, rev = 0): SurfaceScope {
  const unknown = new Date(0).toISOString();
  return { ...sheet, rev, seq: 0, itemSeq: 0, itemCount: 0, createdAt: unknown, updatedAt: unknown, deletedAt: null };
}

/** The change key of discarding refused ink of a page from Changes not sent (../InkNotSent.tsx). */

export class SurfaceInkSync {
  private confirmed = new Map<string, LocalItem>();
  /** Items other than strokes as last confirmed in this process, kept after they are deleted (`rebase`, `lastSeen`). */
  private objectsSeen = new Map<string, LocalItem>();
  /**
   * The version this iPad showed of an item a queued operation changes or removes, kept when a pull replaces it. An
   * undo made offline copies that version, so a refused erase can still be told from its undo (`dependents`).
   */
  private seen = new Map<string, LocalItem>();
  private ops: PendingOp[] = [];
  private failed = 0;
  private manifest: LocalHead | null = null;
  private etag: string | null = null;
  private cursors = new Map<string, { cursor: number; epoch: SurfaceEpoch }>();
  private listeners = new Set<() => void>();
  private snapshot: SurfaceSnapshot = { manifest: null, scopes: [], incompleteSheets: [], items: [], pending: 0, failed: 0, editable: false, unsupported: false, unsent: {} };
  /** Set when the server refuses this body's version; cleared by the next manifest it serves. */
  private unsupported = false;
  /** Sheets whose items this iPad changed since its last manifest: a queued delete of one waits for a fresh read. */
  private stale = new Set<string>();
  private loading?: Promise<void>;
  private projection = 0;
  private journalLoaded = false;
  private running?: Promise<void>;
  private readonly refreshing = new InkRefresh();
  private again = false;
  /** Set by the person's Retry until this pass has put the work refused for storage back in the queue. */
  private requeue = false;
  private readOnly = false;
  /** Gestures are journalled one at a time, each against the view that includes the previous one. */
  private commits: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly replica: Replica,
    readonly pageId: string,
    private readonly transport: SurfaceTransport,
    private readonly now: () => number = Date.now,
  ) {
    this.access = new InkAccess(replica, pageId, "surface", () => this.clear());
    // The runtime caches one engine per account/page across pane closes.
    // Refresh a mounted canvas only for a committed replacement. A clean,
    // closed engine may also have been evicted by the download DELETE trigger.
    // In that case the next open must consult SQLite again.
    this.unsubscribeProjection = replica.subscribe(({ changes }) => {
      if (this.access.retired) return;
      if (changes.some(({ table, key }) => table === "surface_ink_ops" && key === discardedInk(pageId))) void this.recountFailed();
      const replaced = changes.some(({ table, key }) => table === "surface_ink_heads" && key === "download:" + pageId);
      const creating = this.manifest?.seq === 0 && this.manifest.authoredSheets?.includes(pageId);
      const creationChanged = creating && changes.some(({ table }) =>
        table === "sync_outbox" || table === "sync_frames" || table === "database_frames" || table === "sync_catalog",
      );
      const mayHaveEvicted =
        !this.listeners.size &&
        !this.ops.length &&
        !this.failed &&
        changes.some(({ table, key }) => table === "download_pages" && (key === "unavailable:" + pageId || key === "unavailable"));
      if (!replaced && !mayHaveEvicted && !creationChanged) return;
      this.projection++;
      this.loading = undefined;
      if (this.listeners.size) void this.load().catch(() => undefined);
    });
  }

  readonly access: InkAccess;
  private readonly unsubscribeProjection: () => void;

  /** Refused operations discarded from Changes not sent no longer count as not kept on the open page. */
  private async recountFailed() {
    const pageId = this.pageId;
    const failed = await this.access.read(function* (tx) {
      const [row] = yield* tx.all<{ n: number }>(
        `SELECT count(*) AS n FROM surface_ink_ops WHERE page_id = ? AND ${visibleInk("surface_ink_ops.page_id")} AND (state = 'failed' OR NOT (${activeSurfaceInk}))`,
        [pageId],
      );
      return row?.n ?? 0;
    }).catch(() => undefined);
    if (failed === undefined || this.access.retired) return;
    this.failed = failed;
    this.publish();
  }

  private clear() {
    if (this.access.retired) this.unsubscribeProjection();
    forgetSeen(this.pageId);
    this.confirmed.clear();
    this.failed = 0;
    this.ops = [];
    this.cursors.clear();
    this.manifest = null;
    this.etag = null;
    this.readOnly = true;
    this.publish();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.loading && this.projection) void this.load().catch(() => undefined);
    return () => void this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  load() {
    if (this.access.retired) return Promise.resolve();
    const projection = this.projection;
    this.loading ??= this.readLocal(projection).catch((error: unknown) => {
      if (projection === this.projection) this.loading = undefined;
      throw error;
    });
    return this.loading;
  }

  private async readLocal(projection: number): Promise<void> {
    const pageId = this.pageId;
    const loadJournal = !this.journalLoaded;
    const state = await this.access.read(function* (tx) {
      const items = yield* tx.all<ItemRow>("SELECT id, scope_id, type, ord, rev, payload FROM surface_ink_items WHERE page_id = ?", [pageId]);
      const [head] = yield* tx.all<{ manifest: string; etag: string | null }>("SELECT manifest, etag FROM surface_ink_heads WHERE page_id = ?", [pageId]);
      const cursors = yield* tx.all<{ scope_id: string; cursor: number; incarnation: string; generation: number }>(
        "SELECT scope_id, cursor, incarnation, generation FROM surface_ink_cursors WHERE page_id = ?",
        [pageId],
      );
      if (!loadJournal) return { items, head, cursors };
      const ops = yield* tx.all<OpRow>(
        `SELECT sequence, op_id, mutations, frozen FROM surface_ink_ops WHERE page_id = ? AND ${visibleInk("surface_ink_ops.page_id")} AND state = 'queued' AND ${activeSurfaceInk} ORDER BY sequence`,
        [pageId],
      );
      const [failed] = yield* tx.all<{ n: number }>(
        `SELECT count(*) AS n FROM surface_ink_ops WHERE page_id = ? AND ${visibleInk("surface_ink_ops.page_id")} AND (state = 'failed' OR NOT (${activeSurfaceInk}))`,
        [pageId],
      );
      return { items, head, cursors, ops, failed: failed?.n ?? 0 };
    });
    if (projection !== this.projection) return this.load();
    if (!state) {
      this.loading = undefined;
      return this.clear();
    }
    this.access.check();
    if (!state.head && (state.items.length || state.ops?.length || state.cursors.length)) return this.access.replaced();
    if (state.head) {
      const manifest = JSON.parse(state.head.manifest) as LocalHead;
      if (
        manifest.pageId !== pageId ||
        manifest.pageType !== this.access.type ||
        manifest.epoch.incarnation !== this.access.generation ||
        state.cursors.some((row) => !sameEpoch(row, manifest.epoch)) ||
        (state.ops
          ? state.ops.some((row) => row.frozen && !sameEpoch(JSON.parse(row.frozen), manifest.epoch))
          : this.ops.some((op) => op.frozen && !sameEpoch(op.frozen, manifest.epoch)))
      )
        return this.access.replaced();
      this.manifest = manifest;
      this.readOnly = this.access.locked || !this.manifest.actions.edit;
      this.etag = state.head.etag;
    } else {
      this.manifest = null;
      this.etag = null;
      this.readOnly = true;
    }
    this.confirmed = new Map(state.items.map((row) => [row.id, rowItem(row)]));
    this.rememberTypes(this.confirmed.values());
    this.cursors = new Map(
      state.cursors.map((row) => [row.scope_id, { cursor: row.cursor, epoch: { incarnation: row.incarnation, generation: row.generation } }]),
    );
    // A replacement cannot change the journal. Never rehydrate it over
    // an enqueue or receipt already in progress on this engine.
    if (state.ops) {
      this.ops = state.ops.map(opFromRow);
      this.failed = state.failed;
      this.journalLoaded = true;
    }
    this.publish();
  }

  /** The view: confirmed items with queued operations applied in order. */
  view(): LocalItem[] {
    if (this.access.retired) return [];
    const items = new Map(this.confirmed);
    for (const op of this.ops) applyMutations(items, op.mutations);
    return sortItems(items.values());
  }

  // A manifest alone cannot supply a drawing. A legacy preview has local
  // content but still needs a completed read before it can accept gestures.
  scopes(): SurfaceScope[] {
    if (this.access.retired) return [];
    const visible = new Set([...(this.manifest?.authoredSheets ?? []), ...(this.manifest?.incompleteSheets ?? [])]);
    for (const [id, { epoch }] of this.cursors) if (this.manifest && sameEpoch(epoch, this.manifest.epoch)) visible.add(id);
    for (const op of this.ops) for (const mutation of op.mutations) if (mutation.op === "addScope") visible.add(mutation.scope.id);
    return this.orderedScopes().filter(({ id }) => visible.has(id));
  }

  /** Every scope this iPad knows, deleted sheets included, with the queued operations' sheet changes applied in order. */
  private projectedScopes() {
    const scopes = new Map((this.manifest?.scopes ?? []).map((scope) => [scope.id, scope]));
    const unknown = new Date(0).toISOString();
    for (const op of this.ops) applyScopeMutations(scopes, op.mutations, unknown);
    return scopes;
  }

  private orderedScopes() {
    return [...this.projectedScopes().values()].filter((scope) => scope.deletedAt === null).sort(compareByOrder);
  }

  /**
   * Journal a new blank sheet after `afterId` (the last sheet when absent), with that sheet's paper and height, as
   * the browser's "Insert a sheet after" and "Add a sheet" do. Returns its ID.
   */
  addSheet(afterId?: string): Promise<string> {
    return this.sheetOperation(async () => {
      const scopes = this.projectedScopes();
      const sheets = liveSheets(scopes.values());
      const index = afterId === undefined ? sheets.length - 1 : sheets.findIndex((sheet) => sheet.id === afterId);
      if (afterId !== undefined && index < 0) throw new SheetRefused("missing");
      const limits = this.manifest!.limits;
      const retained = [...scopes.values()].filter((scope) => scope.kind === "sheet").length;
      if (sheets.length >= advertised(limits?.notebookSheets, SURFACE_LIMITS.notebookSheets) || retained >= advertised(limits?.retainedSheets, SURFACE_LIMITS.retainedSheets))
        throw new SheetRefused("full");
      const before = sheets[index];
      const id = newUuid(this.now());
      // The whole paper, fields this app does not know included, as the browser's "Insert a sheet after" copies it.
      const paper = structuredClone(before?.paper ?? DEFAULT_PAPER);
      // The loose key, as the browser's: the last sheet's key may not be one this generator made.
      const order = insertOrder(sheets, index);
      await this.enqueue([{ op: "addScope", scope: { id, kind: "sheet", order, height: before?.height ?? 1414.2, paper } }]);
      return id;
    });
  }

  /** Move a live sheet to position `to` among the live sheets (0 is the first), as the browser's Move up and Move down do. */
  moveSheet(id: string, to: number): Promise<string | undefined> {
    return this.sheetOperation(async () => {
      const sheets = liveSheets(this.projectedScopes().values());
      const from = sheets.findIndex((sheet) => sheet.id === id);
      if (from < 0) throw new SheetRefused("missing");
      const order = moveOrder(sheets, from, to);
      if (order === null) return undefined;
      return this.enqueue([{ op: "updateScope", id, baseRev: sheets[from]!.rev, order }]);
    });
  }

  /** Give a live sheet a paper kind with its default spacing; fields this app does not know are kept. */
  setPaper(id: string, kind: PaperKind): Promise<string | undefined> {
    return this.sheetOperation(async () => {
      const sheet = liveSheets(this.projectedScopes().values()).find((scope) => scope.id === id);
      if (!sheet) throw new SheetRefused("missing");
      const paper = chosenPaper(sheet.paper, kind);
      if (!paper) return undefined;
      return this.enqueue([{ op: "updateScope", id, baseRev: sheet.rev, paper: replacePatch(sheet.paper, paper) }]);
    });
  }

  /**
   * Delete a live sheet. The server keeps it, with its items, as a restorable tombstone. Queued strokes on it are sent
   * first; the delete itself waits for a complete read of the sheet and goes out only if it still holds exactly what
   * this iPad showed (`prepareDeletes`). Returns the delete's operation ID, for `undoDelete`.
   */
  deleteSheet(id: string): Promise<string> {
    return this.sheetOperation(async () => {
      const sheets = liveSheets(this.projectedScopes().values());
      const sheet = sheets.find((scope) => scope.id === id);
      if (!sheet) throw new SheetRefused("missing");
      if (sheets.length <= 1) throw new SheetRefused("last_sheet");
      if (this.manifest?.incompleteSheets?.includes(id) || !this.scopes().some((scope) => scope.id === id)) throw new SheetRefused("not_loaded");
      const items = this.view().filter((item) => item.scopeId === id).map((item) => item.id);
      const known = this.manifest?.scopes.find((scope) => scope.id === id);
      return this.enqueue([{ op: "deleteScope", id, baseRev: sheet.rev, baseItemSeq: known?.itemSeq ?? 0, expect: { items } }]);
    });
  }

  /**
   * Undo a sheet delete made on this iPad. A delete that was never put on the wire is taken out of the queue; one that
   * may have reached the server is undone by restoring the sheet, as the browser's Undo does.
   */
  undoDelete(id: string, opId: string): Promise<void> {
    return this.sheetOperation(async () => {
      const op = this.ops.find((entry) => entry.opId === opId);
      if (op && !op.frozen && !this.running) {
        const pageId = this.pageId;
        const removed = await this.access.write(function* (tx) {
          const result = yield* tx.run(
            { table: "surface_ink_ops", key: opId },
            "DELETE FROM surface_ink_ops WHERE page_id = ? AND op_id = ? AND frozen IS NULL AND state = 'queued'",
            [pageId, opId],
          );
          return result.changes;
        });
        if (removed) {
          this.ops = this.ops.filter((entry) => entry !== op);
          this.publish();
          return;
        }
      }
      const sheet = this.projectedScopes().get(id);
      if (!sheet || sheet.deletedAt === null) return;
      await this.enqueue([{ op: "restoreScope", id, baseRev: sheet.rev }]);
    });
  }

  /** A sheet operation, journalled in order with the gestures, on a notebook this app may write. */
  private sheetOperation<T>(work: () => Promise<T>): Promise<T> {
    const next = this.commits.then(async () => {
      await this.load();
      this.access.check();
      if (this.unsupported) throw new SurfaceUnavailable("unsupported");
      if (!this.manifest || this.manifest.pageType !== "notebook") throw new Error("Open the notebook before changing its sheets.");
      if (this.readOnly || !this.manifest.actions.edit) throw new SurfaceUnavailable("read_only");
      return work();
    });
    this.commits = next.catch(() => undefined);
    return next;
  }

  private publish() {
    const scopes = this.scopes();
    const items = this.view();
    this.snapshot = {
      manifest: this.manifest,
      scopes,
      incompleteSheets: this.manifest?.incompleteSheets ?? [],
      items,
      pending: this.ops.length,
      failed: this.failed,
      editable: scopes.length > 0 && !this.readOnly && !this.unsupported && (this.manifest ? this.manifest.actions.edit : true),
      unsupported: this.unsupported,
      unsent: this.unsentBySheet(),
    };
    for (const listener of this.listeners) listener();
  }

  /** Queued operations that change items on each sheet. */
  private unsentBySheet() {
    const counts: Record<string, number> = {};
    if (!this.ops.length) return counts;
    const scopeOf = new Map<string, string>();
    for (const item of this.confirmed.values()) scopeOf.set(item.id, item.scopeId);
    for (const op of this.ops) {
      const sheets = new Set<string>();
      for (const mutation of op.mutations) {
        if (mutation.op === "create") {
          scopeOf.set(mutation.item.id, mutation.item.scopeId);
          sheets.add(mutation.item.scopeId);
        } else if (mutation.op === "update" || mutation.op === "delete") {
          const scope = scopeOf.get(mutation.id);
          if (scope) sheets.add(scope);
        }
      }
      for (const id of sheets) counts[id] = (counts[id] ?? 0) + 1;
    }
    return counts;
  }

  /** Journal one gesture. Resolves once the operation is durable on this iPad. */
  commit(scopeId: string, edits: readonly InkEdit[], recovery?: InkAdmission): Promise<string | undefined> {
    const next = this.commits.then(async () => {
      // On a body in a newer version `editable` is false, so no new gesture starts; one already under way is journalled
      // and waits with the rest of the queue, which is never sent to that body.
      await this.load();
      if (this.manifest?.incompleteSheets?.includes(scopeId)) throw new SurfaceUnavailable("read_only");
      const mutations = gestureMutations(this.view(), scopeId, edits);
      if (!mutations.length) return undefined;
      const [mutation] = mutations;
      const eligible = recovery?.target.kind === "surface" && recovery.pageId === this.pageId &&
        recovery.target.scope === scopeId && mutations.length === 1 && mutation?.op === "create" &&
        mutation.item.type === "stroke" && mutation.item.id === recovery.itemId && !this.view().some(({ id }) => id === recovery.itemId);
      return this.enqueue(mutations, eligible ? recovery : undefined);
    });
    this.commits = next.catch(() => undefined);
    return next;
  }

  gesturesSettled() {
    return this.commits;
  }

  /**
   * Journal one object gesture (../objects): `build` makes its mutations from the view that includes every earlier
   * gesture, in the same order as strokes. Resolves with what `build` returned once the operation is durable on this
   * iPad, or without queueing anything when it made no mutations. A `build` that throws queues nothing.
   */
  commitObjects<T extends { mutations: SurfaceMutation[] }>(scopeId: string, build: (view: readonly LocalItem[]) => T): Promise<T & { opId?: string }> {
    const next = this.commits.then(async () => {
      // As `commit`: on a body in a newer version `editable` is false, so no new edit starts; one already under way
      // is journalled and waits with the rest of the queue.
      await this.load();
      if (this.manifest?.incompleteSheets?.includes(scopeId) || !this.scopes().some((scope) => scope.id === scopeId)) throw new SurfaceUnavailable("read_only");
      const built = build(this.view());
      if (!built.mutations.length) return built;
      return { ...built, opId: await this.enqueue(built.mutations) };
    });
    this.commits = next.catch(() => undefined);
    return next;
  }

  private rememberTypes(items: Iterable<LocalItem>) {
    for (const item of items)
      if (item.type !== "stroke") {
        this.objectsSeen.set(item.id, item);
        rememberSeen(this.pageId, item);
      }
  }

  /** An item other than a stroke as this process last saw it confirmed, also after it was deleted. */
  lastSeen(id: string): LocalItem | undefined {
    return this.objectsSeen.get(id);
  }

  /** Items a queued operation creates, changes or removes: shown as not yet sent. */
  queuedTargets(): Set<string> {
    return new Set(this.ops.flatMap((op) => op.mutations.flatMap(mutationTargets)));
  }

  /**
   * Keep a gesture that was refused before it was queued (../objects: a text over the limit) where Changes not sent
   * lists it, as a refused operation that is never sent. Resolves with its journal sequence.
   */
  async keepRefused(mutations: SurfaceMutation[], error: string): Promise<number | undefined> {
    await this.load();
    this.access.check();
    if (!this.manifest) return undefined;
    const opId = newUuid();
    const pageId = this.pageId;
    const createdAt = this.now();
    const [sequence] = await this.access.journal(this.manifest.epoch, function* (tx) {
      const result = yield* tx.run(
        { table: "surface_ink_ops", key: opId },
        "INSERT INTO surface_ink_ops(op_id, page_id, mutations, state, error, created_at) VALUES (?, ?, ?, 'failed', ?, ?)",
        [opId, pageId, JSON.stringify(mutations), error, createdAt],
      );
      return [Number(result.lastInsertRowId)];
    });
    if (this.access.retired) return sequence;
    this.failed += 1;
    this.publish();
    return sequence;
  }

  /** Drop a refused operation kept by `keepRefused` once the gesture's view shows it again; nothing else. */
  async dropRefused(sequence: number) {
    const pageId = this.pageId;
    await this.access.write(function* (tx) {
      yield* tx.run({ table: "surface_ink_ops", key: discardedInk(pageId) }, "DELETE FROM surface_ink_ops WHERE sequence = ? AND page_id = ? AND state = 'failed'", [sequence, pageId]);
    });
    await this.recountFailed();
  }

  async enqueue(mutations: LocalMutation[], recovery?: InkAdmission): Promise<string> {
    await this.load();
    this.access.check();
    if (!this.manifest) throw new Error("Open the surface before editing.");
    const opId = newUuid();
    const pageId = this.pageId;
    const createdAt = this.now();
    const { replica } = this;
    const target = recovery?.target;
    const track = target?.kind === "surface" && sameEpoch(target, this.manifest.epoch);
    const [sequence] = await this.access.journal(this.manifest.epoch, function* (tx) {
      const result = yield* tx.run(
        { table: "surface_ink_ops", key: opId },
        "INSERT INTO surface_ink_ops(op_id, page_id, mutations, created_at) VALUES (?, ?, ?, ?)",
        [opId, pageId, JSON.stringify(mutations), createdAt],
      );
      if (track && recovery) yield* bindNewInk(tx, replica, recovery, opId);
      return [Number(result.lastInsertRowId)];
    });
    if (this.access.retired) return opId;
    this.ops.push({ sequence: sequence!, opId, mutations, frozen: null });
    this.publish();
    return opId;
  }

  /** Mounted clean reads share one pass. They never schedule another pass or send edits. */
  refresh(guard: InkReadGuard): Promise<void> {
    if (this.running) return this.running;
    return this.refreshing.run(guard, () => this.pull(false, guard));
  }

  /** Pull, then send queued operations. Concurrent calls coalesce into one more pass. */
  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        // A gesture may have been journalled during a clean read, even if its pane has since closed.
        if (this.refreshing.pending) await this.refreshing.pending.catch(() => undefined);
        do {
          this.again = false;
          await this.load();
          if (!this.access.available) return;
          await this.pull();
          this.access.check();
          if (this.requeue) {
            this.requeue = false;
            await this.requeueStorageRefusals();
          }
          if (this.manifest?.seq !== 0 || !this.manifest.authoredSheets?.includes(this.pageId)) await this.send();
        } while (this.again && (this.ops.length || this.requeue));
      } finally {
        this.running = undefined;
        // A pass that ended early sent nothing again: only another Retry may.
        this.requeue = false;
      }
    })();
    return this.running;
  }

  /**
   * The person's Retry of this page's work the server had no storage for. It is queued again only after a fresh read
   * of the page, and only while they may still edit it. Ask the server about the space first (`checkStorageRetry`).
   */
  async retryStorageRefusals(): Promise<void> {
    this.requeue = true;
    await this.sync();
    this.access.check();
  }

  /**
   * Operations keep their ID, their base and their place in the journal, so the server checks each against what
   * changed meanwhile, as on the first try. What was set aside only because it relied on one of them goes with it.
   */
  private async requeueStorageRefusals() {
    const { manifest, pageId } = this;
    if (!manifest || this.readOnly || this.unsupported) throw new SurfaceUnavailable("read_only");
    const rows = await this.access.read((tx) =>
      tx.all<RefusedOpRow>(
        `SELECT sequence, op_id, mutations, frozen, error FROM surface_ink_ops
         WHERE page_id = ? AND state = 'failed' AND (error = 'dependency_failed' OR error LIKE 'storage_limit%') AND ${activeSurfaceInk} ORDER BY sequence`,
        [pageId],
      ),
    );
    this.access.check();
    const refused: PendingOp[] = [];
    const candidates: PendingOp[] = [];
    for (const row of rows ?? []) {
      const op = opFromRow(row);
      // Work from before a restore of the page belongs to a drawing that is gone.
      if (op.frozen && !sameEpoch(op.frozen, manifest.epoch)) continue;
      candidates.push(op);
      if (isStorageLimit(row.error)) refused.push(op);
    }
    if (!refused.length) return;
    const again = [...refused, ...this.dependents(refused, candidates)];
    const queued = await this.access.write(function* (tx) {
      const changed: PendingOp[] = [];
      for (const op of again) {
        const result = yield* tx.run(
          { table: "surface_ink_ops", key: op.opId },
          `UPDATE surface_ink_ops SET state = 'queued', error = NULL WHERE op_id = ? AND page_id = ? AND state = 'failed' AND ${activeSurfaceInk}`,
          [op.opId, pageId],
        );
        if (result.changes) changed.push(op);
      }
      return changed;
    }, []);
    this.ops = [...this.ops, ...queued].sort((a, b) => a.sequence - b.sequence);
    this.failed = Math.max(0, this.failed - queued.length);
    this.publish();
  }

  /** Read the manifest and every changed scope (SURFACE_SYNC.md "Items of a scope"). */
  async pull(force = false, request?: InkReadGuard): Promise<void> {
    await this.load();
    const projection = this.projection;
    const checkProjection = () => {
      if (projection !== this.projection) throw new DownloadFenced();
    };
    const current = (): undefined => {
      checkProjection();
      request?.current();
      this.access.check();
    };
    const beforeSend = request?.beforeSend;
    const guard: PullGuard = {
      current,
      checkProjection,
      beforeSend:
        beforeSend &&
        Object.assign(
          () => {
            current();
            return beforeSend();
          },
          {
            checkAtDispatch: () => {
              current();
              beforeSend.checkAtDispatch();
            },
          },
        ),
      *commit(tx: WriteTransaction) {
        current();
        guardCommit(tx, current);
        if (request) yield* request.commit(tx);
      },
    };
    if (this.manifest?.seq === 0 && this.manifest.authoredSheets?.includes(this.pageId) &&
      !(await this.access.confirmed())) return;
    this.access.checkRequest();
    guard.current();
    let answer: Awaited<ReturnType<SurfaceTransport["manifest"]>>;
    try {
      answer = await this.transport.manifest(this.pageId, force ? null : this.etag, guard.beforeSend);
    } catch (error) {
      this.refused(error);
    }
    guard.current();
    if (this.unsupported) {
      this.unsupported = false;
      this.publish();
    }
    if (answer.notModified && !force && this.manifest) {
      await this.readScopes(this.manifest, guard);
      if (this.snapshot.manifest !== this.manifest) this.publish();
      return;
    }
    if (answer.notModified) return;
    const manifest: LocalHead = { ...answer.manifest, authoredSheets: undefined, incompleteSheets: undefined };
    if (manifest.pageId !== this.pageId || manifest.pageType !== this.access.type || manifest.epoch.incarnation !== this.access.generation)
      throw new Error("Ink generation changed.");
    if (this.manifest && !sameEpoch(this.manifest.epoch, manifest.epoch)) return this.access.replaced();
    const live = new Set(manifest.scopes.filter((scope) => scope.deletedAt === null).map((scope) => scope.id));
    const retired = [...this.cursors.keys()].filter((id) => !live.has(id));
    // Keep the authored base through an interrupted first item read, but the
    // server always decides membership, order and paper on the next pull.
    const authored = this.manifest?.authoredSheets?.filter((id) => {
      if (!live.has(id) || this.cursors.has(id)) return false;
      const previous = this.manifest?.scopes.find((scope) => scope.id === id);
      const current = manifest.scopes.find((scope) => scope.id === id);
      // The first server manifest replaces provisional metadata. After that,
      // changed ink needs an item read before it can serve as an editable base.
      return previous?.seq === 0 || (previous?.seq === current?.seq && previous?.itemSeq === current?.itemSeq);
    });
    if (authored?.length) manifest.authoredSheets = authored;
    const incomplete = this.manifest?.incompleteSheets?.filter((id) => live.has(id) && !this.cursors.has(id));
    if (incomplete?.length) manifest.incompleteSheets = incomplete;
    const pageId = this.pageId;
    await this.access.write(function* (tx) {
      yield* guard.commit(tx);
      // Even a 200 can repeat the current manifest. Do not release a
      // complete download (and cause another transfer) on a no-op poll.
      yield* tx.run(
        { table: "surface_ink_heads", key: pageId },
        `INSERT INTO surface_ink_heads(page_id, manifest, etag) VALUES (?, ?, ?)
         ON CONFLICT(page_id) DO UPDATE SET manifest=excluded.manifest, etag=excluded.etag
         WHERE manifest <> excluded.manifest`,
        [pageId, JSON.stringify(manifest), answer.etag],
      );
      if (retired.length)
        yield* tx.run(
          { table: "surface_ink_cursors", key: pageId },
          "DELETE FROM surface_ink_cursors WHERE page_id = ? AND scope_id IN (SELECT value FROM json_each(?))",
          [pageId, JSON.stringify(retired)],
        );
    });
    guard.checkProjection();
    for (const id of retired) this.cursors.delete(id);
    this.manifest = manifest;
    this.etag = answer.etag;
    this.readOnly = this.access.locked || !manifest.actions.edit;
    this.publish();
    await this.readScopes(manifest, guard);
    // A complete read under this manifest covers every change this iPad made before it.
    this.stale.clear();
  }

  /** Remember a refusal of this body's version (never written to, shown with its reason), then pass the error on. */
  private refused(error: unknown): never {
    if (error instanceof SurfaceUnavailable && error.reason === "unsupported" && !this.unsupported) {
      this.unsupported = true;
      this.publish();
    }
    throw error;
  }

  private needsRead(manifest: SurfaceManifest, scope: SurfaceScope) {
    const known = this.cursors.get(scope.id);
    if (!known || !sameEpoch(known.epoch, manifest.epoch)) return true;
    return scope.itemSeq > known.cursor || known.cursor < manifest.lowWater || known.cursor > manifest.seq;
  }

  private async readScopes(manifest: SurfaceManifest, guard: PullGuard) {
    guard.current();
    const wanted = manifest.scopes.filter((scope) => scope.deletedAt === null && (scope.kind === "sheet" || scope.kind === "board"));
    for (const scope of wanted) {
      if (!this.needsRead(manifest, scope)) continue;
      await this.readScope(manifest, scope.id, guard);
    }
    // Items of deleted or unknown scopes are no longer shown.
    const live = new Set(wanted.map((scope) => scope.id));
    const stale = [...this.confirmed.values()].filter((item) => !live.has(item.scopeId));
    if (stale.length) {
      const pageId = this.pageId;
      await this.access.write(function* (tx) {
        yield* guard.commit(tx);
        for (const item of stale)
          yield* tx.run({ table: "surface_ink_items", key: item.id }, "DELETE FROM surface_ink_items WHERE page_id = ? AND id = ?", [pageId, item.id]);
      });
      guard.checkProjection();
      this.remember(stale.map((item) => item.id));
      for (const item of stale) this.confirmed.delete(item.id);
      this.publish();
    }
  }

  private async readScope(manifest: SurfaceManifest, scopeId: string, guard: PullGuard) {
    const known = this.cursors.get(scopeId);
    let delta = known && sameEpoch(known.epoch, manifest.epoch) && known.cursor >= manifest.lowWater && known.cursor <= manifest.seq ? known.cursor : undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const pages: SurfaceItemsPage[] = [];
        this.access.checkRequest();
        guard.current();
        let page: SurfaceItemsPage;
        try {
          page = await this.transport.items(this.pageId, scopeId, delta === undefined ? {} : { since: delta, epoch: manifest.epoch }, guard.beforeSend);
        } catch (error) {
          this.refused(error);
        }
        pages.push(page);
        while (page.next !== null) {
          this.access.checkRequest();
          guard.current();
          page = await this.transport.items(this.pageId, scopeId, { next: page.next }, guard.beforeSend);
          pages.push(page);
        }
        this.access.check();
        guard.current();
        if (pages.some((part) => part.scopeId !== scopeId || !sameEpoch(part.epoch, manifest.epoch))) throw new Error("Ink scope changed.");
        await this.applyRead(scopeId, pages, delta === undefined, guard);
        return;
      } catch (error) {
        if (!(error instanceof ResyncRequired) || delta === undefined) throw error;
        delta = undefined;
      }
    }
  }

  private async applyRead(scopeId: string, pages: SurfaceItemsPage[], full: boolean, guard: PullGuard) {
    const last = pages.at(-1)!;
    const epoch = last.epoch;
    const cursor = last.cursor!;
    const upserts = new Map<string, LocalItem>();
    const deletes = new Set<string>();
    for (const page of pages) {
      for (const item of page.items) {
        upserts.set(item.id, confirmedItem(item));
        deletes.delete(item.id);
      }
      for (const tomb of page.deleted) {
        upserts.delete(tomb.id);
        deletes.add(tomb.id);
      }
    }
    const missing = full ? [...this.confirmed.values()].filter((item) => item.scopeId === scopeId && !upserts.has(item.id)).map((item) => item.id) : [];
    for (const id of missing) deletes.add(id);
    const pageId = this.pageId;
    const confirmed = this.confirmed;
    const write = [...upserts.values()].filter((item) => full || (confirmed.get(item.id)?.rev ?? 0) < item.rev);
    const head = this.manifest;
    let updatedHead: LocalHead | undefined;
    if (head && sameEpoch(head.epoch, epoch)) {
      for (const field of ["authoredSheets", "incompleteSheets"] as const) {
        const ids = head[field];
        if (ids?.includes(scopeId)) {
          updatedHead ??= { ...head };
          updatedHead[field] = ids.length === 1 ? undefined : ids.filter((id) => id !== scopeId);
        }
      }
    }
    await this.access.write(function* (tx: WriteTransaction) {
      yield* guard.commit(tx);
      if (updatedHead)
        yield* tx.run({ table: "surface_ink_heads", key: pageId }, "UPDATE surface_ink_heads SET manifest = ? WHERE page_id = ?", [
          JSON.stringify(updatedHead),
          pageId,
        ]);
      for (const item of write) {
        yield* tx.run(
          { table: "surface_ink_items", key: item.id },
          `INSERT OR REPLACE INTO surface_ink_items(page_id, id, scope_id, type, ord, rev, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [pageId, item.id, item.scopeId, item.type, item.order, item.rev, JSON.stringify(item.payload)],
        );
      }
      for (const id of deletes)
        yield* tx.run({ table: "surface_ink_items", key: id }, "DELETE FROM surface_ink_items WHERE page_id = ? AND id = ?", [pageId, id]);
      yield* tx.run(
        { table: "surface_ink_cursors", key: `${pageId}:${scopeId}` },
        "INSERT OR REPLACE INTO surface_ink_cursors(page_id, scope_id, cursor, incarnation, generation) VALUES (?, ?, ?, ?, ?)",
        [pageId, scopeId, cursor, epoch.incarnation, epoch.generation],
      );
    });
    guard.checkProjection();
    this.remember([...write.map((item) => item.id), ...deletes]);
    for (const item of write) confirmed.set(item.id, item);
    this.rememberTypes(write);
    for (const id of deletes) confirmed.delete(id);
    this.cursors.set(scopeId, { cursor, epoch });
    if (updatedHead) this.manifest = updatedHead;
    this.publish();
  }

  /**
   * Send queued operations in journal order, freezing each one's epoch and base before its first send. A request stays
   * within the operations, mutations and bytes the manifest advertises. A frozen operation keeps its ID and frozen
   * fields whichever request carries it, so the server recognises a resend by its receipt.
   */
  private async send() {
    // Lowered when the server or a proxy in front of it refuses a request as a whole (400 or 413).
    let cap = 50;
    for (let pass = 0; pass < 24 && this.ops.length && this.manifest && !this.readOnly; pass++) {
      const ready = await this.prepareDeletes();
      if (ready === "again") continue;
      if (ready === 0) {
        // The first queued operation is a sheet delete that needs a complete read of its sheet first.
        await this.pull(true);
        continue;
      }
      const manifest = this.manifest;
      const { limits } = manifest;
      const frozen: Frozen = { incarnation: manifest.epoch.incarnation, generation: manifest.epoch.generation, baseSeq: this.baseSeq() };
      const operations = nextRequest(
        this.ops.slice(0, ready),
        { operations: [] },
        {
          entries: Math.min(advertised(limits.opsPerRequest, SURFACE_LIMITS.opsPerRequest), cap),
          units: advertised(limits.mutationsPerRequest, SURFACE_LIMITS.mutationsPerRequest),
          bytes: advertised(limits.requestBytes, SURFACE_LIMITS.requestBytes),
        },
        (op): SurfaceOperation => ({ opId: op.opId, ...(op.frozen ?? frozen), mutations: op.mutations.map(wireMutation) }),
        (op) => op.mutations.length,
      );
      if (operations === "too_large") {
        await this.fail([this.ops[0]!], "too_large");
        continue;
      }
      const batch = this.ops.slice(0, operations.length);
      const ids = batch.map((op) => op.opId);
      const freeze = batch.filter((op) => !op.frozen);
      if (freeze.length) {
        // A prepared delete carries the itemSeq of the read it was checked against: saved with the freeze, so a
        // resend after a relaunch is byte for byte the operation the server may already hold a receipt for.
        // Only a delete changes its mutations; every other row keeps its stored text untouched.
        await this.access.write(function* (tx) {
          for (const op of freeze)
            if (op.mutations.some((mutation) => mutation.op === "deleteScope"))
              yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET frozen = ?, mutations = ? WHERE op_id = ?", [
                JSON.stringify(frozen),
                JSON.stringify(op.mutations),
                op.opId,
              ]);
            else yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET frozen = ? WHERE op_id = ?", [JSON.stringify(frozen), op.opId]);
        }, ids);
        for (const op of freeze) op.frozen = frozen;
      }
      let results: Awaited<ReturnType<SurfaceTransport["ops"]>>;
      try {
        this.access.checkRequest();
        results = await this.transport.ops(this.pageId, operations, this.access.beforeSend(ids));
      } catch (error) {
        await this.access.holdRefusedWrite(error);
        if (error instanceof SurfaceUnavailable && error.reason === "unsupported") this.refused(error);
        if (error instanceof SurfaceUnavailable && error.reason === "read_only") {
          this.readOnly = true;
          this.publish();
          return;
        }
        if (error instanceof SurfaceUnavailable && (error.reason === "rejected" || error.reason === "too_large" || error.reason === "proxy")) {
          // Refused as a whole, so nothing was applied. Split, to get under a lower limit or to find the operation
          // the server refuses. Only the server's own refusal of a single operation fails it; any other keeps the
          // queue as it is and ends this pass, shown as not synced and tried again on the next sync.
          if (batch.length > 1) cap = Math.floor(batch.length / 2);
          else if (error.reason === "proxy") throw error;
          else {
            await this.fail(batch, error.reason);
            cap = 50;
          }
          continue;
        }
        throw error;
      }
      this.access.check();
      let repull = false;
      let full = false;
      for (const [index, result] of results.entries()) {
        const op = batch[index];
        if (!op || result.opId !== op.opId) break;
        if (result.outcome === "applied") {
          await this.acknowledge(op, result);
          // Reconcile the local projection while online. The receipt is already durable. A queued delete of a sheet
          // whose items this changed needs the fresh read too.
          if (op.mutations.some(isScopeMutation) || this.ops.some((queued) => queued.mutations.some((mutation) => mutation.op === "deleteScope" && this.stale.has(mutation.id))))
            repull = true;
        } else if (result.outcome === "skipped") {
          // A full space says nothing about what this iPad shows, so what waited behind it needs no new read of the page.
          if (!full) repull = true;
        } else if (result.outcome === "rejected" && result.error === "storage_limit") {
          await this.fail([op], storedStorageLimit(result.reason));
          full = true;
        } else if (result.outcome === "rejected" && (result.error === "stale_epoch" || result.error === "rebase_required" || result.error === "base_ahead")) {
          await this.rebase();
          repull = true;
          break;
        } else {
          // A conflict or refusal: the first change committed wins. Keep the operation for recovery, off the view.
          await this.fail([op], result.outcome === "conflict" ? result.error : result.error);
          repull = true;
        }
      }
      if (repull) await this.pull(true);
    }
  }

  /**
   * Check each sheet delete before its first send (`deleteSheet`). Returns how many leading queued operations can go
   * now: a delete waits behind queued operations on its sheet, and for a complete read after they were acknowledged.
   * It then goes out with the `itemSeq` of that read only if the sheet holds exactly the items this iPad showed when
   * it was deleted; otherwise it is refused here (`scope_changed`), as the server would refuse a stale `itemSeq`, and
   * the sheet stays. `again`: a delete was refused, so the queue changed.
   */
  private async prepareDeletes(): Promise<number | "again"> {
    const manifest = this.manifest!;
    for (const [index, op] of this.ops.entries()) {
      if (op.frozen) continue;
      for (const [at, mutation] of op.mutations.entries()) {
        if (mutation.op !== "deleteScope" || !mutation.expect) continue;
        if (this.ops.slice(0, index).some((earlier) => touchesSheet(earlier, mutation.id, this.confirmed))) return index;
        const scope = manifest.scopes.find((entry) => entry.id === mutation.id);
        // Gone or deleted on the server: sent as it is, the server answers with the sheet's state.
        if (!scope || scope.deletedAt !== null) continue;
        const read = this.cursors.get(scope.id);
        if (this.stale.has(scope.id) || !read || !sameEpoch(read.epoch, manifest.epoch) || read.cursor < scope.itemSeq) return index;
        const items = [...this.confirmed.values()].filter((item) => item.scopeId === scope.id).map((item) => item.id);
        if (!sameItemSet(items, mutation.expect.items)) {
          await this.fail([op], "scope_changed");
          return "again";
        }
        const mutations = [...op.mutations];
        mutations[at] = { ...mutation, baseItemSeq: scope.itemSeq };
        op.mutations = mutations;
      }
    }
    return this.ops.length;
  }

  /** baseSeq: the highest committed seq seen in this epoch from a manifest or a completed item read. */
  private baseSeq() {
    const manifest = this.manifest!;
    let seq = manifest.seq;
    for (const { cursor, epoch } of this.cursors.values()) if (sameEpoch(epoch, manifest.epoch)) seq = Math.max(seq, cursor);
    return seq;
  }

  private async acknowledge(op: PendingOp, result: Extract<SurfaceOpResult, { outcome: "applied" }>) {
    // Frozen retries follow a pull. A replay confirms delivery. That pull
    // may already contain a later edit or deletion of the same target.
    const mutations = result.replayed ? [] : op.mutations;
    const items = new Map(this.confirmed);
    applyMutations(items, mutations);
    const revs = new Map(result.items.map((target) => [target.id, target]));
    const pageId = this.pageId;
    const changed: LocalItem[] = [];
    const removed: string[] = [];
    const head = this.manifest!;
    const sheets: SurfaceScope[] = [];
    for (const mutation of mutations) {
      if (mutation.op !== "addScope" || head.scopes.some((scope) => scope.id === mutation.scope.id)) continue;
      const target = result.scopes?.find(({ id }) => id === mutation.scope.id);
      if (!target?.deleted) sheets.push(localSheet(mutation.scope, target?.rev));
    }
    // A sheet change is projected into the head with the revision the server gave it, until the next manifest.
    const changes = mutations.filter((mutation) => mutation.op === "updateScope" || mutation.op === "deleteScope" || mutation.op === "restoreScope");
    let scopes: SurfaceScope[] | undefined;
    if (sheets.length || changes.length) {
      const known = new Map([...head.scopes, ...sheets].map((scope) => [scope.id, scope]));
      applyScopeMutations(known, changes, new Date(this.now()).toISOString());
      for (const target of result.scopes ?? []) {
        const scope = known.get(target.id);
        if (scope && changes.some((mutation) => "id" in mutation && mutation.id === target.id)) known.set(target.id, { ...scope, rev: target.rev });
      }
      scopes = [...known.values()].sort(compareByOrder);
    }
    const projected = scopes
      ? {
          ...head,
          scopes,
          ...(sheets.length ? { authoredSheets: [...(head.authoredSheets ?? []), ...sheets.map((s) => s.id)] } : {}),
        }
      : undefined;
    for (const mutation of op.mutations) {
      if (mutation.op === "create") this.stale.add(mutation.item.scopeId);
      else if (mutation.op === "update" || mutation.op === "delete") {
        const scope = this.confirmed.get(mutation.id)?.scopeId;
        if (scope) this.stale.add(scope);
      }
    }
    for (const mutation of mutations) {
      const id = mutation.op === "create" ? mutation.item.id : mutation.op === "update" || mutation.op === "delete" ? mutation.id : undefined;
      if (!id) continue;
      const target = revs.get(id);
      const item = items.get(id);
      if (target?.deleted || !item) removed.push(id);
      else changed.push({ ...item, rev: target?.rev ?? item.rev });
    }
    await this.access.write(
      function* (tx) {
        if (projected) {
          const saved = yield* tx.run({ table: "surface_ink_heads", key: pageId }, "UPDATE surface_ink_heads SET manifest = ?, etag = NULL WHERE page_id = ?", [
            JSON.stringify(projected),
            pageId,
          ]);
          if (!saved.changes) throw new Error("Missing local notebook manifest");
        }
        for (const item of changed)
          yield* tx.run(
            { table: "surface_ink_items", key: item.id },
            "INSERT OR REPLACE INTO surface_ink_items(page_id, id, scope_id, type, ord, rev, payload) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [pageId, item.id, item.scopeId, item.type, item.order, item.rev, JSON.stringify(item.payload)],
          );
        for (const id of removed)
          yield* tx.run({ table: "surface_ink_items", key: id }, "DELETE FROM surface_ink_items WHERE page_id = ? AND id = ?", [pageId, id]);
        yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "DELETE FROM surface_ink_ops WHERE op_id = ?", [op.opId]);
      },
      [op.opId],
    );
    if (projected) {
      this.manifest = projected;
      this.etag = null;
    }
    for (const item of changed) this.confirmed.set(item.id, item);
    this.rememberTypes(changed);
    for (const id of removed) this.confirmed.delete(id);
    this.ops = this.ops.filter((entry) => entry !== op);
    this.publish();
  }

  /** Keep the shown version of each of `ids` that a pull is about to replace, while a queued operation targets it. */
  private remember(ids: readonly string[]) {
    if (!this.ops.length) {
      this.seen.clear();
      return;
    }
    const targeted = new Set(this.ops.flatMap((op) => op.mutations.flatMap((mutation) => (mutation.op === "update" || mutation.op === "delete" ? [mutation.id] : []))));
    for (const id of ids) {
      const shown = this.confirmed.get(id);
      if (shown && targeted.has(id) && !this.seen.has(id)) this.seen.set(id, shown);
    }
  }

  /**
   * Move `ops` to recovery, with the later queued operations that rely on them (`dependents`). Not after
   * `operation_id_reused`: the server holds a receipt under that ID, so the operation was applied and what was built
   * on it is sent as usual.
   */
  private async fail(ops: PendingOp[], reason: string) {
    const dependents = reason === "operation_id_reused" ? [] : this.dependents(ops);
    const all = [...ops, ...dependents];
    await this.access.write(
      function* (tx) {
        for (const op of all)
          yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET state = 'failed', error = ? WHERE op_id = ?", [
            dependents.includes(op) ? "dependency_failed" : reason,
            op.opId,
          ]);
      },
      all.map((op) => op.opId),
    );
    const failed = new Set(all);
    this.ops = this.ops.filter((op) => !failed.has(op));
    this.failed += all.length;
    this.publish();
  }

  /**
   * Those of `candidates` that only make sense after one of `failed`, which is not sent: they target an item or sheet
   * that it, or another such operation, created, changed or removed, or they bring back the exact content one of
   * them removed or changed (undoing an erase brings a stroke back under a new ID). Sent alone they would duplicate
   * a stroke or leave the page in a state nobody drew.
   */
  private dependents(failed: readonly PendingOp[], candidates: readonly PendingOp[] = this.ops): PendingOp[] {
    const skipped = new Set(failed);
    const targets = new Set<string>();
    const added = new Set<string>();
    const removed = new Set<string>();
    const items = new Map(this.confirmed);
    const result: PendingOp[] = [];
    for (const op of candidates) {
      const dependent = !skipped.has(op) && op.mutations.some((mutation) => relies(mutation, targets, added, removed));
      if (!skipped.has(op) && !dependent) {
        applyMutations(items, op.mutations);
        continue;
      }
      if (dependent) {
        skipped.add(op);
        result.push(op);
      }
      for (const mutation of op.mutations) {
        for (const id of mutationTargets(mutation)) targets.add(id);
        if (mutation.op === "addScope") added.add(mutation.scope.id);
        if (mutation.op !== "update" && mutation.op !== "delete") continue;
        for (const before of [items.get(mutation.id), this.seen.get(mutation.id)]) if (before) removed.add(canonicalJson(before.payload));
      }
    }
    return result;
  }

  /**
   * After a stale epoch or an expired base: read everything again, then rebuild each queued operation against the
   * current items under a fresh operation ID (SURFACE_SYNC.md "Lifecycle and recovery"). Creates of new IDs keep
   * their content. A delete of a changed or missing stroke drops its operation, so an erase never brings back part
   * of a stroke someone else already removed. A change of any other item (a text) keeps the revision it was made
   * against (`rebasedMutation`): changed meanwhile, it is refused as `rebase_conflict`, and what relies on it as
   * `dependency_failed`; already applied (its receipt purged), it is done.
   */
  private async rebase() {
    this.cursors.clear();
    this.etag = null;
    const pageId = this.pageId;
    // Item types as this iPad knew them, so a text the server no longer has is still told apart from a stroke.
    const known = new Map([...this.objectsSeen.values()].map((item) => [item.id, item.type]));
    await this.access.write(function* (tx) {
      yield* tx.run({ table: "surface_ink_cursors", key: pageId }, "DELETE FROM surface_ink_cursors WHERE page_id = ?", [pageId]);
    });
    await this.pull(true);
    for (const item of this.confirmed.values()) known.set(item.id, item.type);
    let items = new Map(this.confirmed);
    // Sheet changes keep their base revision: one rebuilt against a sheet someone else changed meanwhile could
    // undo that change unseen, so it goes to recovery instead. A delete is checked again before it is sent.
    let scopes = new Map((this.manifest?.scopes ?? []).map((scope) => [scope.id, scope]));
    const keep: PendingOp[] = [];
    const done: PendingOp[] = [];
    const drop = new Map<PendingOp, string>();
    // Items other than strokes whose refused change later operations may rely on.
    const refused = new Set<string>();
    // Items other than strokes with a change counted as done by its content: the server's revision may then be someone
    // else's, so their later changes go by content too (`rebasedMutation`).
    const byContent = new Set<string>();
    for (const op of this.ops) {
      for (const mutation of op.mutations) if (mutation.op === "create" && mutation.item.type !== "stroke") known.set(mutation.item.id, mutation.item.type);
      const trial = new Map(items);
      const trialScopes = new Map(scopes);
      const rebased = op.mutations.map((mutation) => rebasedMutation(mutation, trial, known, byContent));
      const relying = op.mutations.some((mutation) => mutationTargets(mutation).some((id) => refused.has(id)));
      const mutations = rebased.filter((mutation): mutation is LocalMutation => mutation !== "done" && mutation !== "conflict");
      const sheetsHold = mutations.every((mutation) => {
        if (mutation.op === "addScope") return !trialScopes.has(mutation.scope.id);
        if (mutation.op !== "updateScope" && mutation.op !== "deleteScope" && mutation.op !== "restoreScope") return true;
        const scope = trialScopes.get(mutation.id);
        return !!scope && scope.rev === mutation.baseRev && (mutation.op === "restoreScope") === (scope.deletedAt !== null);
      });
      if (
        relying ||
        !sheetsHold ||
        rebased.includes("conflict") ||
        mutations.some((mutation) => "baseRev" in mutation && mutation.baseRev < 0) ||
        !applyMutations(trial, mutations)
      ) {
        drop.set(op, relying ? "dependency_failed" : "rebase_conflict");
        for (const mutation of op.mutations)
          for (const id of mutationTargets(mutation)) if (known.has(id) && known.get(id) !== "stroke") refused.add(id);
        continue;
      }
      op.mutations.forEach((mutation, i) => {
        if (rebased[i] === "done" && (mutation.op === "update" || mutation.op === "delete")) byContent.add(mutation.id);
      });
      applyScopeMutations(trialScopes, mutations, new Date(0).toISOString());
      items = trial;
      scopes = trialScopes;
      if (!mutations.length) done.push(op);
      else keep.push({ ...op, opId: newUuid(), mutations, frozen: null });
    }
    const before = this.ops;
    await this.access.write(
      function* (tx) {
        for (const op of before) {
          const next = keep.find((entry) => entry.sequence === op.sequence);
          if (next)
            yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET op_id = ?, mutations = ?, frozen = NULL WHERE sequence = ?", [
              next.opId,
              JSON.stringify(next.mutations),
              op.sequence,
            ]);
          else if (done.includes(op))
            // Already on the server: nothing is left to send.
            yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "DELETE FROM surface_ink_ops WHERE sequence = ?", [op.sequence]);
          else
            yield* tx.run({ table: "surface_ink_ops", key: op.opId }, "UPDATE surface_ink_ops SET state = 'failed', error = ? WHERE sequence = ?", [
              drop.get(op) ?? "rebase_conflict",
              op.sequence,
            ]);
        }
      },
      before.map((op) => op.opId),
    );
    this.ops = keep;
    this.failed += drop.size;
    this.publish();
  }
}

/**
 * A queued change rebuilt for a rebase. Strokes take the server's current revision, as they always have. Any other
 * item keeps the revision its gesture was made against (the earlier queued changes of the same item are already in
 * `items`): a change made over someone else's is a conflict, never a silent overwrite. A change the server already
 * has (applied, its receipt purged) is done: a patch that changes nothing, or a delete of an item that is gone.
 *
 * A create of an item other than a stroke whose ID the server already has is done only when the server's item is
 * exactly that create (revision 1, same type, sheet, order and payload): the server never reuses an ID, so revision 1
 * is then this create and the changes queued after it keep their revisions. Otherwise it is a conflict.
 *
 * Once a change of an item counted as done by its content (`byContent`), the server's revision may be someone else's
 * that happens to contain it (the browser set the same colour and a new text in one change), so a later change of the
 * item goes by content as well, whatever its revision: done when it changes nothing, otherwise a conflict. A follow-up of this iPad's own applied change can then be listed instead of sent; its text
 * stays in Changes not sent, where a silent overwrite would lose the browser's.
 */
function rebasedMutation<M extends SurfaceMutation>(
  mutation: M,
  items: ReadonlyMap<string, LocalItem>,
  known: ReadonlyMap<string, string>,
  byContent: ReadonlySet<string>,
): M | "done" | "conflict" {
  if (mutation.op === "create" && mutation.item.type !== "stroke") {
    const current = items.get(mutation.item.id);
    if (!current) return mutation;
    const same =
      current.rev === 1 &&
      current.type === mutation.item.type &&
      current.scopeId === mutation.item.scopeId &&
      current.order === mutation.item.order &&
      canonicalJson(current.payload) === canonicalJson(mutation.item.payload);
    return same ? "done" : "conflict";
  }
  if (mutation.op !== "update" && mutation.op !== "delete") return mutation;
  const current = items.get(mutation.id);
  const type = current?.type ?? known.get(mutation.id);
  if (type === undefined || type === "stroke") return { ...mutation, baseRev: current?.rev ?? -1 };
  if (current && current.rev === mutation.baseRev && !byContent.has(mutation.id)) return mutation;
  if (mutation.op === "delete") return current ? "conflict" : "done";
  if (!current) return "conflict";
  const unchangedPayload = !mutation.payload || canonicalJson(mergePatch(current.payload, mutation.payload)) === canonicalJson(current.payload);
  const unchangedOrder = mutation.order === undefined || mutation.order === current.order;
  return unchangedPayload && unchangedOrder ? "done" : "conflict";
}

/** Items and sheets a mutation creates, changes or removes. */
function mutationTargets(mutation: SurfaceMutation): string[] {
  switch (mutation.op) {
    case "create":
      return [mutation.item.id];
    case "addScope":
      return [mutation.scope.id];
    case "duplicateScope":
      return [mutation.id, mutation.sourceId];
    default:
      return [mutation.id];
  }
}

/**
 * Whether `mutation` relies on a failed operation. Strokes rely on their sheet only when a failed operation added it:
 * a refused move, paper change, delete or restore leaves the sheet in place on the server, and the strokes go on
 * their own (the server refuses them if the sheet is in fact deleted).
 */
function relies(mutation: SurfaceMutation, targets: ReadonlySet<string>, added: ReadonlySet<string>, removed: ReadonlySet<string>) {
  if (mutationTargets(mutation).some((id) => targets.has(id))) return true;
  return mutation.op === "create" && (added.has(mutation.item.scopeId) || (removed.size > 0 && removed.has(canonicalJson(mutation.item.payload))));
}

const isScopeMutation = (mutation: SurfaceMutation) =>
  mutation.op === "addScope" || mutation.op === "updateScope" || mutation.op === "deleteScope" || mutation.op === "restoreScope";

/** Whether `op` adds, changes or removes `sheetId` or an item on it. */
function touchesSheet(op: PendingOp, sheetId: string, confirmed: ReadonlyMap<string, LocalItem>) {
  const created = new Set<string>();
  return op.mutations.some((mutation) => {
    if (mutation.op === "create") {
      if (mutation.item.scopeId === sheetId) created.add(mutation.item.id);
      return mutation.item.scopeId === sheetId;
    }
    if (mutation.op === "update" || mutation.op === "delete") return created.has(mutation.id) || confirmed.get(mutation.id)?.scopeId === sheetId;
    return mutationTargets(mutation).includes(sheetId);
  });
}

function rowItem(row: ItemRow): LocalItem {
  return { id: row.id, scopeId: row.scope_id, type: row.type, order: row.ord, rev: row.rev, payload: JSON.parse(row.payload) as Record<string, unknown> };
}

function opFromRow(row: OpRow): PendingOp {
  return {
    sequence: row.sequence,
    opId: row.op_id,
    mutations: JSON.parse(row.mutations) as LocalMutation[],
    frozen: row.frozen ? (JSON.parse(row.frozen) as Frozen) : null,
  };
}

/** Native ink items of one scope, in drawing order. */
export function strokeItems(items: readonly LocalItem[], scopeId: string): SurfaceInkItem[] {
  return items.filter((item) => item.scopeId === scopeId && item.type === "stroke").map((item) => ({ id: item.id, payload: item.payload as StrokePayload }));
}
