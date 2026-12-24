import { canonicalJson } from "@nibloft/surface";
import { uuidv7 } from "./ids";
import type { CommitResult, SurfaceIntent, SurfaceStore } from "./store";
import type { MergePatch, NewItem, Paper, SurfaceId, SurfaceMutation } from "./types";

/**
 * Undo and redo as operations through the store, never as local state put back: what the user undoes is sent like
 * any other change, so that every device sees it, and it follows the contract's rules (docs/SURFACE_SYNC.md,
 * "Conflicts"): an item id is used once, so undoing an erase creates the stroke again under a fresh id; undoing a
 * stroke deletes it at the revision it was made with. An entry knows only the items it made or removed, so changes
 * other people make to other items meanwhile change nothing; if they changed or erased one of its own items, the
 * store refuses the undo and the entry is dropped rather than overwriting their change.
 */
export interface HistoryEntry {
  /** The operation that reverses this entry now, and the entry that reverses that one (redo, or undo again). */
  invert(store: SurfaceStore): { mutations: SurfaceMutation[]; inverse: HistoryEntry } | null;
}

const inverseRollbacks = new WeakMap<HistoryEntry, () => void>();

/** Revert speculative bookkeeping for a history inverse if the operation is refused. */
export function trackInverseRollback(inverse: HistoryEntry, rollback: () => void): void {
  inverseRollbacks.set(inverse, rollback);
}

/** Items an operation added (with the revision it left them at) and removed (with their content). */
export function itemsEntry(removed: readonly NewItem[], added: readonly { item: NewItem; rev: number }[]): HistoryEntry {
  return itemEntry(
    removed.map((item) => ({ item, rev: 1 })),
    added,
  );
}

type ItemVersion = { item: NewItem; rev: number };
const itemDeltas = new WeakMap<HistoryEntry, { removed: ItemVersion[]; added: ItemVersion[] }>();

function itemEntry(removed: ItemVersion[], added: readonly ItemVersion[]): HistoryEntry {
  const delta = { removed, added: [...added] };
  const entry: HistoryEntry = {
    invert() {
      // The removed items come back under new ids, where they were in the z-order.
      const restored = delta.removed.map(({ item }) => ({ ...item, id: uuidv7() }));
      const mutations: SurfaceMutation[] = [
        ...delta.added.map(({ item, rev }) => ({ op: "delete" as const, id: item.id, baseRev: rev })),
        ...restored.map((item) => ({ op: "create" as const, item })),
      ];
      return {
        mutations,
        inverse: itemEntry(
          delta.added,
          restored.map((item) => ({ item, rev: 1 })),
        ),
      };
    },
  };
  itemDeltas.set(entry, delta);
  return entry;
}

/**
 * A sheet added (or duplicated): undone by deleting it, redone by restoring it. `items` are the ids the sheet held
 * when this entry was made (none for a new sheet, the copies for a duplicate): the undo never deletes a sheet that
 * shows anything else, such as someone else's writing; the delete also names the sheet's `itemSeq`, so the server
 * refuses it if anyone wrote there since this device last read the sheet. Strokes this person drew on it later are
 * undone first, since they are later entries.
 */
export function sheetAddedEntry(id: SurfaceId, items: Iterable<SurfaceId> = []): HistoryEntry {
  const kept = new Set(items);
  return {
    invert(store) {
      const scope = store.getScope(id);
      if (!scope || scope.deletedAt) return null;
      // Unread items: the store refuses the delete until the sheet is read (its itemSeq is checked against it).
      if (store.isScopeLoaded(id) && store.getItems(id).some((item) => !kept.has(item.id))) return null;
      return {
        mutations: [{ op: "deleteScope", id, baseRev: scope.rev, baseItemSeq: scope.itemSeq }],
        inverse: sheetDeletedEntry(
          id,
          store.getItems(id).map((item) => item.id),
        ),
      };
    },
  };
}

