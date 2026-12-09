import type { Stroke } from "@nibloft/surface";
import { boundsIntersect, unionBounds } from "../bounds";
import type { Bounds, SurfaceItem } from "../types";
import { inkCache, strokePath, toleranceFor, type StrokeCache } from "./cache";
import { renderItems, renderPlaceholders, strokeBlend, strokeFill, type InkCamera } from "./render";

/**
 * A canvas that keeps a set of items drawn, baked into its bitmap: when the items change it redraws only the part
 * that changed (or draws a new top stroke over the rest), and it never draws while nothing changed, so scrolling over
 * it costs the compositor alone. The canvas covers a region of ink units at a scale; who owns it (a sheet, a board's
 * viewport) decides which region, and gives it back with `release()` when it leaves the screen.
 */

export interface InkLayerOptions {
  /** Painted under the items, clipped to the part being redrawn: the paper of a sheet, a board's background. */
  background?: (ctx: CanvasRenderingContext2D, region: Bounds, camera: InkCamera) => void;
  dark?: boolean;
  cache?: StrokeCache;
  /** After each drawing, with what it cost (measurements, and thumbnails that copy the bitmap). */
  onRender?: (info: LayerRenderInfo) => void;
}

export interface LayerRenderInfo {
  ms: number;
  kind: "full" | "partial" | "append" | "refine";
  drawn: number;
  complete: boolean;
}

/** A redraw of more than this share of the canvas is done whole. */
const FULL_SHARE = 0.5;
/** Outlining time per frame for a dense region shown for the first time; the rest shows as draft meanwhile. */
const FRAME_BUDGET_MS = 10;

/**
 * Outline work left over from draft frames, for every layer at once: one budget per frame shared by all of them, so
 * that three sheets refining together cost a frame what one does. A task returns true once it has finished.
 */
const refineTasks = new Set<(deadline: number) => boolean>();
let refineFrame = 0;
function runRefineTasks() {
  refineFrame = 0;
  const deadline = performance.now() + FRAME_BUDGET_MS;
  for (const task of refineTasks) {
    if (performance.now() > deadline) break;
    if (task(deadline)) refineTasks.delete(task);
  }
  if (refineTasks.size) refineFrame = requestAnimationFrame(runRefineTasks);
}
function queueRefine(task: (deadline: number) => boolean) {
  refineTasks.add(task);
  if (!refineFrame) refineFrame = requestAnimationFrame(runRefineTasks);
}

export class InkLayer {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private options: InkLayerOptions;
  private items: readonly SurfaceItem[] = [];
  private byId = new Map<string, SurfaceItem>();
  private camera: InkCamera | null = null;
  private region: Bounds = [0, 0, 0, 0];
  private full = true;
  private dirty: Bounds | null = null;
  private appended: SurfaceItem[] = [];
  private hidden: ReadonlySet<string> = new Set();
  private replaced: ReadonlyMap<string, readonly Stroke[]> = new Map();
  private frame = 0;
  private refining: ((deadline: number) => boolean) | null = null;
  private waiting: (() => void)[] = [];

  constructor(canvas: HTMLCanvasElement, options: InkLayerOptions = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.options = options;
  }

  private get cache() {
    return this.options.cache ?? inkCache;
  }

  /** The canvas shows `region` (ink units) at `scale` canvas pixels per unit. */
  setViewport(region: Bounds, scale: number) {
    const width = Math.max(1, Math.round((region[2] - region[0]) * scale));
    const height = Math.max(1, Math.round((region[3] - region[1]) * scale));
    const same =
      this.camera &&
      this.camera.scale === scale &&
      this.region.every((v, i) => v === region[i]) &&
      this.canvas.width === width &&
      this.canvas.height === height;
    if (same) return;
    this.region = region;
    this.camera = { scale, originX: region[0], originY: region[1] };
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.invalidate();
  }

  setDark(dark: boolean) {
    if (!!this.options.dark === dark) return;
    this.options = { ...this.options, dark };
    this.invalidate();
  }

  /** Redraws everything (or a part) at the next frame: the paper changed, the theme changed. */
  invalidate(bounds?: Bounds) {
    if (bounds) this.dirty = unionBounds(this.dirty, bounds);
    else this.full = true;
    this.schedule();
  }

