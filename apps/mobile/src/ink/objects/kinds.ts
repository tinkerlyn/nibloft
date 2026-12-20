import { PALETTE, type MergePatch } from "../../reuse/surface";
import type { LocalItem } from "../sync/surface";

/**
 * Sticky notes and shapes of a Whiteboard, as the browser makes, draws and changes them
 * (apps/web/src/surface/whiteboard: geometry.ts, style.ts, draw.ts; docs/SURFACE_SYNC.md "Sticky", "Shape"). Pure, and
 * tested against the browser's own functions in test/ink/board-objects.test.ts. Texts are in ./text.ts, which builds
 * the mutations of every kind's gestures on these rules.
 *
 * A sticky payload is `{ rect: [x, y, w, h], text, color, size? }`; a shape payload is `{ shape, from, to }` (line,
 * arrow, with `heads?`) or `{ shape, rect, fill? }` (rect, ellipse), with `stroke: { color, width }`. Fields this iPad
 * does not know are never sent and stay as they are (updates are merge patches).
 */

export type Point = [number, number];
export type Rect = [number, number, number, number];
export type Affine = [number, number, number, number, number, number];
export type ObjectKind = "text" | "sticky" | "shape";
export type ShapeKind = "rect" | "ellipse" | "line" | "arrow";

/** The browser's offers (style.ts). */
export const STICKY_COLORS = ["yellow", "#4ade8066", "#f472b666", "#60a5fa66", "#c084fc66", "#fb923c66"] as const;
export const STICKY_SIZES = [14, 20, 28, 40] as const;
export const STICKY_DEFAULT_SIZE = 20;
export const STICKY_DEFAULT_SIDE = 220;
/** A note made with a tap or a short drag is at least this large (WhiteboardSurface.tsx). */
export const STICKY_MIN_SIDE = 40;
export const STICKY_PADDING = 0.6;
export const SHAPE_KINDS: readonly ShapeKind[] = ["rect", "ellipse", "line", "arrow"];
export const SHAPE_COLORS = ["default", "blue", "red", "green", "#7c3aedff", "#c2410cff"] as const;
export const SHAPE_WIDTHS = [1.5, 3, 6, 10] as const;
/** Fills of closed shapes; null is no fill. */
export const FILL_COLORS = [null, "yellow", "#4ade8066", "#f472b666", "#60a5fa66", "#a1a1aa4d"] as const;
/** A shape made with a tap: this large (WhiteboardSurface.tsx `SHAPE_DEFAULT`). */
export const SHAPE_DEFAULT: Point = [160, 100];
/** The board's own background in each theme, under which a translucent note colour is laid (style.ts). */
export const BOARD_BACKGROUND = { light: "#ffffff", dark: "#18181b" } as const;

/** A note's shadow in each theme (draw.ts `drawSticky`: rgba(15,23,42,0.10) and rgba(0,0,0,0.45)). */
export const NOTE_SHADOW = { light: "#0f172a1a", dark: "#00000073" } as const;

export const DEFAULT_OBJECT_STYLES = {
  sticky: { color: "yellow", size: STICKY_DEFAULT_SIZE },
  shape: { kind: "rect" as ShapeKind, color: "default", width: 3, fill: null as string | null },
};

const isPoint = (p: unknown): p is Point => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "number" && Number.isFinite(v));
const isRect = (r: unknown): r is Rect => Array.isArray(r) && r.length === 4 && r.every((v) => typeof v === "number" && Number.isFinite(v));

/**
 * The kind this iPad draws and edits an item as: the browser's `isDrawable` for text, sticky and shape. Anything else
 * (a stroke, a type or shape kind a newer client adds, a payload without its geometry) is none: kept as it is, drawn
 * as a quiet placeholder where its payload gives a place, never edited.
 */
export function objectKind(item: Pick<LocalItem, "type" | "payload"> | undefined): ObjectKind | undefined {
  if (!item) return undefined;
  const p = item.payload;
  switch (item.type) {
    case "text":
      return typeof p.x === "number" && typeof p.y === "number" && typeof p.size === "number" && p.size > 0 ? "text" : undefined;
    case "sticky":
      return isRect(p.rect) ? "sticky" : undefined;
    case "shape":
      if (p.shape === "line" || p.shape === "arrow") return isPoint(p.from) && isPoint(p.to) ? "shape" : undefined;
      return (p.shape === "rect" || p.shape === "ellipse") && isRect(p.rect) ? "shape" : undefined;
    default:
      return undefined;
  }
}

