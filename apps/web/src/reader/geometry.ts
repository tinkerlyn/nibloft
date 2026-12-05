/**
 * Positions on a page, for the reader. What is stored is always in fractions (0..1) of the page box before rotation,
 * from its top-left corner (docs/READER.md); what is on screen is the page as shown, maybe rotated. Pure functions,
 * tested in test/reader.test.ts.
 */

/** [x, y, width, height] */
export type Rect = [number, number, number, number];
export type Point = [number, number];

/** A rotation of the page as shown, clockwise. */
export type Rotation = 0 | 90 | 180 | 270;

export const asRotation = (deg: number): Rotation => ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as Rotation;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
/** Short numbers, so that anchors stay small. */
export const round = (n: number, digits = 5) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

/** A point of the page as stored → where it is on the page as shown (fractions of the shown box). */
export function toShown([u, v]: Point, rotation: Rotation): Point {
  if (rotation === 90) return [1 - v, u];
  if (rotation === 180) return [1 - u, 1 - v];
  if (rotation === 270) return [v, 1 - u];
  return [u, v];
}

/** A point of the page as shown → as stored. */
export function toStored([x, y]: Point, rotation: Rotation): Point {
  if (rotation === 90) return [y, 1 - x];
  if (rotation === 180) return [1 - x, 1 - y];
  if (rotation === 270) return [1 - y, x];
  return [x, y];
}

function mapRect([x, y, w, h]: Rect, map: (p: Point) => Point): Rect {
  const [ax, ay] = map([x, y]);
  const [bx, by] = map([x + w, y + h]);
  return [Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)];
}

export const rectToShown = (r: Rect, rotation: Rotation) => mapRect(r, (p) => toShown(p, rotation));
export const rectToStored = (r: Rect, rotation: Rotation) => mapRect(r, (p) => toStored(p, rotation));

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

/**
 * The boxes of a selection, cleaned: the browser gives one per piece of text (often overlapping, sometimes empty);
 * those of one line become one box. Works on the page as shown (fractions), top to bottom.
 */
export function mergeLineRects(rects: Rect[]): Rect[] {
  const sorted = rects.filter((r) => r[2] > 0.0005 && r[3] > 0.0005).sort((a, b) => a[1] + a[3] / 2 - (b[1] + b[3] / 2) || a[0] - b[0]);
  const lines: Rect[] = [];
  for (const r of sorted) {
    const last = lines[lines.length - 1];
    if (last) {
      const lastMid = last[1] + last[3] / 2;
      const mid = r[1] + r[3] / 2;
      const sameLine = Math.abs(mid - lastMid) < Math.min(last[3], r[3]) * 0.6;
      // A small gap (a space between words) joins them; a column further right doesn't.
      const near = r[0] <= last[0] + last[2] + Math.max(last[3], r[3]) * 1.5;
      if (sameLine && near) {
        const x0 = Math.min(last[0], r[0]);
        const y0 = Math.min(last[1], r[1]);
        const x1 = Math.max(last[0] + last[2], r[0] + r[2]);
        const y1 = Math.max(last[1] + last[3], r[1] + r[3]);
        lines[lines.length - 1] = [x0, y0, x1 - x0, y1 - y0];
        continue;
      }
    }
    lines.push([...r]);
  }
  return lines;
}

export const roundRect = (r: Rect): Rect => [round(r[0]), round(r[1]), round(r[2]), round(r[3])];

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
