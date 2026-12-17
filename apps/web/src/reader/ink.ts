import type { InkAnchor, InkTool } from "@nibloft/shared";
import { outlineToSvgPath, strokeToOutline, type InkPoint } from "@nibloft/surface";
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

/**
 * A pen sample's pressure: the pointer's, or the sample before's where it reports none. A pen's pointerup reports 0
 * (its button is up), which taken as is pinched the stroke's end to nothing; PencilKit's last sample keeps the force
 * the Pencil had, and so does this. A first sample with none is a middling 0.5.
 */
export function penPressure(pressure: number, previous: number | undefined): number {
  return pressure > 0 ? pressure : (previous ?? 0.5);
}

/** Adds where a pointer lifted as a stroke's last sample (a flick ends where it lifted), unless it is the last one's place. */
export function addRelease(points: DrawnPoint[], release: DrawnPoint) {
  const last = points[points.length - 1];
  if (last && last.x === release.x && last.y === release.y) return;
  points.push(release);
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
 * The line `centerPath` draws, as points: its curves through the middles of the segments, cut into pieces short enough
 * that straight lines between the samples stay within `tolerance` (px) of the curves. The pressure follows the same
 * curves.
 */
export function centerSamples(points: DrawnPoint[], tolerance = 0.05): DrawnPoint[] {
  if (points.length < 3) return points.slice();
  return [...centerSamplesBetween(points, 1, points.length - 1, tolerance), points[points.length - 1]!];
}

const pressureAt = (p: DrawnPoint) => p.pressure ?? 0.5;

/** Where `centerPath`'s curve `index` (the one bent towards point `index`) starts: the first point, or a middle. */
function curveStart(points: DrawnPoint[], index: number): DrawnPoint {
  if (index <= 1) return points[0]!;
  const control = points[index - 1]!;
  const next = points[index]!;
  return { x: (control.x + next.x) / 2, y: (control.y + next.y) / 2, pressure: (pressureAt(control) + pressureAt(next)) / 2 };
}

/**
 * `centerSamples` of curves `from` to `to` − 1 only (curve i bends towards point i, 1 ≤ i ≤ n − 2 of n points), from
 * where curve `from` starts to where curve `to` − 1 ends. Runs of curves joined end to end, and the last point, are
 * `centerSamples`; a curve is final once the point after the one it bends towards is known, so a live stroke can draw
 * finished curves once and only redraw the rest.
 */
export function centerSamplesBetween(points: DrawnPoint[], from: number, to: number, tolerance = 0.05): DrawnPoint[] {
  let start = curveStart(points, from);
  const samples: DrawnPoint[] = [start];
  for (let i = from; i < to; i++) {
    const control = points[i]!;
    const next = points[i + 1]!;
    const end = { x: (control.x + next.x) / 2, y: (control.y + next.y) / 2, pressure: (pressureAt(control) + pressureAt(next)) / 2 };
    // A quadratic curve strays at most a quarter of |start − 2·control + end| from its chord; n pieces divide that by n².
    const bend = Math.hypot(start.x - 2 * control.x + end.x, start.y - 2 * control.y + end.y) / 4;
    const pieces = Math.min(32, Math.max(1, Math.ceil(Math.sqrt(bend / tolerance))));
    for (let k = 1; k <= pieces; k++) {
      const t = k / pieces;
      const a = (1 - t) * (1 - t);
      const b = 2 * t * (1 - t);
      const c = t * t;
      samples.push({
        x: a * start.x + b * control.x + c * end.x,
        y: a * start.y + b * control.y + c * end.y,
        pressure: a * pressureAt(start) + b * pressureAt(control) + c * end.pressure,
      });
    }
    start = end;
  }
  return samples;
}

/**
 * The outline of a stroke whose width follows the pressure, as one filled shape (SVG path, nonzero): a round nib swept
 * along `centerPath`'s curves, its width following the pressure between the samples, as the canonical surface outline
 * (`strokeToOutline` of @nibloft/surface) and the iPad draw it. Both ends are round and bulge outwards.
 */
export function outlinePath(points: DrawnPoint[], width: number): string {
  if (!points.length) return "";
  return sampledOutline(centerSamples(points), width);
}

/** The round nib swept along samples of `centerPath`'s line (`outlinePath` of a part of a stroke). */
export function sampledOutline(samples: DrawnPoint[], width: number): string {
  if (!samples.length) return "";
  const nib: InkPoint[] = samples.map((p) => ({ x: p.x, y: p.y, w: pressureWidth(width, p.pressure), dt: 0 }));
  return outlineToSvgPath(strokeToOutline({ ink: "pen", color: "default", width, blend: "normal", t0: 0, points: nib }, { tolerance: 0.02 }));
}

/** Curves a live pen stroke draws as one finished piece (`LiveOutline`). */
export const LIVE_PIECE_CURVES = 64;

/**
 * A pen stroke's outline while it is drawn, in pieces that each sweep the round nib along a run of finished curves,
 * and the rest. The pieces share their end samples, and a round nib swept along a line is the union of its sweeps
 * along the line's parts, so together they cover what `outlinePath` draws for all the points; each frame outlines
 * only the unfinished rest, never the whole stroke again.
 */
export class LiveOutline {
  /** The first curve not yet in a piece. */
  private next = 1;

  constructor(private readonly width: number) {}

  /** The outlines of the pieces finished since the last call, in order. */
  finished(points: DrawnPoint[]): string[] {
    const pieces: string[] = [];
    // Curve i is final once point i + 1 is known.
    while (points.length >= this.next + LIVE_PIECE_CURVES + 1) {
      pieces.push(sampledOutline(centerSamplesBetween(points, this.next, this.next + LIVE_PIECE_CURVES), this.width));
      this.next += LIVE_PIECE_CURVES;
    }
    return pieces;
  }

  /** The outline of what is not in a piece yet, to the last point. */
  rest(points: DrawnPoint[]): string {
    if (points.length < 3) return sampledOutline(points, this.width);
    return sampledOutline([...centerSamplesBetween(points, this.next, points.length - 1), points[points.length - 1]!], this.width);
  }
}

/**
 * The SVG path of a stored stroke as shown (`outlinePath` for a pen with pressure, else `centerPath`), kept per stroke
 * and page size: a page's committed strokes are outlined once, not again whenever one of them is added or the page
 * draws again.
 */
const shownPaths = new WeakMap<InkStroke, { width: number; height: number; rotation: Rotation; d: string; filled: boolean; strokeWidth: number }>();

export function shownStrokePath(stroke: InkStroke, page: { width: number; height: number }, rotation: Rotation) {
  const cached = shownPaths.get(stroke);
  if (cached && cached.width === page.width && cached.height === page.height && cached.rotation === rotation) return cached;
  const { points, width } = strokeOnScreen(stroke, page, rotation);
  const filled = stroke.tool !== "highlighter" && hasPressure(points);
  const entry = { width: page.width, height: page.height, rotation, d: filled ? outlinePath(points, width) : centerPath(points), filled, strokeWidth: width };
  shownPaths.set(stroke, entry);
  return entry;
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