export const rectBounds = (r: Rect): [number, number, number, number] => [
  Math.min(r[0], r[0] + r[2]),
  Math.min(r[1], r[1] + r[3]),
  Math.max(r[0], r[0] + r[2]),
  Math.max(r[1], r[1] + r[3]),
];

export const round = (value: number, places = 2) => {
  const k = 10 ** places;
  return Math.round(value * k) / k + 0;
};
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const applyPoint = (m: Affine, x: number, y: number): Point => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const shapeWidth = (p: Record<string, unknown>) => {
  const stroke = p.stroke as { width?: unknown } | undefined;
  return typeof stroke?.width === "number" && stroke.width > 0 ? stroke.width : 1;
};
export const stickySize = (p: Record<string, unknown>) => (typeof p.size === "number" && p.size > 0 ? p.size : STICKY_DEFAULT_SIZE);

const mapRect = (m: Affine, r: Rect, min: number): Rect => {
  const [x0, y0] = applyPoint(m, r[0], r[1]);
  const w = m[0] * r[2];
  const h = m[3] * r[3];
  return [Math.min(x0, x0 + w), Math.min(y0, y0 + h), Math.max(min, Math.abs(w)), Math.max(min, Math.abs(h))];
};

/**
 * The merge patch that moves or scales a note or a shape by `m` (scale and translation), exactly as the browser's
 * geometry.ts `transformPatch`: `scale` set also scales the content (a note's font size, a shape's stroke width);
 * unset, only the geometry changes (a note or rectangle made larger keeps its text size and stroke).
 */
export function transformObjectPatch(type: "sticky" | "shape", payload: Record<string, unknown>, m: Affine, scale?: number): MergePatch {
  if (type === "sticky") {
    const patch: MergePatch = { rect: mapRect(m, payload.rect as Rect, 1) };
    if (scale !== undefined) patch.size = round(clamp(stickySize(payload) * scale, 1, 1000));
    return patch;
  }
  const patch: MergePatch =
    payload.shape === "line" || payload.shape === "arrow"
      ? { from: applyPoint(m, ...(payload.from as Point)), to: applyPoint(m, ...(payload.to as Point)) }
      : { rect: mapRect(m, payload.rect as Rect, 0) };
  if (scale !== undefined) patch.stroke = { width: round(clamp(shapeWidth(payload) * scale, 0.1, 500)) };
  return patch;
}

/** A line or arrow end dragged to `point` (WhiteboardSurface.tsx, gesture `end`): rounded as `shapeFromDrag` rounds. */
export function endPatch(end: "from" | "to", point: Point): MergePatch {
  return { [end]: [round(point[0]), round(point[1])] };
}

const channels = (hex: string) => [1, 3, 5, 7].map((i) => parseInt(hex.slice(i, i + 2), 16));
const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/;

