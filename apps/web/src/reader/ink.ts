import type { InkAnchor, InkTool } from "@nibloft/shared";
import { distanceToSegment, round, toShown, toStored, type Point, type Rotation } from "./geometry";

/**
 * Handwriting in the reader: strokes drawn with a pen, a finger or a mouse, smoothed, and kept in the format every
 * client draws (docs/READER.md: points as fractions of the unrotated page, width as a fraction of its width). Pure
 * functions, tested in test/reader.test.ts.
 */

export type InkStroke = InkAnchor["strokes"][number];

/** A point as drawn, in CSS pixels of the page as shown; pressure 0..1 when the device gives one, time in ms. */
export interface DrawnPoint {
  x: number;
  y: number;
  pressure?: number;
  t?: number;
}

/** The tools of the pen menu (the eraser removes whole strokes). */
export type PenTool = "pen" | "highlighter" | "eraser";

/** Pen colors offered (a palette color name is kept as it is). */
export const INK_COLORS = ["#1f2937", "#2563eb", "#dc2626", "#16a34a", "#ca8a04"] as const;
/** Widths offered, in CSS pixels of a page at 100%, for the pen and the highlighter. */
export const INK_WIDTHS: Record<"pen" | "highlighter", [number, number, number]> = { pen: [1.5, 2.5, 4.5], highlighter: [10, 16, 24] };

