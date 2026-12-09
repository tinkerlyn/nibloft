import { strokeIntersectsRect } from "@nibloft/surface";
import { inkCache } from "../ink/cache";
import { strokeTouched } from "../ink/erase";
import type { Affine, Bounds, MergePatch, Point, Rect, ShapePayload, StickyPayload, SurfaceItem, TextPayload } from "../types";
import { canvasMeasure, textBox, textPaintBox, type Measure } from "./text";

/**
 * The geometry of a board's items: the box each covers, what a point or a marquee hits, and what a move or a resize
 * does to each payload. Moving and resizing a stroke composes its `transform` and never touches its points
 * (docs/SURFACE_SYNC.md, "Items"). Pure apart from the shared stroke cache; tested in test/whiteboard.test.ts.
 */

export const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];

/** `m ∘ n`: the transform that applies `n`, then `m`. */
export function compose(m: Affine, n: Affine): Affine {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

export const applyPoint = (m: Affine, x: number, y: number): Point => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
export const translation = (dx: number, dy: number): Affine => [1, 0, 0, 1, dx, dy];
/** Scaling by (sx, sy) with the point (ax, ay) staying where it is. */
export const scaleAbout = (sx: number, sy: number, ax: number, ay: number): Affine => [sx, 0, 0, sy, ax - sx * ax, ay - sy * ay];

/** The scale and translation mapping one box onto another. */
export function boxToBox(from: Bounds, to: Bounds): Affine {
  const sx = from[2] === from[0] ? 1 : (to[2] - to[0]) / (from[2] - from[0]);
  const sy = from[3] === from[1] ? 1 : (to[3] - to[1]) / (from[3] - from[1]);
  return [sx, 0, 0, sy, to[0] - sx * from[0], to[1] - sy * from[1]];
}

export const round = (v: number, places = 2) => {
  const k = 10 ** places;
  return Math.round(v * k) / k + 0;
};
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export const rectBounds = (r: Rect): Bounds => [
  Math.min(r[0], r[0] + r[2]),
  Math.min(r[1], r[1] + r[3]),
  Math.max(r[0], r[0] + r[2]),
  Math.max(r[1], r[1] + r[3]),
];

export const boundsRect = (b: Bounds): Rect => [b[0], b[1], b[2] - b[0], b[3] - b[1]];

export function unionAll(boxes: Iterable<Bounds>): Bounds | null {
  let out: Bounds | null = null;
  for (const b of boxes)
    out = out ? [Math.min(out[0], b[0]), Math.min(out[1], b[1]), Math.max(out[2], b[2]), Math.max(out[3], b[3])] : [b[0], b[1], b[2], b[3]];
  return out;
}

export const intersects = (a: Bounds, b: Bounds) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
export const containsPoint = (b: Bounds, x: number, y: number, pad = 0) => x >= b[0] - pad && x <= b[2] + pad && y >= b[1] - pad && y <= b[3] + pad;
export const inflate = (b: Bounds, d: number): Bounds => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
export const STICKY_SHADOW = 3;

const isPoint = (p: unknown): p is Point => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "number" && Number.isFinite(v));
const isRect = (r: unknown): r is Rect => Array.isArray(r) && r.length === 4 && r.every((v) => typeof v === "number" && Number.isFinite(v));
const shapeWidth = (p: ShapePayload) => (typeof p.stroke?.width === "number" && p.stroke.width > 0 ? p.stroke.width : 1);

/** Whether an item's payload has the fields this client draws it from (anything else is a neutral placeholder). */
export function isDrawable(item: SurfaceItem): boolean {
  const p = item.payload as Record<string, unknown>;
  switch (item.type) {
    case "stroke":
      return true;
    case "text":
      return typeof p.x === "number" && typeof p.y === "number" && typeof p.size === "number" && p.size > 0;
    case "sticky":
      return isRect(p.rect);
    case "shape":
      return p.shape === "line" || p.shape === "arrow" ? isPoint(p.from) && isPoint(p.to) : (p.shape === "rect" || p.shape === "ellipse") && isRect(p.rect);
    default:
      return false;
  }
}

