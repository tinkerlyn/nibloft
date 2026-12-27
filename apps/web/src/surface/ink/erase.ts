import { splitStroke, strokeHitsCircle, type Position, type Stroke } from "@nibloft/surface";
import { itemsEntry, type HistoryEntry } from "../history";
import { uuidv7 } from "../ids";
import { keysBetween, MAX_KEY_LENGTH } from "../order";
import type { Affine, Bounds, NewItem, SurfaceItem, SurfaceMutation } from "../types";
import { strokePayload } from "./capture";

/**
 * The eraser's operations. Erasing whole strokes is one operation deleting each stroke the eraser touched; erasing a
 * part is one operation that deletes each touched stroke and creates its remaining pieces (docs/SURFACE_SYNC.md: "the
 * stroke goes and its pieces come, together or not at all"). Strokes with a transform are cut in their own coordinates,
 * and the pieces keep the transform.
 */

export interface EraseOperation {
  mutations: SurfaceMutation[];
  entry: HistoryEntry;
}

export const toNewItem = (item: SurfaceItem): NewItem => ({ id: item.id, scopeId: item.scopeId, type: item.type, order: item.order, payload: item.payload });

/** A point and a radius in the stroke's own coordinates (the inverse of its transform). */
export function toLocal(points: readonly Position[], radius: number, transform: Affine | undefined): { points: Position[]; radius: number } {
  if (!transform) return { points: points.slice(), radius };
  const [a, b, c, d, tx, ty] = transform;
  const det = a * d - b * c;
  const local = points.map(({ x, y }) => ({ x: (d * (x - tx) - c * (y - ty)) / det, y: (-b * (x - tx) + a * (y - ty)) / det }));
  // A uniform scale divides the radius; a skewed one is approximated by its mean scale.
  return { points: local, radius: radius / Math.sqrt(Math.abs(det)) };
}

export function strokeTouched(stroke: Stroke, transform: Affine | undefined, center: Position, radius: number): boolean {
  const local = toLocal([center], radius, transform);
  return strokeHitsCircle(stroke, { ...local.points[0]!, radius: local.radius });
}

/** The box around the eraser's way. */
export const sweptBounds = (way: readonly Position[], radius: number): Bounds => [
  Math.min(...way.map((p) => p.x)) - radius,
  Math.min(...way.map((p) => p.y)) - radius,
  Math.max(...way.map((p) => p.x)) + radius,
  Math.max(...way.map((p) => p.y)) + radius,
];

/** Whether the eraser met the stroke on its way: circles half a radius apart, so that a quick swipe misses nothing. */
export function sweptOver(stroke: Stroke, transform: Affine | undefined, way: readonly Position[], radius: number): boolean {
  return way.some((p, i) => {
    const q = way[i - 1] ?? p;
    const steps = Math.max(1, Math.ceil(Math.hypot(p.x - q.x, p.y - q.y) / (radius / 2)));
    for (let k = 0; k <= steps; k++) {
      const c = { x: q.x + ((p.x - q.x) * k) / steps, y: q.y + ((p.y - q.y) * k) / steps };
      if (strokeTouched(stroke, transform, c, radius)) return true;
    }
    return false;
  });
}

/** What remains of a stroke after the eraser's path: [stroke] when it was missed, [] when it is gone. */
export function eraseFrom(stroke: Stroke, transform: Affine | undefined, path: readonly Position[], radius: number): Stroke[] {
  const local = toLocal(path, radius, transform);
  return splitStroke(stroke, local.points, local.radius);
}

/**
 * Keys for the pieces. A key that another client made outside the usual scheme (the contract accepts any 1–64
 * characters of the alphabet) can't be split: the pieces then share the stroke's key, ordered among themselves by
 * their time-ordered ids.
 */
function piecesKeys(own: string, next: string | null, count: number): string[] {
  try {
    const keys = keysBetween(own, next, count);
    if (keys.every((key) => key.length <= MAX_KEY_LENGTH)) return keys;
  } catch {
    // Equal or foreign keys can still be used with the id tie-break.
  }
  return Array.from({ length: count }, () => own);
}

export function eraseWhole(items: readonly SurfaceItem[]): EraseOperation | null {
  if (!items.length) return null;
  return {
    mutations: items.map((item) => ({ op: "delete", id: item.id, baseRev: item.rev })),
    entry: itemsEntry(items.map(toNewItem), []),
  };
}

/**
 * Erases parts of strokes: each touched stroke is deleted and its pieces created, with order keys between the stroke's
 * own key and the next higher one in the scope, so that the pieces keep its place in the z-order.
 */
export function erasePart(scopeItems: readonly SurfaceItem[], cuts: readonly { item: SurfaceItem; pieces: readonly Stroke[] }[]): EraseOperation | null {
  if (!cuts.length) return null;
  const mutations: SurfaceMutation[] = [];
  const created: { item: NewItem; rev: number }[] = [];
  for (const { item, pieces } of cuts) {
    mutations.push({ op: "delete", id: item.id, baseRev: item.rev });
    if (!pieces.length) continue;
    const next = scopeItems.find((other) => other.order > item.order)?.order ?? null;
    const keys = piecesKeys(item.order, next, pieces.length);
    const transform = (item.payload as { transform?: Affine }).transform;
    pieces.forEach((piece, i) => {
      const fresh: NewItem = {
        id: uuidv7(),
        scopeId: item.scopeId,
        type: "stroke",
        order: keys[i]!,
        payload: { ...item.payload, ...strokePayload(piece, transform) },
      };
      mutations.push({ op: "create", item: fresh });
      created.push({ item: fresh, rev: 1 });
    });
  }
  return {
    mutations,
    entry: itemsEntry(
      cuts.map((c) => toNewItem(c.item)),
      created,
    ),
  };
}
