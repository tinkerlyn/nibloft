import type { Stroke } from "@nibloft/surface";
import type { Bounds } from "../types";
import type { Camera } from "./camera";
import { drawBoardItems } from "./draw";
import type { BoardIndex } from "./spatial";
import { BOARD_BACKGROUND } from "./style";

/**
 * The board's canvas: square tiles of bitmap, each holding the items of its part of the board drawn at one scale, in
 * a container that the camera moves with a CSS transform. Panning moves the container (the compositor's work alone);
 * a tile is drawn once and kept, and only redrawn where items change; the tiles a pan uncovers are drawn within a time
 * budget per frame, nearest the centre first. A zoom stretches the tiles it has until it settles, then draws a new set
 * at the new scale over the old one, which goes once the new set covers the viewport.
 *
 * Tiles are opaque (the board's background and its dots are drawn in them), so that a highlighter's multiply blends
 * with the board as on a Notebook sheet, and so that a tile of the new set simply covers the old one.
 */

export interface TileRenderInfo {
  ms: number;
  tiles: number;
  /** Visible tiles still waiting to be drawn, or drawn as draft. */
  pending: number;
}

interface Tile {
  i: number;
  j: number;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  drawn: boolean;
  /** Needs a whole redraw (theme, strokes drawn as draft for lack of time). */
  stale: boolean;
  /** The part (ink units) to redraw. */
  dirty: Bounds | null;
}

interface TileSet {
  /** CSS pixels per ink unit the set is drawn at. */
  scale: number;
  container: HTMLDivElement;
  tiles: Map<string, Tile>;
}

/** Drawing per frame, in milliseconds; the rest waits for the next frame. */
const FRAME_BUDGET_MS = 8;
/** A zoom this long without change is settled: the tiles are drawn at its scale. */
const SETTLE_MS = 150;
/** Canvases kept for reuse. */
const POOL = 12;
/** Below this many device pixels per unit, strokes are drawn as centre lines (indistinguishable there, much cheaper). */
const DRAFT_BELOW = 0.35;

const devicePixelRatio = () => Math.min(3, Math.max(1, window.devicePixelRatio || 1));
/** CSS pixels across a tile: whole pixels, about 512 device pixels. */
const tileSize = (dpr: number) => (dpr <= 1.5 ? 512 : dpr <= 2.5 ? 256 : 192);

/** World spacing of the background dots at a scale: a power of two times 20 units, 14 to 28 CSS pixels apart. */
export function dotSpacing(scale: number): number {
  let spacing = 20;
  while (spacing * scale < 14) spacing *= 2;
  while (spacing * scale >= 28) spacing /= 2;
  return spacing;
}

const key = (i: number, j: number) => `${i},${j}`;

export class TileLayer {
  private readonly root: HTMLElement;
  private readonly index: BoardIndex;
  private readonly onRender?: (info: TileRenderInfo) => void;
  private front: TileSet | null = null;
  private back: TileSet | null = null;
  private camera: Camera = { x: 0, y: 0, z: 1 };
  private width = 0;
  private height = 0;
  private dark = false;
  private hidden: ReadonlySet<string> = new Set();
  private replaced: ReadonlyMap<string, readonly Stroke[]> = new Map();
  private pool: HTMLCanvasElement[] = [];
  private frame = 0;
  private settle = 0;
  private waiting: (() => void)[] = [];
  private dpr = devicePixelRatio();
  private css = tileSize(this.dpr);
  private released = false;

  constructor(root: HTMLElement, index: BoardIndex, onRender?: (info: TileRenderInfo) => void) {
    this.root = root;
    this.index = index;
    this.onRender = onRender;
  }

  /** Follows the camera at once (a transform); draws what it uncovers at the next frames. */
  setCamera(camera: Camera, width: number, height: number) {
    const zoomChanged = this.camera.z !== camera.z;
    this.camera = camera;
    this.width = width;
    this.height = height;
    const dpr = devicePixelRatio();
    if (dpr !== this.dpr) {
      // Moved to a screen of another density: everything again, sharp there.
      this.dpr = dpr;
      this.css = tileSize(dpr);
      this.dropSet(this.back);
      this.dropSet(this.front);
      this.back = this.front = null;
      for (const canvas of this.pool) canvas.width = canvas.height = 0;
      this.pool = [];
    }
    if (!this.front) this.front = this.makeSet(camera.z);
    const ratio = camera.z / this.front.scale;
    // Zooming in can stretch existing tiles cheaply. Zooming out past this threshold would need
    // more than four times as many visible tiles at their current scale.
    if (ratio < 0.5) this.rescale(camera.z);
    else if (zoomChanged) {
      window.clearTimeout(this.settle);
      this.settle = ratio === 1 ? 0 : window.setTimeout(() => this.rescale(this.camera.z), SETTLE_MS);
    }
    this.place(this.front);
    if (this.back) this.place(this.back);
    this.schedule();
  }

