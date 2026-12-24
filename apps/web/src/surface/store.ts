import type { RecoveryScope } from "../team-draft-recovery/client";
import { useCallback, useSyncExternalStore } from "react";
import type { StorageLimitReason } from "@nibloft/shared";
import { applyMergePatch as mergeSurfacePatch, derivedItemId } from "@nibloft/surface";
import { itemBounds } from "./bounds";
import { uuidv7 } from "./ids";
import { compareByOrder } from "./order";
import type { Position } from "@nibloft/surface";
import type {
  AppliedTarget,
  ConflictCode,
  MergePatch,
  SurfaceConflict,
  SurfaceId,
  SurfaceItem,
  SurfaceMutation,
  SurfaceOpResult,
  CapacityLimit,
  SurfaceOperation,
  SurfaceScope,
} from "./types";

/**
 * What a Notebook or Whiteboard surface reads and changes, whatever keeps it: the memory store below (tests, the dev
 * harness, a read-only public view), or the sync engine that talks to the server (docs/SURFACE_SYNC.md). The UI only
 * ever changes content through `commit`, with the contract's mutations, so that the sync engine can send exactly what
 * the UI made: one gesture is one operation, applied whole or not at all.
 *
 * What the store shows is the state it last knew from the server with the pending operations applied over it
 * (optimistically). When an operation does not apply, the store drops it from that overlay, so the view goes back by
 * itself; `commit`'s promise and `onFailure` tell the UI, which forgets its undo entry and says so.
 */
export interface SurfaceStore {
  readonly pageId: string;
  /** False until the first read: the UI shows its skeleton and creates nothing (not even a first sheet). */
  isReady(): boolean;
  /** Every scope, sorted by (order, id): live ones and deleted sheets that can still be restored (`deletedAt` set). */
  getScopes(): readonly SurfaceScope[];
  getScope(id: SurfaceId): SurfaceScope | undefined;
  /** The live items of a scope, bottom first. Empty until the scope is loaded. The array is the same until it changes. */
  getItems(scopeId: SurfaceId): readonly SurfaceItem[];
  /** A live item. */
  getItem(id: SurfaceId): SurfaceItem | undefined;
  /** Whether a scope's items have been read. */
  isScopeLoaded(scopeId: SurfaceId): boolean;
  /** Asks for a scope's items (a sheet coming near the viewport). A store that has them all does nothing. */
  loadScope(scopeId: SurfaceId): void;
  getStatus(): SurfaceStatus;
  /**
   * Called after every change of the view, with what changed. A scope whose items have just been read counts as
   * changed, even when it is empty. Returns the unsubscribe function.
   */
  subscribe(listener: (change: SurfaceChange) => void): () => void;
  /**
   * Applies one operation over the view at once, and settles when the server has answered (the memory store: at once).
   * An operation that never left the device can wait a long time (offline): the UI never waits for it to draw.
   */
  commit(mutations: SurfaceMutation[], intent?: SurfaceIntent, freshInk?: RecoveryScope): Promise<CommitResult>;
  /** Captures the already established edit scope at the start of a new pen or highlighter gesture. */
  beginInkRecovery?(): RecoveryScope | undefined;
  /** Told of each operation that did not apply, including those settled later (after a reconnection). */
  onFailure(listener: (failure: CommitFailure) => void): () => void;
  retryStorageRefusals?(): Promise<void>;
  discardStorageRefusals?(): Promise<void>;
}

/** Gesture geometry kept locally so a conflicting erase can be reviewed and retried. */
export type SurfaceIntent = { kind: "erase"; scopeId: string; mode: "stroke" | "precise"; radius: number; path: Position[] };

export type SaveState = "saved" | "saving" | "offline" | "conflict" | "readOnly";