  setItems(next: readonly SurfaceItem[]) {
    if (next === this.items) return;
    const before = this.byId;
    const byId = new Map<string, SurfaceItem>();
    for (const item of next) byId.set(item.id, item);
    let dirty: Bounds | null = null;
    const added: SurfaceItem[] = [];
    for (const item of next) {
      const old = before.get(item.id);
      if (old === item) continue;
      if (old) {
        dirty = unionBounds(unionBounds(dirty, old.bounds), item.bounds);
      } else added.push(item);
    }
    for (const [id, item] of before) if (!byId.has(id)) dirty = unionBounds(dirty, item.bounds);
    // New strokes at the top, in normal blend, go over the bitmap as they are; anything else is redrawn in place.
    const onTop = added.every((item, i) => next[next.length - added.length + i] === item);
    for (const item of added) {
      const stroke = item.type === "stroke" ? this.cache.get(item).stroke : null;
      if (onTop && stroke && stroke.blend === "normal" && !this.hidden.has(item.id)) this.appended.push(item);
      else dirty = unionBounds(dirty, item.bounds);
    }
    this.items = next;
    this.byId = byId;
    if (dirty) this.dirty = unionBounds(this.dirty, dirty);
    if (dirty || this.appended.length) this.schedule();
  }

  /** Items left out while the eraser passes over them. */
  setHidden(hidden: ReadonlySet<string>) {
    const changed = symmetricDifference(this.hidden, hidden);
    this.hidden = hidden;
    this.dirtyItems(changed);
  }

  /** Items drawn as other strokes (the pieces a precise eraser will leave). */
  setReplaced(replaced: ReadonlyMap<string, readonly Stroke[]>) {
    const changed = new Set<string>();
    for (const [id, pieces] of replaced) if (this.replaced.get(id) !== pieces) changed.add(id);
    for (const id of this.replaced.keys()) if (!replaced.has(id)) changed.add(id);
    this.replaced = replaced;
    this.dirtyItems(changed);
  }

  /** Calls back once the next drawing is on the canvas (to clear the live stroke in the same frame). */
  whenRendered(callback: () => void) {
    this.waiting.push(callback);
    this.schedule();
  }

  /** Draws what is pending now, rather than at the next frame (printing, measurements). */
  flush() {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.render();
  }

  /** Gives the bitmap's memory back (the canvas left the screen); a later `setViewport` draws it again. */
  release() {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (this.refining) refineTasks.delete(this.refining);
    this.refining = null;
    if (!refineTasks.size && refineFrame) {
      cancelAnimationFrame(refineFrame);
      refineFrame = 0;
    }
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.camera = null;
    this.full = true;
    this.appended = [];
    for (const callback of this.waiting.splice(0)) callback();
  }

  private dirtyItems(ids: Iterable<string>) {
    let dirty: Bounds | null = null;
    for (const id of ids) {
      const item = this.byId.get(id);
      if (item) dirty = unionBounds(dirty, item.bounds);
    }
    if (dirty) this.invalidate(dirty);
  }

  private schedule() {
    if (!this.frame && this.camera) this.frame = requestAnimationFrame(() => ((this.frame = 0), this.render()));
  }

  private render() {
    const ctx = this.ctx;
    const camera = this.camera;
    if (!ctx || !camera) return;
    const started = performance.now();
    const dark = !!this.options.dark;
    const area = (b: Bounds) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
    let kind: LayerRenderInfo["kind"] = "append";
    let drawn = 0;
    let complete = true;
    const common = { camera, dark, hidden: this.hidden, replaced: this.replaced, cache: this.cache };

    // A redraw uses the current item list. Include all pending appends in that redraw so no stroke is painted
    // twice or painted from an old snapshot if it was changed or removed before this frame.
    if (this.dirty) {
      for (const item of this.appended) this.dirty = unionBounds(this.dirty, item.bounds);
      this.appended = [];
    }

    if (this.dirty && !this.full) {
      const clipped: Bounds = [
        Math.max(this.region[0], this.dirty[0]),
        Math.max(this.region[1], this.dirty[1]),
        Math.min(this.region[2], this.dirty[2]),
        Math.min(this.region[3], this.dirty[3]),
      ];
      if (area(clipped) > FULL_SHARE * area(this.region)) this.full = true;
      else if (area(clipped) > 0) {
        kind = "partial";
        // Whole canvas pixels, with a margin for antialiasing.
        const s = camera.scale;
        const x0 = Math.floor((clipped[0] - camera.originX) * s) - 2;
        const y0 = Math.floor((clipped[1] - camera.originY) * s) - 2;
        const x1 = Math.ceil((clipped[2] - camera.originX) * s) + 2;
        const y1 = Math.ceil((clipped[3] - camera.originY) * s) + 2;
        const region: Bounds = [camera.originX + x0 / s, camera.originY + y0 / s, camera.originX + x1 / s, camera.originY + y1 / s];
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.beginPath();
        ctx.rect(x0, y0, x1 - x0, y1 - y0);
        ctx.clip();
        ctx.clearRect(x0, y0, x1 - x0, y1 - y0);
        this.options.background?.(ctx, region, camera);
        const result = renderItems(ctx, this.items, { ...common, region });
        renderPlaceholders(ctx, this.items, { camera, region });
        ctx.restore();
        drawn += result.drawn;
      }
    }
    if (this.full) {
      kind = "full";
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.restore();
      this.options.background?.(ctx, this.region, camera);
      const result = renderItems(ctx, this.items, { ...common, region: this.region, budgetMs: FRAME_BUDGET_MS });
      renderPlaceholders(ctx, this.items, { camera, region: this.region });
      drawn = result.drawn;
      complete = result.complete;
      this.appended = [];
    } else if (this.appended.length) {
      const result = renderItems(ctx, this.appended, { ...common, region: this.region });
      drawn += result.drawn;
    }
    this.full = false;
    this.dirty = null;
    this.appended = [];
    this.options.onRender?.({ ms: performance.now() - started, kind, drawn, complete });
    for (const callback of this.waiting.splice(0)) callback();
    if (!complete) this.refine();
  }

