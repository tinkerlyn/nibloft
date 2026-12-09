import { applyMergePatch } from "@nibloft/surface";
import { trackInverseRollback, type HistoryEntry } from "../history";
import { uuidv7 } from "../ids";
import { compareByOrder } from "../order";
import type { SurfaceStore } from "../store";
import type { MergePatch, NewItem, SurfaceItem, SurfaceMutation } from "../types";
import { boardWriteProblem } from "./write";

/**
 * Undo entries of a board, for the shared `UndoHistory`. The rule is the Notebook's (docs/SURFACE_SYNC.md,
 * "Conflicts"): an id is used once, so undoing a delete creates the item again under a fresh id, and every change is
 * checked against the revision the entry left the item at, so that someone else's later change is never overwritten.
 *
 * What the Notebook's entries don't need and a board does: an item moved, then deleted, then both undone. Undoing the
 * delete brings the item back under a new id; undoing the move must then find it there. `IdMap` remembers which
 * (id, revision) became which, so that every entry of the same history follows the item to its current id.
 */

export class IdMap {
  private links = new Map<string, { id: string; rev: number }>();

  /** The item that was `id` at revision `rev` is now `toId` at revision `toRev` (made again with the same content). */
  link(id: string, rev: number, toId: string, toRev: number) {
    const key = `${id}@${rev}`;
    const previous = this.links.get(key);
    const next = { id: toId, rev: toRev };
    this.links.set(key, next);
    return () => {
      if (this.links.get(key) !== next) return;
      if (previous) this.links.set(key, previous);
      else this.links.delete(key);
    };
  }

  resolve(id: string, rev: number): { id: string; rev: number } {
    let current = { id, rev };
    for (let next: { id: string; rev: number } | undefined; (next = this.links.get(`${current.id}@${current.rev}`));) {
      current = next;
    }
    return current;
  }
}

export const toNewItem = (item: SurfaceItem): NewItem => ({ id: item.id, scopeId: item.scopeId, type: item.type, order: item.order, payload: item.payload });

/** An item as an entry keeps it: its content and the revision the entry expects it at. */
export interface Kept {
  item: NewItem;
  rev: number;
}

/**
 * Items an action added (expected at their revision) and removed (with their content and the revision they had).
 * Inverting deletes the added ones and creates the removed ones under fresh ids, in their old place in the z-order.
 */
export function itemsChanged(ids: IdMap, removed: readonly Kept[], added: readonly Kept[]): HistoryEntry {
  return {
    invert(store) {
      const current: SurfaceItem[] = [];
      for (const a of added) {
        const r = ids.resolve(a.item.id, a.rev);
        const item = store.getItem(r.id);
        if (!item || item.rev !== r.rev) return null;
        current.push(item);
      }
      const sorted = [...removed].sort((a, b) => compareByOrder(a.item, b.item));
      const restored = sorted.map(({ item }) => ({ ...item, id: uuidv7() }));
      const mutations: SurfaceMutation[] = [
        ...current.map((item) => ({ op: "delete" as const, id: item.id, baseRev: item.rev })),
        ...restored.map((item) => ({ op: "create" as const, item })),
      ];
      const scopeId = (restored[0] ?? current[0])?.scopeId;
      if (!scopeId || boardWriteProblem(mutations, store.getItems(scopeId).length, (id) => store.getItem(id))) return null;
      const rollbacks = sorted.map(({ item, rev }, i) => {
        const target = ids.resolve(item.id, rev);
        return ids.link(target.id, target.rev, restored[i]!.id, 1);
      });
      const inverse = itemsChanged(
        ids,
        current.map((item) => ({ item: toNewItem(item), rev: item.rev })),
        restored.map((item) => ({ item, rev: 1 })),
      );
      trackInverseRollback(inverse, () => rollbacks.reverse().forEach((revert) => revert()));
      return { mutations, inverse };
    },
  };
}

/** The fields a change touched, as they were or became: `undefined` is a field that was absent. */
export interface Snapshot {
  order?: string;
  payload?: Record<string, unknown>;
}

export interface Change {
  id: string;
  /** The revision the action left the item at. */
  rev: number;
  /** The item as it was before the action (id and revision): undoing puts it back in that state, under a new revision. */
  base: { id: string; rev: number };
  before: Snapshot;
  after: Snapshot;
}