export interface SurfaceStatus {
  /** Optional for stores that synchronize with a remote page. */
  canEdit?: boolean;
  ready?: boolean;
  disconnected?: boolean;
  durable?: boolean;
  error?: "access" | "session" | "version" | "server" | "rollback" | "rate_limit";
  recovery?: number;
  recoveryVersion?: number;
  storageRefused?: boolean;
  /** Which limit refused them, when the server said and it is the same for all. */
  storageReason?: StorageLimitReason;
  canRetryStorage?: boolean;
  state: SaveState;
  /** Operations made here and not yet confirmed. */
  pending: number;
  /** Why nothing can be changed, when `state` is readOnly. */
  readOnlyReason?: "role" | "locked" | "read_only_token" | "public";
}

export interface SurfaceChange {
  /** The list of scopes (or one of them: paper, order, deletion, counts) changed. */
  scopes: boolean;
  /** Scopes whose items changed. */
  items: ReadonlySet<SurfaceId>;
}

export type CommitResult =
  | { outcome: "applied"; items: AppliedTarget[]; scopes: AppliedTarget[] }
  | { outcome: "conflict"; error: ConflictCode; conflicts: SurfaceConflict[]; limit?: CapacityLimit }
  | { outcome: "rejected"; error: string; message?: string; reason?: StorageLimitReason };

export interface CommitFailure {
  mutations: SurfaceMutation[];
  result: Exclude<CommitResult, { outcome: "applied" }>;
}

// ---- React ----

export function useSurfaceScopes(store: SurfaceStore): readonly SurfaceScope[] {
  const subscribe = useCallback((notify: () => void) => store.subscribe((c) => c.scopes && notify()), [store]);
  return useSyncExternalStore(subscribe, () => store.getScopes());
}

/** One scope, re-rendering only when that scope changes. */
export function useScope(store: SurfaceStore, scopeId: SurfaceId): SurfaceScope | undefined {
  const subscribe = useCallback((notify: () => void) => store.subscribe((c) => c.scopes && notify()), [store]);
  return useSyncExternalStore(subscribe, () => store.getScope(scopeId));
}

export function useScopeItems(store: SurfaceStore, scopeId: SurfaceId): readonly SurfaceItem[] {
  const subscribe = useCallback((notify: () => void) => store.subscribe((c) => c.items.has(scopeId) && notify()), [store, scopeId]);
  return useSyncExternalStore(subscribe, () => store.getItems(scopeId));
}

export function useSurfaceStatus(store: SurfaceStore): SurfaceStatus {
  const subscribe = useCallback((notify: () => void) => store.subscribe(notify), [store]);
  return useSyncExternalStore(subscribe, () => store.getStatus());
}

export const liveSheets = (scopes: readonly SurfaceScope[]) => scopes.filter((s) => s.kind === "sheet" && !s.deletedAt);

/**
 * Whether two sheet lists look the same: the same sheets in the same order at the same revisions. Every stroke bumps
 * its sheet's item counters; a list that ignores them lets the column and the strip skip re-rendering fifty sheets per
 * stroke. Code that sends a sheet's counters back to the store (`baseItemSeq`) reads them fresh with `getScope`.
 */
export function sameSheets(a: readonly SurfaceScope[], b: readonly SurfaceScope[]) {
  if (a.length !== b.length) return false;
  return a.every((s, i) => s.id === b[i]!.id && s.rev === b[i]!.rev && s.order === b[i]!.order);
}

// ---- The memory store ----

export interface MemorySeed {
  scopes?: SurfaceScope[];
  items?: SurfaceItem[];
}

export interface MemoryStoreOptions {
  pageId?: string;
  /** Milliseconds before an operation settles; without it, operations settle at once. */
  latency?: number;
  /** Shown as read-only, refusing every operation (a public link, a locked page). */
  readOnly?: SurfaceStatus["readOnlyReason"];
  /** Lets a test refuse an operation as the server would (null: let the store decide). */
  decide?: (operation: SurfaceOperation) => SurfaceOpResult | null;
  /** The live sheets a notebook can have (the contract's 500). */
  maxSheets?: number;
}