/** A sheet deleted: undone by restoring it (its items were kept with it). `items`: the ids it held when deleted. */
export function sheetDeletedEntry(id: SurfaceId, items: Iterable<SurfaceId> = []): HistoryEntry {
  const kept = [...items];
  return {
    invert(store) {
      const scope = store.getScope(id);
      if (!scope || !scope.deletedAt) return null;
      return { mutations: [{ op: "restoreScope", id, baseRev: scope.rev }], inverse: sheetAddedEntry(id, kept) };
    },
  };
}

/** A sheet's order or paper changed: undone by setting the previous values again. */
export function sheetChangedEntry(
  id: SurfaceId,
  before: { order?: string; paper?: Paper | null },
  after: { order?: string; paper?: Paper | null },
): HistoryEntry {
  return {
    invert(store) {
      const scope = store.getScope(id);
      if (!scope || scope.deletedAt) return null;
      if (after.order !== undefined && scope.order !== after.order) return null;
      if (after.paper !== undefined && canonicalJson(scope.paper) !== canonicalJson(after.paper)) return null;
      const m: Extract<SurfaceMutation, { op: "updateScope" }> = { op: "updateScope", id, baseRev: scope.rev };
      if (before.order !== undefined) m.order = before.order;
      if (before.paper !== undefined) m.paper = replacePatch(scope.paper, before.paper);
      return { mutations: [m], inverse: sheetChangedEntry(id, after, before) };
    },
  };
}

/** A merge patch that turns `current` into exactly `wanted` (fields it lacks are removed with null). */
export function replacePatch(current: object | null, wanted: object | null): MergePatch {
  const before = current as Record<string, unknown> | null;
  const removed = Object.keys(before ?? {}).filter((key) => !Object.hasOwn(wanted ?? {}, key));
  const patch: [string, unknown][] = removed.map((key) => [key, null]);
  for (const [key, value] of Object.entries(wanted ?? {})) {
    const previous = before && Object.hasOwn(before, key) ? before[key] : undefined;
    if (Object.is(previous, value)) continue;
    const replacement =
      value && typeof value === "object" && !Array.isArray(value)
        ? replacePatch(previous && typeof previous === "object" && !Array.isArray(previous) ? previous : null, value)
        : value;
    patch.push([key, replacement]);
  }
  return Object.fromEntries(patch);
}

const CHANGED: Exclude<CommitResult, { outcome: "applied" }> = { outcome: "conflict", error: "scope_changed", conflicts: [] };
const NOT_YET = new Set(["scope_not_ready", "not_ready"]);

export interface UndoHistoryOptions {
  /** Entries kept (the oldest go first). */
  limit?: number;
  /**
   * Told when an undo or redo could not apply (someone changed the same strokes meanwhile), including an entry that no
   * longer matches what is there (`scope_changed` with no conflicts listed: a sheet changed or deleted by someone else).
   */
  onDropped?: (result: Exclude<CommitResult, { outcome: "applied" }>) => void;
}

/**
 * The undo and redo stacks of one surface. Bounded; the inverse goes on the other stack as soon as it is committed
 * (the store shows it at once) and is taken off again if the store refuses it.
 */
export class UndoHistory {
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private listeners = new Set<() => void>();
  private readonly limit: number;
  private readonly onDropped?: UndoHistoryOptions["onDropped"];
  private version = 0;

