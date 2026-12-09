import { resolveStrokeColor, type Stroke } from "@nibloft/surface";
import { boundsIntersect } from "../bounds";
import type { Affine, Bounds, SurfaceItem } from "../types";
import { inkCache, toleranceFor, type StrokeCache } from "./cache";

/**
 * Drawing a set of items, in ink units, under a camera, into a canvas. Nothing here knows about sheets: a Notebook
 * gives one camera per sheet, a Whiteboard one for its board.
 */

/** Where ink units land on a canvas: canvas pixel = (ink − origin) × scale. */
export interface InkCamera {
  /** Canvas (device) pixels per ink unit. */
  scale: number;
  /** The ink coordinates of the canvas's top-left corner. */
  originX: number;
  originY: number;
}

export interface RenderOptions {
  camera: InkCamera;
  /** The part to draw, in ink units (items outside are skipped by their bounds). */
  region: Bounds;
  /** Whether palette colours take their dark-mode value (the paper or board under them is dark). */
  dark: boolean;
  /** "draft": centre lines at their mean width, for thumbnails and the first frame of a dense sheet. */
  quality?: "full" | "draft";
  /** Items not drawn (being erased). */
  hidden?: ReadonlySet<string>;
  /** Items drawn as other strokes in their place (the pieces left by the eraser, before it commits). */
  replaced?: ReadonlyMap<string, readonly Stroke[]>;
  /** Stop making outlines after this many milliseconds; the rest is drawn as draft, and `complete` is false. */
  budgetMs?: number;
  cache?: StrokeCache;
}

export interface RenderResult {
  drawn: number;
  /** False when some strokes were drawn as draft for lack of time: draw again for the full quality. */
  complete: boolean;
}

const colorCache = new Map<string, { rgb: string; alpha: number }>();

/** A stroke colour as a CSS colour without alpha, and its alpha (0..1), for a theme. */
export function strokeFill(color: Stroke["color"], dark: boolean): { rgb: string; alpha: number } {
  const key = `${color}|${dark ? 1 : 0}`;
  let found = colorCache.get(key);
  if (!found) {
    const hex = resolveStrokeColor(color, dark);
    const n = (i: number) => parseInt(hex.slice(i, i + 2), 16);
    found = { rgb: `rgb(${n(1)},${n(3)},${n(5)})`, alpha: hex.length >= 9 ? n(7) / 255 : 1 };
    colorCache.set(key, found);
  }
  return found;
}

function setCamera(ctx: CanvasRenderingContext2D, camera: InkCamera, transform: Affine | undefined) {
  const { scale, originX, originY } = camera;
  ctx.setTransform(scale, 0, 0, scale, -originX * scale, -originY * scale);
  if (transform) ctx.transform(transform[0], transform[1], transform[2], transform[3], transform[4], transform[5]);
}