/** A palette token or colour as `#rrggbbaa` for a theme: the browser's style.ts `resolveSurfaceColor`. */
export function resolveSurfaceColor(color: unknown, dark: boolean): string {
  if (typeof color === "string") {
    if (HEX.test(color)) return color.length === 7 ? `${color}ff` : color;
    if (Object.hasOwn(PALETTE, color)) return PALETTE[color as keyof typeof PALETTE][dark ? 1 : 0];
  }
  return PALETTE.default[dark ? 1 : 0];
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");

/**
 * A note is opaque: a translucent colour is laid over the board's background (style.ts `noteFill`), as `#rrggbbff`
 * so that the iPad and the browser show the same colour.
 */
export function noteFill(color: unknown, dark: boolean): string {
  const [r, g, b, a] = channels(resolveSurfaceColor(color, dark));
  const [br, bg, bb] = channels(`${dark ? BOARD_BACKGROUND.dark : BOARD_BACKGROUND.light}ff`);
  const k = a! / 255;
  const mix = (c: number, base: number) => Math.round(c * k + base * (1 - k));
  return `#${hex2(mix(r!, br!))}${hex2(mix(g!, bg!))}${hex2(mix(b!, bb!))}ff`;
}

/**
 * Where an item this iPad cannot draw sits, from what its payload says (a rectangle, two ends, or a top-left corner):
 * where a quiet placeholder goes. None when the payload names no place: the item is kept and not shown.
 */
export function placeholderBox(payload: Record<string, unknown>): [number, number, number, number] | undefined {
  if (isRect(payload.rect)) return rectBounds(payload.rect);
  if (isPoint(payload.from) && isPoint(payload.to))
    return [Math.min(payload.from[0], payload.to[0]), Math.min(payload.from[1], payload.to[1]), Math.max(payload.from[0], payload.to[0]), Math.max(payload.from[1], payload.to[1])];
  if (typeof payload.x === "number" && typeof payload.y === "number" && Number.isFinite(payload.x) && Number.isFinite(payload.y)) {
    const size = typeof payload.size === "number" && payload.size > 0 ? payload.size : 24;
    return [payload.x, payload.y, payload.x + size * 4, payload.y + size * 1.2];
  }
  return undefined;
}

/** The kind of a refused or listed item as people name it. */
export const shapeOf = (payload: Record<string, unknown> | undefined): ShapeKind | undefined =>
  payload && SHAPE_KINDS.includes(payload.shape as ShapeKind) ? (payload.shape as ShapeKind) : undefined;

/**
 * The geometry a drag from `a` to `b` makes (geometry.ts `shapeFromDrag`, without the Shift constraint, which an iPad
 * without a keyboard does not offer): a line's or an arrow's two ends, or a box at least 1 × 1, rounded.
 */
export function shapeFromDrag(kind: ShapeKind, a: Point, b: Point): { rect: Rect } | { from: Point; to: Point } {
  if (kind === "line" || kind === "arrow") return { from: [round(a[0]), round(a[1])], to: [round(b[0]), round(b[1])] };
  const r = rectBounds([a[0], a[1], b[0] - a[0], b[1] - a[1]]);
  return { rect: [round(r[0]), round(r[1]), Math.max(1, round(r[2] - r[0])), Math.max(1, round(r[3] - r[1]))] };
}

export type StickyStyle = { color: string; size: number };
export type ShapeStyle = { kind: ShapeKind; color: string; width: number; fill: string | null };

/**
 * The payload of a note or a shape placed with a tap (`moved` false: the default size around the point, a line from
 * it) or a drag, in the tool's style: the browser's creation gesture (WhiteboardSurface.tsx, gesture `create`).
 */
export function placedPayload(kind: "sticky" | "shape", start: Point, end: Point, moved: boolean, style: StickyStyle | ShapeStyle): Record<string, unknown> {
  if (kind === "sticky") {
    const { color, size } = style as StickyStyle;
    const side = STICKY_DEFAULT_SIDE;
    const rect = moved ? (shapeFromDrag("rect", start, end) as { rect: Rect }).rect : [round(start[0] - side / 2), round(start[1] - side / 2), side, side];
    if (rect[2]! < STICKY_MIN_SIDE) rect[2] = STICKY_MIN_SIDE;
    if (rect[3]! < STICKY_MIN_SIDE) rect[3] = STICKY_MIN_SIDE;
    const payload: Record<string, unknown> = { rect, text: "", color };
    if (size !== STICKY_DEFAULT_SIZE) payload.size = size;
    return payload;
  }
  const { kind: shape, color, width, fill } = style as ShapeStyle;
  const [w, h] = SHAPE_DEFAULT;
  const line = shape === "line" || shape === "arrow";
  const to: Point = moved ? end : line ? [start[0] + w, start[1]] : [start[0] + w / 2, start[1] + h / 2];
  const from: Point = moved || line ? start : [start[0] - w / 2, start[1] - h / 2];
  return { shape, ...shapeFromDrag(shape, from, to), stroke: { color, width }, ...(fill && !line ? { fill } : {}) };
}

/** The inner box of a note, where its text goes (text.ts `stickyInner`). */
export function stickyInner(rect: Rect, size: number): Rect {
  const pad = size * STICKY_PADDING;
  return [rect[0] + pad, rect[1] + pad, Math.max(0, rect[2] - 2 * pad), Math.max(0, rect[3] - 2 * pad)];
}