/** A shape's box as the contract computes its bounds: the geometry, out by half the stroke width (four for arrows). */
export function shapeBounds(p: ShapePayload): Bounds {
  const pad = shapeWidth(p) * (p.shape === "arrow" ? 4 : 0.5);
  if (p.shape === "line" || p.shape === "arrow")
    return [Math.min(p.from[0], p.to[0]) - pad, Math.min(p.from[1], p.to[1]) - pad, Math.max(p.from[0], p.to[0]) + pad, Math.max(p.from[1], p.to[1]) + pad];
  return inflate(rectBounds(p.rect), pad);
}

/** The box an item covers when drawn: what the board culls, indexes and hit-tests by. */
export function itemBox(item: SurfaceItem, measure: Measure): Bounds {
  if (!isDrawable(item) || item.type === "stroke") return item.bounds;
  if (item.type === "text") return textBox(item.payload as TextPayload, measure);
  if (item.type === "sticky") return rectBounds((item.payload as StickyPayload).rect);
  return shapeBounds(item.payload as ShapePayload);
}

/** Bounds used for tile queries and invalidation, including decoration outside the geometry. */
export function paintBox(item: SurfaceItem, measure: Measure): Bounds {
  if (item.type === "text" && measure === canvasMeasure && isDrawable(item)) return textPaintBox(item.payload as TextPayload);
  const box = itemBox(item, measure);
  if (item.type === "sticky" && isDrawable(item)) return [box[0], box[1], box[2] + STICKY_SHADOW * 0.3, box[3] + STICKY_SHADOW];
  return box;
}

/** The box a selection outline goes around: an item's geometry (a shape's without its stroke width). */
export function frameBox(item: SurfaceItem, measure: Measure): Bounds {
  if (item.type === "shape" && isDrawable(item)) {
    const p = item.payload as ShapePayload;
    if (p.shape === "line" || p.shape === "arrow")
      return [Math.min(p.from[0], p.to[0]), Math.min(p.from[1], p.to[1]), Math.max(p.from[0], p.to[0]), Math.max(p.from[1], p.to[1])];
    return rectBounds(p.rect);
  }
  return itemBox(item, measure);
}

// ---- Hit-testing ----

