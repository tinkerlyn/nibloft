/**
 * Positions on a page, for the reader. What is stored is always in fractions (0..1) of the page box before rotation,
 * from its top-left corner (docs/READER.md); what is on screen is the page as shown, maybe rotated. Pure functions,
 * tested in test/reader.test.ts.
 */

// Shared with the iPad, so that an anchor made on either is found again by the other.
export {
  type PageRect as Rect,
  type PagePoint as Point,
  type PageRotation as Rotation,
  roundFraction as round,
  pointToShown as toShown,
  pointToStored as toStored,
  rectToShown,
  rectToStored,
  mergeLineRects,
  roundRect,
} from "@nibloft/shared";
import type { PagePoint as Point, PageRect as Rect, PageRotation as Rotation } from "@nibloft/shared";

export const asRotation = (deg: number): Rotation => ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as Rotation;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** A rectangle of the screen (CSS pixels) as fractions of a page's box on screen, clipped to the page. */
export function normalizeRect(
  r: { left: number; top: number; width: number; height: number },
  page: { left: number; top: number; width: number; height: number },
): Rect | null {
  const x0 = clamp01((r.left - page.left) / page.width);
  const y0 = clamp01((r.top - page.top) / page.height);
  const x1 = clamp01((r.left + r.width - page.left) / page.width);
  const y1 = clamp01((r.top + r.height - page.top) / page.height);
  if (x1 - x0 <= 0 || y1 - y0 <= 0) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

/** A rectangle drawn from one corner to the other, in any direction. */
export function rectFromCorners(a: Point, b: Point): Rect {
  const x0 = clamp01(Math.min(a[0], b[0]));
  const y0 = clamp01(Math.min(a[1], b[1]));
  const x1 = clamp01(Math.max(a[0], b[0]));
  const y1 = clamp01(Math.max(a[1], b[1]));
  return [x0, y0, x1 - x0, y1 - y0];
}

/** Whether a point is in a rectangle, give or take `slack` (fractions). */
export const inRect = ([x, y]: Point, [rx, ry, rw, rh]: Rect, slack = 0) => x >= rx - slack && x <= rx + rw + slack && y >= ry - slack && y <= ry + rh + slack;

/** Distance from a point to a segment, with the page's aspect (height / width) so that distances are even. */
export function distanceToSegment(p: Point, a: Point, b: Point, aspect = 1): number {
  const px = p[0];
  const py = p[1] * aspect;
  const ax = a[0];
  const ay = a[1] * aspect;
  const bx = b[0];
  const by = b[1] * aspect;
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  const k = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - (ax + k * dx), py - (ay + k * dy));
}
