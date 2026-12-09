import type { HistoryEntry } from "../history";
import { uuidv7 } from "../ids";
import { compareByOrder, keyAfter, keysBetween, MAX_KEY_LENGTH } from "../order";
import type { Affine, MergePatch, NewItem, SurfaceItem, SurfaceMutation, SurfacePayload } from "../types";
import { afterOf, itemsChanged, itemsUpdated, snapshotOf, toNewItem, type Change, type ChangeEntry, type IdMap } from "./entries";
import { canTransform, transformPatch, translation } from "./geometry";

/**
 * What each action on a board sends: the contract's mutations, with the revision each change is made against and the
 * order keys that place new and reordered items, and the undo entry that reverses it. Pure: given the board's items as
 * the store shows them. Tested in test/whiteboard.test.ts.
 */

export interface Action {
  mutations: SurfaceMutation[];
  entry: HistoryEntry;
}

export interface UpdateAction extends Action {
  entry: ChangeEntry;
  changes: Change[];
}

/** The highest order key on the board (pending items included: the store shows them). */
const topKey = (items: readonly SurfaceItem[]) => items[items.length - 1]?.order ?? null;

/** `count` keys above everything, falling back to stacking on the top key when it can't be split. */
function keysOnTop(items: readonly SurfaceItem[], count: number): string[] {
  const keys: string[] = [];
  let previous = topKey(items);
  while (keys.length < count) {
    try {
      const next = keyAfter(previous);
      if (next.length <= MAX_KEY_LENGTH) {
        previous = next;
        keys.push(next);
        continue;
      }
    } catch {
      // The protocol lets us share the adjacent key and use the fresh IDs as the tie-break.
    }
    return keys.concat(Array<string>(count - keys.length).fill(previous ?? "a0"));
  }
  return keys;
}

/** New items on top of the board, in the order given. */
export function createItems(ids: IdMap, scopeId: string, items: readonly SurfaceItem[], made: readonly { type: string; payload: SurfacePayload }[]) {
  const keys = keysOnTop(items, made.length);
  const created: NewItem[] = made.map((m, i) => ({ id: uuidv7(), scopeId, type: m.type, order: keys[i]!, payload: m.payload }));
  return {
    created,
    mutations: created.map((item) => ({ op: "create" as const, item })),
    entry: itemsChanged(
      ids,
      [],
      created.map((item) => ({ item, rev: 1 })),
    ),
  };
}

export function deleteItems(ids: IdMap, targets: readonly SurfaceItem[]): Action | null {
  if (!targets.length) return null;
  return {
    mutations: targets.map((item) => ({ op: "delete" as const, id: item.id, baseRev: item.rev })),
    entry: itemsChanged(
      ids,
      targets.map((item) => ({ item: toNewItem(item), rev: item.rev })),
      [],
    ),
  };
}

/** Updates of several items, each against its current revision, with the entry that sets the fields back. */
export function updateItems(ids: IdMap, updates: readonly { item: SurfaceItem; patch?: MergePatch; order?: string }[]): UpdateAction | null {
  const real = updates.filter((u) => (u.patch && Object.keys(u.patch).length) || (u.order !== undefined && u.order !== u.item.order));
  if (!real.length) return null;
  const mutations: SurfaceMutation[] = [];
  const changes: Change[] = [];
  for (const { item, patch, order } of real) {
    const m: Extract<SurfaceMutation, { op: "update" }> = { op: "update", id: item.id, baseRev: item.rev };
    if (order !== undefined) m.order = order;
    if (patch && Object.keys(patch).length) m.payload = patch;
    mutations.push(m);
    changes.push({
      id: item.id,
      rev: item.rev + 1,
      base: { id: item.id, rev: item.rev },
      before: snapshotOf(item, m.payload, order),
      after: afterOf(item, m.payload, order),
    });
  }
  return { mutations, changes, entry: itemsUpdated(ids, changes) };
}

/** Items moved or scaled by `m`; `scale` also scales their content (see `transformPatch`). Unknown types stay. */
export function transformItems(ids: IdMap, targets: readonly SurfaceItem[], m: Affine, scale?: number, onInvalid?: () => void): UpdateAction | null {
  const updates: { item: SurfaceItem; patch: MergePatch }[] = [];
  for (const item of targets) {
    if (!canTransform(item)) continue;
    const patch = transformPatch(item, m, scale);
    if (!patch) {
      onInvalid?.();
      return null;
    }
    updates.push({ item, patch });
  }
  return updateItems(ids, updates);
}

export const moveItems = (ids: IdMap, targets: readonly SurfaceItem[], dx: number, dy: number, onInvalid?: () => void) =>
  transformItems(ids, targets, translation(dx, dy), undefined, onInvalid);

/** Copies of items (fresh ids) moved by an offset, on top of the board in their relative order. */
export function duplicateItems(
  ids: IdMap,
  scopeId: string,
  items: readonly SurfaceItem[],
  targets: readonly SurfaceItem[],
  dx: number,
  dy: number,
  onInvalid?: () => void,
): ReturnType<typeof createItems> {
  const sorted = [...targets].filter(canTransform).sort(compareByOrder);
  const m = translation(dx, dy);
  const made = [];
  for (const item of sorted) {
    const patch = transformPatch(item, m);
    if (!patch) {
      onInvalid?.();
      return createItems(ids, scopeId, items, []);
    }
    made.push({ type: item.type, payload: { ...item.payload, ...patch } });
  }
  return createItems(ids, scopeId, items, made);
}

/**
 * The selected items brought above everything else (or sent below), keeping their order among themselves. Nothing
 * when they are there already.
 */
export function reorderItems(
  ids: IdMap,
  items: readonly SurfaceItem[],
  targets: readonly SurfaceItem[],
  where: "front" | "back",
  onUnplaceable?: () => void,
): UpdateAction | null {
  if (!targets.length) return null;
  const chosen = new Set(targets.map((t) => t.id));
  const sorted = [...targets].sort(compareByOrder);
  const others = items.filter((i) => !chosen.has(i.id));
  if (!others.length) return null;
  const edge = where === "front" ? others[others.length - 1]! : others[0]!;
  const beyond = (item: Pick<SurfaceItem, "id" | "order">) => (where === "front" ? compareByOrder(item, edge) > 0 : compareByOrder(item, edge) < 0);
  if (sorted.every(beyond)) return null;
  let keys: string[] = [];
  try {
    keys = where === "front" ? keysBetween(edge.order, null, sorted.length) : keysBetween(null, edge.order, sorted.length);
  } catch {
    // A foreign key can be valid on the wire without being extensible by the generator.
  }
  if (!keys.length || keys.some((key) => key.length > MAX_KEY_LENGTH)) {
    const tied = sorted.map(({ id }) => ({ id, order: edge.order }));
    if (!tied.every((item, i) => beyond(item) && (i === 0 || compareByOrder(tied[i - 1]!, item) < 0))) {
      onUnplaceable?.();
      return null;
    }
    keys = tied.map(({ order }) => order);
  }
  return updateItems(
    ids,
    sorted.map((item, i) => ({ item, order: keys[i] })),
  );
}