/** The merge patch that sets these fields to these values (absent ones removed). */
export function patchOf(values: Record<string, unknown>): MergePatch {
  const patch: MergePatch = {};
  for (const [key, value] of Object.entries(values)) patch[key] = value === undefined ? null : isObject(value) ? patchOf(value) : value;
  return patch;
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function touchedValues(payload: Record<string, unknown>, patch: MergePatch): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(patch).map(([field, value]) => {
      const saved = payload[field];
      return [field, isObject(value) && isObject(saved) ? touchedValues(saved, value) : saved];
    }),
  );
}

/** Before-values of the fields a patch changes, read from the item as it is. */
export function snapshotOf(item: SurfaceItem, patch: MergePatch | undefined, order?: string): Snapshot {
  const snapshot: Snapshot = {};
  if (order !== undefined) snapshot.order = item.order;
  if (patch) snapshot.payload = touchedValues(item.payload, patch);
  return snapshot;
}

/** The "after" side of a patch, as a snapshot (nested objects merged over the item's, as the store merges them). */
export function afterOf(item: SurfaceItem, patch: MergePatch | undefined, order?: string): Snapshot {
  return { order, payload: patch ? touchedValues(applyMergePatch(item.payload, patch), patch) : undefined };
}

/**
 * Items changed in place (moved, resized, restyled, reordered, text edited). Inverting sets the touched fields back,
 * each update checked against the revision the action left the item at. `extend` folds a following change of the same
 * items into the entry (arrow-key nudges in a row are one step to undo).
 */
export interface ChangeEntry extends HistoryEntry {
  readonly changes: readonly Change[];
  extend(next: readonly Change[]): (() => void) | null;
}

export function itemsUpdated(ids: IdMap, initial: readonly Change[]): ChangeEntry {
  let changes = initial.slice();
  const entry: ChangeEntry = {
    get changes() {
      return changes;
    },
    extend(next) {
      if (next.length !== changes.length) return null;
      const byId = new Map(next.map((c) => [c.id, c]));
      const merged: Change[] = [];
      for (const c of changes) {
        const r = ids.resolve(c.id, c.rev);
        const n = byId.get(r.id);
        if (!n || n.rev !== r.rev + 1) return null;
        merged.push({ id: n.id, rev: n.rev, base: c.base, before: c.before, after: n.after });
      }
      const previous = changes;
      changes = merged;
      return () => {
        if (changes === merged) changes = previous;
      };
    },
    invert(store: SurfaceStore) {
      const mutations: SurfaceMutation[] = [];
      const inverse: Change[] = [];
      for (const c of changes) {
        const r = ids.resolve(c.id, c.rev);
        const item = store.getItem(r.id);
        if (!item || item.rev !== r.rev) return null;
        const m: Extract<SurfaceMutation, { op: "update" }> = { op: "update", id: r.id, baseRev: r.rev };
        if (c.before.order !== undefined) m.order = c.before.order;
        if (c.before.payload) m.payload = patchOf(c.before.payload);
        mutations.push(m);
        inverse.push({ id: r.id, rev: r.rev + 1, base: r, before: c.after, after: c.before });
      }
      // The state before the action is now the item at its next revision: older entries, which expect the item as
      // it was then, find it there (create, move, undo, undo: the creation's entry finds the note moved back).
      const rollbacks = changes.map((c) => {
        const r = ids.resolve(c.id, c.rev);
        const base = ids.resolve(c.base.id, c.base.rev);
        return ids.link(base.id, base.rev, r.id, r.rev + 1);
      });
      const inverseEntry = itemsUpdated(ids, inverse);
      trackInverseRollback(inverseEntry, () => rollbacks.reverse().forEach((revert) => revert()));
      return { mutations, inverse: inverseEntry };
    },
  };
  return entry;
}

/** The entry of an operation that only creates and deletes items (an erase), from the items it deletes. */
export function entryOfMutations(ids: IdMap, mutations: readonly SurfaceMutation[], byId: (id: string) => SurfaceItem | undefined): HistoryEntry {
  const removed: Kept[] = [];
  const added: Kept[] = [];
  for (const m of mutations) {
    if (m.op === "delete") {
      const item = byId(m.id);
      if (item) removed.push({ item: toNewItem(item), rev: item.rev });
    } else if (m.op === "create") added.push({ item: m.item, rev: 1 });
  }
  return itemsChanged(ids, removed, added);
}