export interface MemorySurfaceStore extends SurfaceStore {
  /** Applies mutations as another device would: straight to the "server", then over the pending operations. */
  applyRemote(mutations: SurfaceMutation[]): CommitResult;
  /** Holds operations (offline) or sends them (online). */
  setOnline(online: boolean): void;
  setReadOnly(reason: SurfaceStatus["readOnlyReason"] | null): void;
  /** Every operation committed, in order, as the sync engine would send them. */
  readonly operations: SurfaceOperation[];
}

interface ItemRecord {
  item: SurfaceItem;
  deleted: boolean;
}

interface State {
  seq: number;
  scopes: Map<SurfaceId, SurfaceScope>;
  items: Map<SurfaceId, ItemRecord>;
  byScope: Map<SurfaceId, Set<SurfaceId>>;
}

const cloneState = (s: State): State => ({
  seq: s.seq,
  scopes: new Map(s.scopes),
  items: new Map(s.items),
  byScope: new Map([...s.byScope].map(([k, v]) => [k, new Set(v)])),
});

/** RFC 7396: objects merge recursively, other values replace, null removes. */
export function applyMergePatch(target: Record<string, unknown>, patch: MergePatch): Record<string, unknown> {
  return mergeSurfacePatch(target, patch);
}

type ApplyOutcome =
  | { ok: true; items: AppliedTarget[]; scopes: AppliedTarget[]; touched: Set<SurfaceId>; scopesChanged: boolean }
  | { ok: false; result: Exclude<CommitResult, { outcome: "applied" }> };

const conflict = (error: ConflictCode, c: SurfaceConflict): ApplyOutcome => ({ ok: false, result: { outcome: "conflict", error, conflicts: [c] } });
const rejected = (error: string, message: string): ApplyOutcome => ({ ok: false, result: { outcome: "rejected", error, message } });

/**
 * Applies one operation to a state as the server does (docs/SURFACE_SYNC.md, "Writing" and "Sheet operations"): in
 * order, all or nothing, every change of something that exists checked against the revision it was made from. Writes
 * are staged and only reach the state when every mutation applied. Reports the first failing mutation.
 */