export function segmentDistance(px: number, py: number, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length2 = dx * dx + dy * dy;
  const t = length2 ? clamp(((px - a[0]) * dx + (py - a[1]) * dy) / length2, 0, 1) : 0;
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

/** Whether a point (ink units) touches an item, within `tolerance` ink units. */
export function hitItem(item: SurfaceItem, x: number, y: number, tolerance: number, measure: Measure): boolean {
  if (!isDrawable(item)) return containsPoint(item.bounds, x, y, tolerance);
  switch (item.type) {
    case "stroke": {
      if (!containsPoint(item.bounds, x, y, tolerance)) return false;
      const entry = inkCache.get(item);
      return !!entry.stroke && strokeTouched(entry.stroke, entry.transform, { x, y }, Math.max(0.01, tolerance));
    }
    case "text":
      return containsPoint(itemBox(item, measure), x, y, tolerance);
    case "sticky":
      return containsPoint(rectBounds((item.payload as StickyPayload).rect), x, y, tolerance);
    default: {
      const p = item.payload as ShapePayload;
      const reach = shapeWidth(p) / 2 + tolerance;
      if (p.shape === "line" || p.shape === "arrow") return segmentDistance(x, y, p.from, p.to) <= (p.shape === "arrow" ? Math.max(reach, tolerance) : reach);
      const r = rectBounds(p.rect);
      const filled = typeof p.fill === "string";
      if (p.shape === "rect") {
        if (!containsPoint(r, x, y, reach)) return false;
        if (filled) return true;
        const inside = x > r[0] + reach && x < r[2] - reach && y > r[1] + reach && y < r[3] - reach;
        return !inside;
      }
      const cx = (r[0] + r[2]) / 2;
      const cy = (r[1] + r[3]) / 2;
      const rx = Math.max(1e-6, (r[2] - r[0]) / 2);
      const ry = Math.max(1e-6, (r[3] - r[1]) / 2);
      const k = Math.hypot((x - cx) / rx, (y - cy) / ry);
      if (filled && k <= 1) return true;
      // The centre itself: as far from the outline as the shorter radius.
      if (k < 1e-9) return Math.min(rx, ry) <= reach;
      // Distance to the outline, close enough for picking: the radial gap scaled back to ink units.
      const distance = (Math.abs(k - 1) * Math.hypot(x - cx, y - cy)) / Math.max(k, 1e-6);
      return distance <= reach;
    }
  }
}

function segmentHitsRect(a: Point, b: Point, r: Bounds): boolean {
  if (containsPoint(r, a[0], a[1]) || containsPoint(r, b[0], b[1])) return true;
  // Liang–Barsky clipping: the segment crosses the rectangle if some part of it survives.
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const edges: [number, number][] = [
    [-dx, a[0] - r[0]],
    [dx, r[2] - a[0]],
    [-dy, a[1] - r[1]],
    [dy, r[3] - a[1]],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

/** Whether a marquee (ink units) takes an item: it touches the item's ink or outline, not only its box. */
export function marqueeHits(item: SurfaceItem, rect: Bounds, measure: Measure): boolean {
  if (!isDrawable(item)) return intersects(item.bounds, rect);
  if (item.type === "stroke") {
    if (!intersects(item.bounds, rect)) return false;
    const entry = inkCache.get(item);
    if (!entry.stroke) return false;
    const t = entry.transform;
    if (!t) return strokeIntersectsRect(entry.stroke, { minX: rect[0], minY: rect[1], maxX: rect[2], maxY: rect[3] });
    if (t[1] !== 0 || t[2] !== 0) return true;
    // Scale and translation only: the marquee in the stroke's own coordinates is still a rectangle.
    const [x0, y0] = [(rect[0] - t[4]) / t[0], (rect[1] - t[5]) / t[3]];
    const [x1, y1] = [(rect[2] - t[4]) / t[0], (rect[3] - t[5]) / t[3]];
    return strokeIntersectsRect(entry.stroke, { minX: Math.min(x0, x1), minY: Math.min(y0, y1), maxX: Math.max(x0, x1), maxY: Math.max(y0, y1) });
  }
  if (item.type === "shape") {
    const p = item.payload as ShapePayload;
    if (p.shape === "line" || p.shape === "arrow") return segmentHitsRect(p.from, p.to, rect);
  }
  return intersects(itemBox(item, measure), rect);
}

// ---- Moving and resizing ----

/** Whether this client may change an item's payload: only types it knows (docs/SURFACE_SYNC.md, "Extensibility"). */
export const canTransform = (item: SurfaceItem) => isDrawable(item);

const AFFINE_LIMIT = 100;
const MIN_DETERMINANT = 0.0001;
const TRANSLATE_LIMIT = 1_000_000;

/** A stroke transform as stored, preserving the precision of the original affine. */
export function validTransform(t: Affine): Affine | null {
  if (!t.every(Number.isFinite)) return null;
  if (t.slice(0, 4).some((v) => Math.abs(v) > AFFINE_LIMIT)) return null;
  if (Math.abs(t[0] * t[3] - t[1] * t[2]) < MIN_DETERMINANT) return null;
  if (Math.abs(t[4]) > TRANSLATE_LIMIT || Math.abs(t[5]) > TRANSLATE_LIMIT) return null;
  return t;
}

const mapRect = (m: Affine, r: Rect, min: number): Rect => {
  const [x0, y0] = applyPoint(m, r[0], r[1]);
  const w = m[0] * r[2];
  const h = m[3] * r[3];
  return [Math.min(x0, x0 + w), Math.min(y0, y0 + h), Math.max(min, Math.abs(w)), Math.max(min, Math.abs(h))];
};

/**
 * The merge patch that moves or scales an item by `m` (scale and translation). `scale` set: the item's content scales
 * too (font sizes, a shape's stroke width), as when a whole selection is resized; unset, only its geometry changes
 * (a single note or rectangle made larger keeps its text size). Null when the item can't take it.
 */
export function transformPatch(item: SurfaceItem, m: Affine, scale?: number): MergePatch | null {
  if (!canTransform(item)) return null;
  const p = item.payload as Record<string, unknown>;
  switch (item.type) {
    case "stroke": {
      const t = validTransform(compose(m, (p.transform as Affine | undefined) ?? IDENTITY));
      return t ? { transform: t } : null;
    }
    case "text": {
      const q = p as unknown as TextPayload;
      const [x, y] = applyPoint(m, q.x, q.y);
      const patch: MergePatch = { x, y };
      if (scale !== undefined) {
        patch.size = round(clamp(q.size * scale, 1, 1000));
        if (typeof q.width === "number") patch.width = round(clamp(q.width * scale, 1, 100_000));
      }
      return patch;
    }
    case "sticky": {
      const q = p as unknown as StickyPayload;
      const patch: MergePatch = { rect: mapRect(m, q.rect, 1) };
      if (scale !== undefined) patch.size = round(clamp((typeof q.size === "number" ? q.size : 20) * scale, 1, 1000));
      return patch;
    }
    default: {
      const q = p as unknown as ShapePayload;
      const patch: MergePatch =
        q.shape === "line" || q.shape === "arrow" ? { from: applyPoint(m, ...q.from), to: applyPoint(m, ...q.to) } : { rect: mapRect(m, q.rect, 0) };
      if (scale !== undefined) patch.stroke = { width: round(clamp(shapeWidth(q) * scale, 0.1, 500)) };
      return patch;
    }
  }
}

/** The payload an item would have with a patch, for drawing a preview (the store does the same on commit). */
export function patched(item: SurfaceItem, patch: MergePatch): SurfaceItem {
  const payload: Record<string, unknown> = { ...(item.payload as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete payload[key];
    else if (value && typeof value === "object" && !Array.isArray(value)) payload[key] = { ...(payload[key] as object), ...(value as object) };
    else payload[key] = value;
  }
  return { ...item, payload };
}

export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
export const CORNERS: readonly Handle[] = ["nw", "ne", "se", "sw"];
export const ALL_HANDLES: readonly Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

export function handlePoint(box: Bounds, h: Handle): Point {
  const x = h.includes("w") ? box[0] : h.includes("e") ? box[2] : (box[0] + box[2]) / 2;
  const y = h.includes("n") ? box[1] : h.includes("s") ? box[3] : (box[1] + box[3]) / 2;
  return [x, y];
}

/**
 * The box after dragging a handle to (px, py): the opposite side or corner stays; the box never turns inside out and
 * keeps at least `min` units; `keepAspect` keeps its proportions (from a corner).
 */
export function resizeBox(box: Bounds, h: Handle, px: number, py: number, options: { keepAspect: boolean; min: number }): Bounds {
  let [x0, y0, x1, y1] = box;
  const { min } = options;
  if (h.includes("w")) x0 = Math.min(px, x1 - min);
  if (h.includes("e")) x1 = Math.max(px, x0 + min);
  if (h.includes("n")) y0 = Math.min(py, y1 - min);
  if (h.includes("s")) y1 = Math.max(py, y0 + min);
  if (options.keepAspect && h.length === 2) {
    const w0 = box[2] - box[0];
    const h0 = box[3] - box[1];
    const k = Math.max((x1 - x0) / Math.max(1e-9, w0), (y1 - y0) / Math.max(1e-9, h0), min / Math.max(1e-9, Math.min(w0, h0)));
    const w = w0 * k;
    const hh = h0 * k;
    if (h.includes("w")) x0 = x1 - w;
    else x1 = x0 + w;
    if (h.includes("n")) y0 = y1 - hh;
    else y1 = y0 + hh;
  }
  return [x0, y0, x1, y1];
}

/** A shape drawn by dragging from a to b; `constrain` (Shift) makes it square, round, or a multiple of 45°. */
export function shapeFromDrag(kind: ShapePayload["shape"], a: Point, b: Point, constrain: boolean): { rect: Rect } | { from: Point; to: Point } {
  if (kind === "line" || kind === "arrow") {
    let to = b;
    if (constrain) {
      const angle = Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) / (Math.PI / 4)) * (Math.PI / 4);
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      to = [a[0] + Math.cos(angle) * length, a[1] + Math.sin(angle) * length];
    }
    return { from: [round(a[0]), round(a[1])], to: [round(to[0]), round(to[1])] };
  }
  let w = b[0] - a[0];
  let h = b[1] - a[1];
  if (constrain) {
    const side = Math.max(Math.abs(w), Math.abs(h));
    w = Math.sign(w || 1) * side;
    h = Math.sign(h || 1) * side;
  }
  const r = rectBounds([a[0], a[1], w, h]);
  return { rect: [round(r[0]), round(r[1]), Math.max(1, round(r[2] - r[0])), Math.max(1, round(r[3] - r[1]))] };
}