  setDark(dark: boolean) {
    if (dark === this.dark) return;
    this.dark = dark;
    this.invalidate();
  }

  /** Items left out (being moved, edited in place, erased). */
  setHidden(hidden: ReadonlySet<string>) {
    const changed: string[] = [];
    for (const id of hidden) if (!this.hidden.has(id)) changed.push(id);
    for (const id of this.hidden) if (!hidden.has(id)) changed.push(id);
    this.hidden = hidden;
    this.invalidateIds(changed);
  }

  /** Strokes drawn as other strokes (the pieces a precise eraser will leave). */
  setReplaced(replaced: ReadonlyMap<string, readonly Stroke[]>) {
    const changed: string[] = [];
    for (const [id, pieces] of replaced) if (this.replaced.get(id) !== pieces) changed.push(id);
    for (const id of this.replaced.keys()) if (!replaced.has(id)) changed.push(id);
    this.replaced = replaced;
    this.invalidateIds(changed);
  }

  private invalidateIds(ids: readonly string[]) {
    const boxes: Bounds[] = [];
    for (const id of ids) {
      const box = this.index.box(id);
      if (box) boxes.push(box);
    }
    if (boxes.length) this.invalidate(boxes);
  }

  /** Redraws where these boxes are (all of it without boxes). */
  invalidate(boxes?: readonly Bounds[]) {
    for (const set of [this.front, this.back]) {
      if (!set) continue;
      for (const tile of set.tiles.values()) {
        if (!boxes) {
          tile.stale = true;
          continue;
        }
        const region = this.tileRegion(set, tile);
        const margin = 2 / (set.scale * this.dpr);
        for (const box of boxes) {
          if (box[0] - margin > region[2] || box[2] + margin < region[0] || box[1] - margin > region[3] || box[3] + margin < region[1]) continue;
          const part: Bounds = [
            Math.max(box[0] - margin, region[0]),
            Math.max(box[1] - margin, region[1]),
            Math.min(box[2] + margin, region[2]),
            Math.min(box[3] + margin, region[3]),
          ];
          tile.dirty = tile.dirty
            ? [Math.min(tile.dirty[0], part[0]), Math.min(tile.dirty[1], part[1]), Math.max(tile.dirty[2], part[2]), Math.max(tile.dirty[3], part[3])]
            : part;
        }
      }
    }
    this.schedule();
  }

  /** Calls back once what is pending on the visible tiles is drawn (to drop a preview in the same frame). */
  whenRendered(callback: () => void) {
    this.waiting.push(callback);
    this.schedule();
  }

  /** Draws everything pending now, without a budget (measurements). */
  flush() {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.render(Infinity);
  }

  release() {
    this.released = true;
    if (this.frame) cancelAnimationFrame(this.frame);
    window.clearTimeout(this.settle);
    this.dropSet(this.front);
    this.dropSet(this.back);
    this.front = this.back = null;
    for (const canvas of this.pool) canvas.width = canvas.height = 0;
    this.pool = [];
    for (const callback of this.waiting.splice(0)) callback();
  }

  /** Tiles alive and their bitmap bytes, for measurements. */
  stats() {
    let tiles = 0;
    let bytes = 0;
    for (const set of [this.front, this.back]) {
      for (const tile of set?.tiles.values() ?? []) {
        tiles++;
        bytes += tile.canvas.width * tile.canvas.height * 4;
      }
    }
    return { tiles, bytes, pool: this.pool.length };
  }

  // ---- Sets of tiles ----

  private makeSet(scale: number): TileSet {
    const container = document.createElement("div");
    container.style.cssText = "position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform;pointer-events:none";
    container.setAttribute("aria-hidden", "true");
    this.root.append(container);
    const set = { scale, container, tiles: new Map<string, Tile>() };
    this.place(set);
    return set;
  }