  /** Makes the outlines a first, draft frame lacked, within the shared frame budget, then draws the region again. */
  private refine() {
    if (this.refining) return;
    const step = (deadline: number) => {
      const camera = this.camera;
      if (!camera) {
        this.refining = null;
        return true;
      }
      const tolerance = toleranceFor(camera.scale);
      for (const item of this.items) {
        if (item.type !== "stroke" || !boundsIntersect(item.bounds, this.region) || this.cache.hasPath(item, tolerance)) continue;
        if (performance.now() > deadline) return false;
        this.cache.path(this.cache.get(item), tolerance);
      }
      this.refining = null;
      this.full = true;
      this.render();
      return true;
    };
    this.refining = step;
    queueRefine(step);
  }
}

function symmetricDifference(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const id of a) if (!b.has(id)) out.add(id);
  for (const id of b) if (!a.has(id)) out.add(id);
  return out;
}

/**
 * The stroke being drawn, on its own canvas over the committed one: only its newest segments are outlined each frame
 * (drawn opaque over what is there), and the canvas element carries the colour's alpha and the highlighter's
 * multiply, so that the live stroke looks like the committed one without darkening where it overlaps itself.
 */
export class LiveInkLayer {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private camera: InkCamera | null = null;
  private stroke: Omit<Stroke, "points"> | null = null;
  private drawnUpTo = 0;
  private points: Stroke["points"] = [];
  private fill = "#000";

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
  }

  setViewport(region: Bounds, scale: number) {
    const width = Math.max(1, Math.round((region[2] - region[0]) * scale));
    const height = Math.max(1, Math.round((region[3] - region[1]) * scale));
    if (
      this.camera?.scale === scale &&
      this.camera.originX === region[0] &&
      this.camera.originY === region[1] &&
      this.canvas.width === width &&
      this.canvas.height === height
    )
      return;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.camera = { scale, originX: region[0], originY: region[1] };
    this.clearBitmap();
    this.draw(this.points);
  }

  begin(stroke: Omit<Stroke, "points">, dark: boolean) {
    this.clear();
    this.stroke = stroke;
    const fill = strokeFill(stroke.color, dark);
    this.fill = fill.rgb;
    this.canvas.style.opacity = String(fill.alpha);
    this.canvas.style.mixBlendMode = strokeBlend(stroke, dark);
  }

  /** Draws the stroke's points since the last call (with two before them, so that the joins match). */
  draw(points: Stroke["points"]) {
    const ctx = this.ctx;
    const camera = this.camera;
    if (!ctx || !camera || !this.stroke || !points.length) return;
    this.points = points;
    const from = Math.max(0, this.drawnUpTo - 2);
    const part = points.slice(from);
    const path = strokePath({ ...this.stroke, points: part }, toleranceFor(camera.scale));
    ctx.setTransform(camera.scale, 0, 0, camera.scale, -camera.originX * camera.scale, -camera.originY * camera.scale);
    ctx.fillStyle = this.fill;
    ctx.fill(path, "nonzero");
    this.drawnUpTo = points.length - 1;
  }

  clear() {
    this.stroke = null;
    this.points = [];
    this.clearBitmap();
  }

  private clearBitmap() {
    this.drawnUpTo = 0;
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  release() {
    this.clear();
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.camera = null;
  }
}