function applyOperation(state: State, mutations: readonly SurfaceMutation[], maxSheets: number): ApplyOutcome {
  const items = new Map<SurfaceId, ItemRecord>();
  const scopes = new Map<SurfaceId, SurfaceScope>();
  const getItem = (id: SurfaceId) => items.get(id) ?? state.items.get(id);
  const getScope = (id: SurfaceId) => scopes.get(id) ?? state.scopes.get(id);
  const now = new Date().toISOString();
  let seq = state.seq;
  const touched = new Set<SurfaceId>();
  const itemTargets: AppliedTarget[] = [];
  const scopeTargets: AppliedTarget[] = [];
  const added = new Map<SurfaceId, Set<SurfaceId>>();
  const liveSheetCount = () => {
    const ids = new Set([...state.scopes.keys(), ...scopes.keys()]);
    let n = 0;
    for (const id of ids) {
      const s = getScope(id)!;
      if (s.kind === "sheet" && !s.deletedAt) n++;
    }
    return n;
  };
  const scopeItemIds = (scopeId: SurfaceId) => new Set([...(state.byScope.get(scopeId) ?? []), ...(added.get(scopeId) ?? [])]);
  const bumpScopeItems = (scopeId: SurfaceId, delta: number) => {
    const s = getScope(scopeId)!;
    scopes.set(scopeId, { ...s, itemSeq: seq, itemCount: s.itemCount + delta });
    touched.add(scopeId);
  };
  // A conflict reports the target's compact current state, as the server does.
  const itemState = (r: ItemRecord) => ({ id: r.item.id, scopeId: r.item.scopeId, rev: r.item.rev, deleted: r.deleted });
  const scopeState = (scope: SurfaceScope) => ({ id: scope.id, rev: scope.rev, itemSeq: scope.itemSeq, deleted: !!scope.deletedAt });
  const targets = new Set<SurfaceId>();

  for (let index = 0; index < mutations.length; index++) {
    const m = mutations[index]!;
    const target = m.op === "create" ? m.item.id : m.op === "addScope" ? m.scope.id : m.id;
    if (targets.has(target)) return rejected("invalid_input", "An id appears twice in one operation");
    targets.add(target);
    switch (m.op) {
      case "create": {
        const existing = getItem(m.item.id);
        if (existing)
          return conflict("item_exists", {
            mutation: index,
            target: "item",
            id: m.item.id,
            current: itemState(existing),
          });
        const scope = getScope(m.item.scopeId);
        if (!scope) return rejected("not_found", "No such scope");
        if (scope.deletedAt) return conflict("scope_deleted", { mutation: index, target: "scope", id: scope.id, current: scopeState(scope) });
        const bounds = itemBounds(m.item.type, m.item.payload);
        if (!bounds) return rejected("invalid_stroke", "The stroke data is not valid");
        seq++;
        const item: SurfaceItem = { ...m.item, rev: 1, bounds, createdAt: now, updatedAt: now };
        items.set(item.id, { item, deleted: false });
        if (!added.has(item.scopeId)) added.set(item.scopeId, new Set());
        added.get(item.scopeId)!.add(item.id);
        bumpScopeItems(item.scopeId, 1);
        itemTargets.push({ id: item.id, rev: 1 });
        break;
      }
      case "update":
      case "delete": {
        const existing = getItem(m.id);
        if (!existing) return rejected("not_found", "No such item");
        if (existing.deleted) return conflict("item_deleted", { mutation: index, target: "item", id: m.id, baseRev: m.baseRev, current: itemState(existing) });
        if (existing.item.rev !== m.baseRev)
          return conflict("rev_mismatch", { mutation: index, target: "item", id: m.id, baseRev: m.baseRev, current: itemState(existing) });
        const scope = getScope(existing.item.scopeId)!;
        if (scope.deletedAt) return conflict("scope_deleted", { mutation: index, target: "scope", id: scope.id, current: scopeState(scope) });
        seq++;
        const rev = m.baseRev + 1;
        if (m.op === "delete") {
          items.set(m.id, { item: { ...existing.item, rev, updatedAt: now }, deleted: true });
          bumpScopeItems(scope.id, -1);
          itemTargets.push({ id: m.id, rev, deleted: true });
        } else {
          const payload = m.payload ? applyMergePatch(existing.item.payload as Record<string, unknown>, m.payload) : existing.item.payload;
          const bounds = itemBounds(existing.item.type, payload);
          if (!bounds) return rejected("invalid_stroke", "The stroke data is not valid");
          items.set(m.id, { item: { ...existing.item, order: m.order ?? existing.item.order, payload, bounds, rev, updatedAt: now }, deleted: false });
          bumpScopeItems(scope.id, 0);
          itemTargets.push({ id: m.id, rev });
        }
        break;
      }
      case "addScope": {
        if (getScope(m.scope.id))
          return conflict("scope_exists", { mutation: index, target: "scope", id: m.scope.id, current: scopeState(getScope(m.scope.id)!) });
        if (liveSheetCount() >= maxSheets)
          return { ok: false, result: { outcome: "conflict", error: "limit_exceeded", conflicts: [], limit: "notebookSheets" } };
        seq++;
        scopes.set(m.scope.id, { ...m.scope, rev: 1, seq, itemSeq: 0, itemCount: 0, createdAt: now, updatedAt: now, deletedAt: null });
        scopeTargets.push({ id: m.scope.id, rev: 1 });
        break;
      }
      case "updateScope":
      case "deleteScope":
      case "restoreScope": {
        const scope = getScope(m.id);
        if (!scope) return rejected("not_found", "No such scope");
        const wantDeleted = m.op === "restoreScope";
        if (!!scope.deletedAt !== wantDeleted) {
          // Restoring a live sheet: already done, if the revision is the one the client saw.
          if (wantDeleted && scope.rev === m.baseRev)
            return conflict("scope_not_deleted", { mutation: index, target: "scope", id: m.id, baseRev: m.baseRev, current: scopeState(scope) });
          return wantDeleted
            ? conflict("rev_mismatch", { mutation: index, target: "scope", id: m.id, baseRev: m.baseRev, current: scopeState(scope) })
            : conflict("scope_deleted", { mutation: index, target: "scope", id: m.id, baseRev: m.baseRev, current: scopeState(scope) });
        }
        if (scope.rev !== m.baseRev)
          return conflict("rev_mismatch", { mutation: index, target: "scope", id: m.id, baseRev: m.baseRev, current: scopeState(scope) });
        if (m.op === "deleteScope") {
          if (scope.itemSeq !== m.baseItemSeq)
            return conflict("scope_changed", { mutation: index, target: "scope", id: m.id, baseItemSeq: m.baseItemSeq, current: scopeState(scope) });
          if (liveSheetCount() <= 1) return rejected("invalid_input", "A notebook always keeps one sheet");
        }
        if (m.op === "restoreScope" && liveSheetCount() >= maxSheets)
          return { ok: false, result: { outcome: "conflict", error: "limit_exceeded", conflicts: [], limit: "notebookSheets" } };
        seq++;
        const rev = scope.rev + 1;
        const next: SurfaceScope = { ...scope, rev, seq, updatedAt: now };
        if (m.op === "deleteScope") next.deletedAt = now;
        if (m.op === "restoreScope") next.deletedAt = null;
        if (m.op === "updateScope") {
          if (m.order !== undefined) next.order = m.order;
          if (m.height !== undefined) next.height = m.height;
          if (m.paper) next.paper = applyMergePatch((scope.paper ?? { kind: "blank" }) as Record<string, unknown>, m.paper) as SurfaceScope["paper"];
        }
        scopes.set(m.id, next);
        scopeTargets.push({ id: m.id, rev, ...(m.op === "deleteScope" ? { deleted: true as const } : {}) });
        break;
      }
      case "duplicateScope": {
        const source = getScope(m.sourceId);
        if (!source) return rejected("not_found", "No such scope");
        if (source.deletedAt) return conflict("scope_deleted", { mutation: index, target: "scope", id: source.id, current: scopeState(source) });
        if (m.baseItemSeq !== undefined && source.itemSeq !== m.baseItemSeq) {
          return conflict("scope_changed", { mutation: index, target: "scope", id: source.id, baseItemSeq: m.baseItemSeq, current: scopeState(source) });
        }
        if (getScope(m.id)) return conflict("scope_exists", { mutation: index, target: "scope", id: m.id, current: scopeState(getScope(m.id)!) });
        if (liveSheetCount() >= maxSheets)
          return { ok: false, result: { outcome: "conflict", error: "limit_exceeded", conflicts: [], limit: "notebookSheets" } };
        seq++;
        scopes.set(m.id, { ...source, id: m.id, order: m.order, rev: 1, seq, itemSeq: seq, itemCount: 0, createdAt: now, updatedAt: now, deletedAt: null });
        scopeTargets.push({ id: m.id, rev: 1 });
        let copied = 0;
        added.set(m.id, new Set());
        for (const id of scopeItemIds(source.id)) {
          const record = getItem(id)!;
          if (record.deleted) continue;
          seq++;
          const item: SurfaceItem = { ...record.item, id: derivedItemId(m.id, record.item.id), scopeId: m.id, rev: 1, createdAt: now, updatedAt: now };
          if (getItem(item.id)) return conflict("item_exists", { mutation: index, target: "item", id: item.id, current: itemState(getItem(item.id)!) });
          items.set(item.id, { item, deleted: false });
          added.get(m.id)!.add(item.id);
          copied++;
        }
        scopes.set(m.id, { ...getScope(m.id)!, itemSeq: seq, itemCount: copied });
        touched.add(m.id);
        break;
      }
    }
  }

  // Everything applied: the staged writes reach the state.
  for (const [id, record] of items) state.items.set(id, record);
  for (const [id, scope] of scopes) state.scopes.set(id, scope);
  for (const [scopeId, ids] of added) {
    if (!state.byScope.has(scopeId)) state.byScope.set(scopeId, new Set());
    const set = state.byScope.get(scopeId)!;
    for (const id of ids) set.add(id);
  }
  state.seq = seq;
  return { ok: true, items: itemTargets, scopes: scopeTargets, touched, scopesChanged: scopes.size > 0 || touched.size > 0 };
}