  private dropSet(set: TileSet | null) {
    if (!set) return;
    for (const tile of set.tiles.values()) this.recycle(tile);
    set.tiles.clear();
    set.container.remove();
  }

  private rescale(z: number) {
    window.clearTimeout(this.settle);
    this.settle = 0;
    if (!this.front || this.front.scale === z || this.released) return;
    // The set being replaced stays under the new one until the new one covers the viewport.
    this.dropSet(this.back);
    this.back = this.front;
    this.front = this.makeSet(z);
    this.schedule();
  }

  private place(set: TileSet) {
    const { x, y, z } = this.camera;
    set.container.style.transform = `translate(${-x * z}px, ${-y * z}px) scale(${z / set.scale})`;
  }

  /** The ink units a tile covers (one CSS pixel more than its step, so that neighbours overlap and never show a seam). */
  private tileRegion(set: TileSet, tile: Pick<Tile, "i" | "j">): Bounds {
    const step = this.css / set.scale;
    const extra = 1 / set.scale;
    return [tile.i * step, tile.j * step, (tile.i + 1) * step + extra, (tile.j + 1) * step + extra];
  }

  private visibleRange(set: TileSet, margin: number): [number, number, number, number] {
    const step = this.css / set.scale;
    const { x, y, z } = this.camera;
    return [
      Math.floor(x / step) - margin,
      Math.floor(y / step) - margin,
      Math.floor((x + this.width / z) / step) + margin,
      Math.floor((y + this.height / z) / step) + margin,
    ];
  }

  private tile(set: TileSet, i: number, j: number): Tile {
    const k = key(i, j);
    let tile = set.tiles.get(k);
    if (tile) return tile;
    const pixels = Math.round((this.css + 1) * this.dpr);
    const canvas = this.pool.pop() ?? document.createElement("canvas");
    if (canvas.width !== pixels) canvas.width = pixels;
    if (canvas.height !== pixels) canvas.height = pixels;
    canvas.style.cssText = `position:absolute;left:${i * this.css}px;top:${j * this.css}px;width:${this.css + 1}px;height:${this.css + 1}px;visibility:hidden`;
    set.container.append(canvas);
    tile = { i, j, canvas, ctx: canvas.getContext("2d", { alpha: false }), drawn: false, stale: false, dirty: null };
    set.tiles.set(k, tile);
    return tile;
  }

  private recycle(tile: Tile) {
    tile.canvas.remove();
    if (this.pool.length < POOL) this.pool.push(tile.canvas);
    else tile.canvas.width = tile.canvas.height = 0;
  }

  // ---- Drawing ----

  private schedule() {
    if (!this.frame && !this.released) this.frame = requestAnimationFrame(() => ((this.frame = 0), this.render(FRAME_BUDGET_MS)));
  }

  private needs = (tile: Tile) => !tile.drawn || tile.stale || !!tile.dirty;