/** A stroke as its centre line at its mean width: cheap, and indistinguishable at thumbnail size. */
function drawDraft(ctx: CanvasRenderingContext2D, stroke: Stroke) {
  const { points } = stroke;
  if (!points.length) return;
  let w = 0;
  for (const p of points) w += p.w;
  w /= points.length;
  ctx.beginPath();
  if (points.length === 1) {
    ctx.arc(points[0]!.x, points[0]!.y, w / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.lineWidth = w;
  ctx.moveTo(points[0]!.x, points[0]!.y);
  for (let i = 1; i < points.length; i++) ctx.lineTo(points[i]!.x, points[i]!.y);
  ctx.stroke();
}

/**
 * The composite a stroke uses. Multiply over dark paper turns any highlighter colour nearly black, so on dark paper
 * (where the palette is inverted anyway) a multiply stroke uses screen, its counterpart for a dark backdrop: it
 * still tints what is under it without hiding writing, and a stroke still never darkens or lightens itself.
 */
export function strokeBlend(stroke: Pick<Stroke, "blend">, dark: boolean): "multiply" | "screen" | "normal" {
  if (stroke.blend !== "multiply") return "normal";
  return dark ? "screen" : "multiply";
}

/**
 * Draws the items over what the canvas has, bottom first. Highlighters (multiply) are drawn in a first pass and pen ink
 * over them, so that a highlighter never dulls the writing it marks; each stroke is one path filled once with the
 * nonzero rule, so a stroke that crosses itself never darkens itself (docs/INK_FORMAT.md, "Rendering").
 */
export function renderItems(ctx: CanvasRenderingContext2D, items: readonly SurfaceItem[], options: RenderOptions): RenderResult {
  return renderStrokes(ctx, items, options, [true, false]);
}

/** Draws an ordered run of board strokes in its wire z-order, including multiply strokes. */
export function renderOrderedItems(ctx: CanvasRenderingContext2D, items: readonly SurfaceItem[], options: RenderOptions): RenderResult {
  return renderStrokes(ctx, items, options, [null]);
}

function renderStrokes(
  ctx: CanvasRenderingContext2D,
  items: readonly SurfaceItem[],
  options: RenderOptions,
  passes: readonly (boolean | null)[],
): RenderResult {
  const cache = options.cache ?? inkCache;
  const { camera, region, dark, hidden, replaced } = options;
  const tolerance = toleranceFor(camera.scale);
  const draft = options.quality === "draft";
  const deadline = options.budgetMs !== undefined ? performance.now() + options.budgetMs : Infinity;
  let complete = true;
  let drawn = 0;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const paint = (stroke: Stroke, transform: Affine | undefined, path: Path2D | null) => {
    const fill = strokeFill(stroke.color, dark);
    const blend = strokeBlend(stroke, dark);
    ctx.globalCompositeOperation = blend === "normal" ? "source-over" : blend;
    ctx.globalAlpha = fill.alpha;
    ctx.fillStyle = fill.rgb;
    ctx.strokeStyle = fill.rgb;
    setCamera(ctx, camera, transform);
    if (path) ctx.fill(path, "nonzero");
    else drawDraft(ctx, stroke);
    drawn++;
  };

  for (const pass of passes) {
    for (const item of items) {
      if (item.type !== "stroke") continue;
      if (!boundsIntersect(item.bounds, region)) continue;
      if (hidden?.has(item.id)) continue;
      const entry = cache.get(item);
      const stroke = entry.stroke;
      if (!stroke) continue;
      // Every ink draws as its outline today (an ink this renderer doesn't know draws as pen); the blend decides the pass.
      if (pass !== null && (stroke.blend === "multiply") !== pass) continue;
      const pieces = replaced?.get(item.id);
      if (pieces) {
        for (const piece of pieces) paint(piece, entry.transform, draft ? null : cache.pieceOutline(piece, tolerance));
        continue;
      }
      let path: Path2D | null = null;
      if (!draft) {
        if (performance.now() < deadline || cache.hasPath(item, tolerance)) path = cache.path(entry, tolerance);
        else complete = false;
      }
      paint(stroke, entry.transform, path);
    }
  }
  ctx.restore();
  return { drawn, complete };
}

/** A neutral box where an item of a type this surface doesn't draw yet sits (a text box made on the iPad). */
export function renderPlaceholders(ctx: CanvasRenderingContext2D, items: readonly SurfaceItem[], options: Pick<RenderOptions, "camera" | "region">) {
  ctx.save();
  setCamera(ctx, options.camera, undefined);
  ctx.strokeStyle = "rgba(120,120,120,0.5)";
  ctx.lineWidth = 1 / options.camera.scale;
  ctx.setLineDash([4 / options.camera.scale, 4 / options.camera.scale]);
  for (const item of items) {
    if (item.type === "stroke" || !boundsIntersect(item.bounds, options.region)) continue;
    const [x0, y0, x1, y1] = item.bounds;
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  }
  ctx.restore();
}