  constructor(options: UndoHistoryOptions = {}) {
    this.limit = options.limit ?? 200;
    this.onDropped = options.onDropped;
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  isLatest(entry: HistoryEntry): boolean {
    return this.redoStack.length === 0 && this.undoStack.at(-1) === entry;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private emit() {
    for (const l of [...this.listeners]) l();
  }

  /** Records what the user just did. A new action clears the redo stack, as everywhere. */
  push(entry: HistoryEntry) {
    this.version++;
    this.undoStack.push(entry);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack = [];
    this.emit();
  }

  /** Commits a change and records its entry; the entry is forgotten if the store refuses the change. */
  async record(
    store: SurfaceStore,
    mutations: SurfaceMutation[],
    entry: HistoryEntry,
    intent?: SurfaceIntent,
    freshInk?: ReturnType<NonNullable<SurfaceStore["beginInkRecovery"]>>,
  ): Promise<CommitResult> {
    const delta = itemDeltas.get(entry);
    if (delta?.removed.length) {
      const revisions = new Map(mutations.flatMap((m) => (m.op === "delete" ? [[m.id, m.baseRev] as const] : [])));
      delta.removed = delta.removed.map((removed) => ({ ...removed, rev: revisions.get(removed.item.id) ?? removed.rev }));
    }
    const redo = this.redoStack;
    const oldest = this.undoStack.length === this.limit ? this.undoStack[0] : undefined;
    this.push(entry);
    const version = this.version;
    const result = await store.commit(mutations, intent, freshInk);
    if (result.outcome !== "applied") {
      if (this.version === version) {
        this.redoStack = redo;
        if (oldest) this.undoStack.unshift(oldest);
      }
      this.remove(entry);
    }
    return result;
  }

  undo(store: SurfaceStore) {
    return this.step(store, this.undoStack, this.redoStack);
  }

  redo(store: SurfaceStore) {
    return this.step(store, this.redoStack, this.undoStack);
  }

  clear() {
    this.version++;
    this.undoStack = [];
    this.redoStack = [];
    this.emit();
  }

  private remove(entry: HistoryEntry) {
    this.undoStack = this.undoStack.filter((e) => e !== entry);
    this.redoStack = this.redoStack.filter((e) => e !== entry);
    this.emit();
  }

  /**
   * Undoes this entry (the Undo of a notice and Ctrl+Z are the same history step): at once if it is the latest; if
   * the person did something else since, its inverse is recorded as a new action. False if it was undone already.
   */
  async undoEntry(store: SurfaceStore, entry: HistoryEntry): Promise<boolean> {
    if (this.undoStack.at(-1) === entry) return this.undo(store);
    if (!this.undoStack.includes(entry)) return false;
    this.undoStack = this.undoStack.filter((e) => e !== entry);
    const inverted = entry.invert(store);
    if (!inverted) {
      this.emit();
      this.onDropped?.(CHANGED);
      return false;
    }
    const result = await this.record(store, inverted.mutations, inverted.inverse);
    if (result.outcome !== "applied") this.onDropped?.(result);
    return result.outcome === "applied";
  }

  private async step(store: SurfaceStore, from: HistoryEntry[], to: HistoryEntry[]): Promise<boolean> {
    const entry = from.pop();
    if (!entry) return false;
    const version = ++this.version;
    const inverted = entry.invert(store);
    if (!inverted) {
      this.emit();
      this.onDropped?.(CHANGED);
      return false;
    }
    const rollback = this.remapRestoredItems(entry, inverted.inverse);
    to.push(inverted.inverse);
    if (to.length > this.limit) to.shift();
    this.emit();
    const result = await store.commit(inverted.mutations);
    const revertInverse = inverseRollbacks.get(inverted.inverse);
    inverseRollbacks.delete(inverted.inverse);
    if (result.outcome === "applied") return true;
    rollback();
    revertInverse?.();
    this.remove(inverted.inverse);
    // Refused only for now (a sheet still being read): the step stays available to try again.
    if (result.outcome === "rejected" && NOT_YET.has(result.error) && this.version === version) {
      from.push(entry);
      this.emit();
    }
    this.onDropped?.(result);
    return false;
  }

  private remapRestoredItems(entry: HistoryEntry, inverse: HistoryEntry): () => void {
    const removed = itemDeltas.get(entry)?.removed;
    const restored = itemDeltas.get(inverse)?.added;
    if (!removed?.length || !restored) return () => {};
    const byId = new Map(removed.map((version, i) => [version.item.id, { rev: version.rev, next: restored[i]! }]));
    const rollback: (() => void)[] = [];
    for (const other of [...this.undoStack, ...this.redoStack]) {
      const delta = itemDeltas.get(other);
      if (!delta) continue;
      delta.added = delta.added.map((previous, i) => {
        const found = byId.get(previous.item.id);
        // A remote revision of the erased item cannot stand in for the one an earlier gesture made.
        if (!found || previous.rev !== found.rev) return previous;
        rollback.push(() => {
          if (delta.added[i] === found.next) delta.added[i] = previous;
        });
        return found.next;
      });
    }
    return () => rollback.forEach((revert) => revert());
  }
}