  private render(budget: number) {
    const set = this.front;
    if (!set || !this.width || !this.height) return;
    const started = performance.now();
    const deadline = started + budget;
    let drawn = 0;

    // The visible tiles first, nearest the centre first; then one ring around them, ahead of a pan.
    // A tile's canvas is made when it is first drawn, so that a new scale doesn't allocate a screenful at once.
    const [i0, j0, i1, j1] = this.visibleRange(set, 0);
    const visible: [number, number][] = [];
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) visible.push([i, j]);
    const ci = (i0 + i1) / 2;
    const cj = (j0 + j1) / 2;
    visible.sort((a, b) => Math.hypot(a[0] - ci, a[1] - cj) - Math.hypot(b[0] - ci, b[1] - cj));
    const pendingAt = ([i, j]: [number, number]) => {
      const tile = set.tiles.get(key(i, j));
      return !tile || this.needs(tile);
    };
    for (const at of visible) {
      if (!pendingAt(at)) continue;
      if (drawn > 0 && performance.now() > deadline) break;
      this.draw(set, this.tile(set, at[0], at[1]), deadline);
      drawn++;
    }
    let pending = visible.filter(pendingAt).length;
    if (!pending && this.back) {
      this.dropSet(this.back);
      this.back = null;
    }
    // The old set keeps up with changes while it still shows.
    if (this.back) {
      for (const tile of this.back.tiles.values()) {
        if (tile.drawn && this.needs(tile) && performance.now() < deadline) this.draw(this.back, tile, deadline);
      }
    }
    const warming = !this.settle && !this.back;
    const [m0, n0, m1, n1] = this.visibleRange(set, warming ? 1 : 0);
    if (!pending && warming) {
      for (let i = m0; i <= m1; i++) {
        for (let j = n0; j <= n1; j++) {
          if (performance.now() > deadline) break;
          const tile = this.tile(set, i, j);
          if (this.needs(tile)) {
            this.draw(set, tile, deadline);
            drawn++;
          }
        }
      }
    }
    // Tiles well away from the viewport give their memory back.
    for (const [k, tile] of set.tiles) {
      if (tile.i < m0 || tile.i > m1 || tile.j < n0 || tile.j > n1) {
        this.recycle(tile);
        set.tiles.delete(k);
      }
    }
    pending = visible.filter(pendingAt).length;
    if (drawn) this.onRender?.({ ms: performance.now() - started, tiles: drawn, pending });
    const ringPending = [...set.tiles.values()].some(this.needs);
    if (pending || ringPending || this.back) this.schedule();
    if (!pending) for (const callback of this.waiting.splice(0)) callback();
  }

  private draw(set: TileSet, tile: Tile, deadline: number) {
    const ctx = tile.ctx;
    if (!ctx) {
      // Avoid retrying every animation frame when the browser refuses a backing store.
      tile.drawn = true;
      tile.stale = false;
      tile.dirty = null;
      return;
    }
    const s = set.scale * this.dpr;
    const region = this.tileRegion(set, tile);
    const camera = { scale: s, originX: region[0], originY: region[1] };
    const partial = tile.drawn && !tile.stale && tile.dirty;
    let area = region;
    ctx.save();
    if (partial) {
      const d = tile.dirty!;
      // Whole device pixels, with a margin for antialiasing.
      const x0 = Math.max(0, Math.floor((d[0] - region[0]) * s) - 2);
      const y0 = Math.max(0, Math.floor((d[1] - region[1]) * s) - 2);
      const x1 = Math.min(tile.canvas.width, Math.ceil((d[2] - region[0]) * s) + 2);
      const y1 = Math.min(tile.canvas.height, Math.ceil((d[3] - region[1]) * s) + 2);
      ctx.beginPath();
      ctx.rect(x0, y0, x1 - x0, y1 - y0);
      ctx.clip();
      area = [region[0] + x0 / s, region[1] + y0 / s, region[0] + x1 / s, region[1] + y1 / s];
    }
    this.background(ctx, set.scale, camera, area);
    // A little beyond the area: glyphs and antialiasing may reach past an item's box.
    const margin = 3 / s;
    const items = this.index.query([area[0] - margin, area[1] - margin, area[2] + margin, area[3] + margin]);
    const result = drawBoardItems(ctx, items, {
      camera,
      region: area,
      dark: this.dark,
      hidden: this.hidden,
      replaced: this.replaced,
      quality: s < DRAFT_BELOW ? "draft" : "full",
      budgetMs: deadline === Infinity ? undefined : Math.max(0, deadline - performance.now()),
    });
    ctx.restore();
    tile.drawn = true;
    tile.dirty = null;
    // Strokes drawn as draft for lack of time: the whole tile again at a later frame (their outlines are kept).
    tile.stale = !result.complete;
    if (tile.canvas.style.visibility) tile.canvas.style.visibility = "";
  }

  private background(ctx: CanvasRenderingContext2D, cssScale: number, camera: { scale: number; originX: number; originY: number }, area: Bounds) {
    const s = camera.scale;
    ctx.setTransform(s, 0, 0, s, -camera.originX * s, -camera.originY * s);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = this.dark ? BOARD_BACKGROUND.dark : BOARD_BACKGROUND.light;
    ctx.fillRect(area[0], area[1], area[2] - area[0], area[3] - area[1]);
    const spacing = dotSpacing(cssScale);
    const r = 0.9 / cssScale;
    ctx.fillStyle = this.dark ? "rgba(255,255,255,0.14)" : "rgba(24,24,27,0.16)";
    const x0 = Math.ceil((area[0] - r) / spacing) * spacing;
    const y0 = Math.ceil((area[1] - r) / spacing) * spacing;
    ctx.beginPath();
    for (let x = x0; x <= area[2] + r; x += spacing) {
      for (let y = y0; y <= area[3] + r; y += spacing) ctx.rect(x - r, y - r, 2 * r, 2 * r);
    }
    ctx.fill();
  }
}