function seedState(seed: MemorySeed | undefined): State {
  const state: State = { seq: 0, scopes: new Map(), items: new Map(), byScope: new Map() };
  for (const scope of seed?.scopes ?? []) {
    state.scopes.set(scope.id, scope);
    state.seq = Math.max(state.seq, scope.seq, scope.itemSeq);
  }
  for (const item of seed?.items ?? []) {
    state.items.set(item.id, { item, deleted: false });
    if (!state.byScope.has(item.scopeId)) state.byScope.set(item.scopeId, new Set());
    state.byScope.get(item.scopeId)!.add(item.id);
  }
  return state;
}

interface Pending {
  operation: SurfaceOperation;
  resolve: (result: CommitResult) => void;
}

/**
 * A store kept in memory, playing the server's part itself: it checks every operation exactly as the contract says
 * (revisions, scope liveness, the last sheet) so that the UI meets the same refusals as with the real server.
 */
export function createMemorySurfaceStore(seed?: MemorySeed, options: MemoryStoreOptions = {}): MemorySurfaceStore {
  const pageId = options.pageId ?? uuidv7();
  const maxSheets = options.maxSheets ?? 500;
  /** What the "server" has. */
  const server = seedState(seed);
  /** What the UI sees: the server with the pending operations over it. */
  let view = options.latency ? cloneState(server) : server;
  const pending: Pending[] = [];
  let settleTimer: number | undefined;
  const operations: SurfaceOperation[] = [];
  const listeners = new Set<(change: SurfaceChange) => void>();
  const failureListeners = new Set<(failure: CommitFailure) => void>();
  let online = true;
  let readOnly = options.readOnly ?? null;
  let lastConflict = false;
  let status: SurfaceStatus = { state: "saved", pending: 0 };
  let scopesCache: SurfaceScope[] | null = null;
  const itemsCache = new Map<SurfaceId, SurfaceItem[]>();
  const EMPTY: readonly SurfaceItem[] = Object.freeze([]);

  const refreshStatus = () => {
    const state: SaveState = readOnly ? "readOnly" : pending.length ? (online ? "saving" : "offline") : lastConflict ? "conflict" : "saved";
    if (state !== status.state || pending.length !== status.pending || (readOnly ?? undefined) !== status.readOnlyReason) {
      status = { state, pending: pending.length, ...(readOnly ? { readOnlyReason: readOnly } : {}) };
    }
  };

  const emit = (change: SurfaceChange) => {
    if (change.scopes) scopesCache = null;
    for (const id of change.items) itemsCache.delete(id);
    refreshStatus();
    for (const listener of [...listeners]) listener(change);
  };
  // A store made read-only says so from the start, not from its first change.
  refreshStatus();
  const everything = (before: State): SurfaceChange => ({ scopes: true, items: new Set([...before.scopes.keys(), ...view.scopes.keys()]) });

  /** After a refusal or a remote change: the view is the server again, with the operations still pending over it. */
  const rebuildView = () => {
    if (!options.latency) return;
    view = cloneState(server);
    // An operation that no longer applies over the new state is not shown; the server says so when it is sent.
    for (const entry of pending) applyOperation(view, entry.operation.mutations, maxSheets);
  };

  const settle = (entry: Pending, custom = options.decide?.(entry.operation)) => {
    let result: CommitResult;
    let change: SurfaceChange | null = null;
    if (custom && custom.outcome !== "applied") {
      result =
        custom.outcome === "conflict"
          ? { outcome: "conflict", error: custom.error, conflicts: custom.conflicts }
          : { outcome: "rejected", error: custom.outcome === "rejected" ? custom.error : "skipped", message: "message" in custom ? custom.message : undefined };
    } else {
      const outcome = applyOperation(server, entry.operation.mutations, maxSheets);
      result = outcome.ok ? { outcome: "applied", items: outcome.items, scopes: outcome.scopes } : outcome.result;
    }
    const index = pending.indexOf(entry);
    if (index >= 0) pending.splice(index, 1);
    if (result.outcome !== "applied") {
      lastConflict = true;
      const before = view;
      rebuildView();
      change = everything(before);
    } else {
      lastConflict = false;
      change = { scopes: false, items: new Set() };
    }
    emit(change);
    entry.resolve(result);
    if (result.outcome !== "applied") for (const l of [...failureListeners]) l({ mutations: entry.operation.mutations, result });
  };

  const flush = () => {
    if (!online || settleTimer !== undefined || !pending.length) return;
    settleTimer = window.setTimeout(() => {
      settleTimer = undefined;
      if (online && pending[0]) settle(pending[0]);
      flush();
    }, options.latency);
  };

  return {
    pageId,
    operations,
    isReady: () => true,
    getScopes() {
      return (scopesCache ??= [...view.scopes.values()].sort(compareByOrder));
    },
    getScope: (id) => view.scopes.get(id),
    getItems(scopeId) {
      let list = itemsCache.get(scopeId);
      if (!list) {
        const ids = view.byScope.get(scopeId);
        if (!ids) return EMPTY;
        list = [];
        for (const id of ids) {
          const record = view.items.get(id)!;
          if (!record.deleted) list.push(record.item);
        }
        list.sort(compareByOrder);
        itemsCache.set(scopeId, list);
      }
      return list;
    },
    getItem(id) {
      const record = view.items.get(id);
      return record && !record.deleted ? record.item : undefined;
    },
    isScopeLoaded: (scopeId) => view.scopes.has(scopeId),
    loadScope: () => {},
    getStatus: () => status,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    onFailure(listener) {
      failureListeners.add(listener);
      return () => void failureListeners.delete(listener);
    },
    commit(mutations) {
      if (readOnly) return Promise.resolve({ outcome: "rejected", error: "locked", message: "This page can't be changed." });
      const operation: SurfaceOperation = { opId: uuidv7(), incarnation: "memory", generation: 1, baseSeq: server.seq, mutations };
      if (!options.latency) {
        const custom = options.decide?.(operation);
        if (custom && custom.outcome !== "applied") {
          return new Promise((resolve) => settle({ operation, resolve }, custom));
        }
        const outcome = applyOperation(server, mutations, maxSheets);
        if (!outcome.ok) {
          lastConflict = true;
          emit({ scopes: false, items: new Set() });
          for (const l of [...failureListeners]) l({ mutations, result: outcome.result });
          return Promise.resolve(outcome.result);
        }
        operations.push(operation);
        lastConflict = false;
        emit({ scopes: outcome.scopesChanged, items: outcome.touched });
        return Promise.resolve({ outcome: "applied", items: outcome.items, scopes: outcome.scopes });
      }
      // Optimistic: shown at once if it applies over what the UI sees; sent later.
      const outcome = applyOperation(view, mutations, maxSheets);
      if (!outcome.ok) {
        for (const l of [...failureListeners]) l({ mutations, result: outcome.result });
        return Promise.resolve(outcome.result);
      }
      operations.push(operation);
      return new Promise((resolve) => {
        const entry = { operation, resolve };
        pending.push(entry);
        emit({ scopes: outcome.scopesChanged, items: outcome.touched });
        flush();
      });
    },
    applyRemote(mutations) {
      const outcome = applyOperation(server, mutations, maxSheets);
      if (!outcome.ok) return outcome.result;
      const before = view;
      rebuildView();
      emit(options.latency ? everything(before) : { scopes: outcome.scopesChanged, items: outcome.touched });
      return { outcome: "applied", items: outcome.items, scopes: outcome.scopes };
    },
    setOnline(next) {
      online = next;
      if (!online && settleTimer !== undefined) {
        window.clearTimeout(settleTimer);
        settleTimer = undefined;
      }
      emit({ scopes: false, items: new Set() });
      flush();
    },
    setReadOnly(reason) {
      readOnly = reason ?? null;
      emit({ scopes: false, items: new Set() });
    },
  };
}