/** Points closer than this (px) to the line through their neighbours are dropped (Ramer–Douglas–Peucker). */
export function simplify(points: DrawnPoint[], tolerance = 0.6): DrawnPoint[] {
  if (points.length < 3) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let worst = -1;
    let index = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distanceToSegment([points[i]!.x, points[i]!.y], [points[a]!.x, points[a]!.y], [points[b]!.x, points[b]!.y]);
      // Pressure changes are kept too, so that a stroke keeps its shape of width.
      const pressureJump = Math.abs((points[i]!.pressure ?? 0) - (points[a]!.pressure ?? 0)) > 0.15 ? tolerance : 0;
      if (d + pressureJump > worst) {
        worst = d + pressureJump;
        index = i;
      }
    }
    if (worst > tolerance && index > 0) {
      keep[index] = 1;
      stack.push([a, index], [index, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/** Evens out the jitter of a hand: each point moves a little towards its neighbours (the ends stay). */
export function smooth(points: DrawnPoint[], passes = 2): DrawnPoint[] {
  let pts = points.slice();
  for (let n = 0; n < passes && pts.length > 2; n++) {
    pts = pts.map((p, i) => {
      if (i === 0 || i === pts.length - 1) return p;
      const a = pts[i - 1]!;
      const b = pts[i + 1]!;
      return { ...p, x: (a.x + 2 * p.x + b.x) / 4, y: (a.y + 2 * p.y + b.y) / 4 };
    });
  }
  return pts;
}

/** The size of the page before rotation, from its size on screen. */
const storedSize = (shown: { width: number; height: number }, rotation: Rotation) =>
  rotation % 180 ? { width: shown.height, height: shown.width } : { width: shown.width, height: shown.height };

/**
 * A finished stroke, as stored: smoothed, simplified, in fractions of the page. `width` is in CSS pixels on screen
 * (the page as large as it is shown), `page` the page's size on screen.
 */
export function toStroke(
  drawn: DrawnPoint[],
  page: { width: number; height: number },
  rotation: Rotation,
  opts: { tool: InkTool; color: string; width: number },
): InkStroke | null {
  if (!drawn.length) return null;
  const pts = simplify(smooth(drawn), 0.5);
  const stored = storedSize(page, rotation);
  const points = pts.map((p) => {
    const [u, v] = toStored([clamp01(p.x / page.width), clamp01(p.y / page.height)], rotation);
    const xy: [number, number] = [round(u), round(v)];
    if (p.pressure === undefined) return xy;
    const pressure = round(clamp01(p.pressure), 2);
    return p.t === undefined
      ? ([...xy, pressure] as [number, number, number])
      : ([...xy, pressure, Math.max(0, Math.round(p.t))] as [number, number, number, number]);
  });
  return { tool: opts.tool, color: opts.color, width: round(Math.min(0.2, Math.max(0.0001, opts.width / stored.width)), 5), points };
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** A stored stroke's points on screen (CSS pixels of the page as shown), and its width there. */
export function strokeOnScreen(stroke: InkStroke, page: { width: number; height: number }, rotation: Rotation): { points: DrawnPoint[]; width: number } {
  const stored = storedSize(page, rotation);
  const points = stroke.points.map((p) => {
    const [x, y] = toShown([p[0], p[1]], rotation);
    return { x: x * page.width, y: y * page.height, pressure: p[2] };
  });
  return { points, width: stroke.width * stored.width };
}

const f = (n: number) => Math.round(n * 100) / 100;

/** A line through points, smoothed with curves through the middles of its segments (SVG path). */
export function centerPath(points: DrawnPoint[]): string {
  if (!points.length) return "";
  const [first] = points;
  if (points.length === 1) return `M${f(first!.x)} ${f(first!.y)}l0.01 0`;
  let d = `M${f(first!.x)} ${f(first!.y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i]!;
    const q = points[i + 1]!;
    d += `Q${f(p.x)} ${f(p.y)} ${f((p.x + q.x) / 2)} ${f((p.y + q.y) / 2)}`;
  }
  const last = points[points.length - 1]!;
  return `${d}L${f(last.x)} ${f(last.y)}`;
}

/** Whether a stroke's width follows the pressure (a pen); otherwise it is drawn as an even line. */
export const hasPressure = (points: DrawnPoint[]) => {
  const ps = points.map((p) => p.pressure).filter((p): p is number => p !== undefined);
  return ps.length > 1 && Math.max(...ps) - Math.min(...ps) > 0.05;
};

/** The width at a pressure: half as wide when touching lightly, half again when pressing hard. */
export const pressureWidth = (width: number, pressure = 0.5) => width * (0.5 + pressure);

/**
 * The outline of a stroke whose width follows the pressure, as one filled shape (SVG path): one side, a round end, the
 * other side back, a round start.
 */
export function outlinePath(points: DrawnPoint[], width: number): string {
  if (points.length < 2) {
    const p = points[0];
    if (!p) return "";
    const r = f(pressureWidth(width, p.pressure) / 2);
    return `M${f(p.x - r)} ${f(p.y)}a${r} ${r} 0 1 0 ${f(2 * r)} 0a${r} ${r} 0 1 0 ${f(-2 * r)} 0Z`;
  }
  const left: Point[] = [];
  const right: Point[] = [];
  for (let i = 0; i < points.length; i++) {
    const a = points[Math.max(0, i - 1)]!;
    const b = points[Math.min(points.length - 1, i + 1)]!;
    let nx = -(b.y - a.y);
    let ny = b.x - a.x;
    const len = Math.hypot(nx, ny) || 1;
    nx /= len;
    ny /= len;
    const r = pressureWidth(width, points[i]!.pressure) / 2;
    left.push([points[i]!.x + nx * r, points[i]!.y + ny * r]);
    right.push([points[i]!.x - nx * r, points[i]!.y - ny * r]);
  }
  const side = (pts: Point[], start: boolean) => {
    let d = start ? `M${f(pts[0]![0])} ${f(pts[0]![1])}` : `L${f(pts[0]![0])} ${f(pts[0]![1])}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i]!;
      const q = pts[i + 1]!;
      d += `Q${f(p[0])} ${f(p[1])} ${f((p[0] + q[0]) / 2)} ${f((p[1] + q[1]) / 2)}`;
    }
    const last = pts[pts.length - 1]!;
    return `${d}L${f(last[0])} ${f(last[1])}`;
  };
  const endR = f(pressureWidth(width, points[points.length - 1]!.pressure) / 2);
  const startR = f(pressureWidth(width, points[0]!.pressure) / 2);
  const back = right.slice().reverse();
  return `${side(left, true)}A${endR} ${endR} 0 0 1 ${f(back[0]![0])} ${f(back[0]![1])}${side(back, false).replace(/^L[^QLA]*/, "")}A${startR} ${startR} 0 0 1 ${f(left[0]![0])} ${f(left[0]![1])}Z`;
}

/** Whether a stroke passes within `tolerance` (fraction of the page's width) of a point (fractions, as stored). */
export function strokeNear(stroke: InkStroke, point: Point, tolerance: number, aspect: number): boolean {
  const reach = tolerance + stroke.width / 2;
  const pts = stroke.points;
  if (pts.length === 1) return distanceToSegment(point, [pts[0]![0], pts[0]![1]], [pts[0]![0], pts[0]![1]], aspect) <= reach;
  for (let i = 1; i < pts.length; i++) {
    if (distanceToSegment(point, [pts[i - 1]![0], pts[i - 1]![1]], [pts[i]![0], pts[i]![1]], aspect) <= reach) return true;
  }
  return false;
}

/** How an ink color is drawn: a palette name becomes its color. */
export function inkColor(color: string, palette: Record<string, string>): string {
  return color.startsWith("#") ? color : (palette[color] ?? "#1f2937");
}
