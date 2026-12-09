import { inkCache, toleranceFor } from "../ink/cache";
import { renderOrderedItems, strokeBlend, strokeFill, type InkCamera } from "../ink/render";
import type { Affine, Bounds, ShapePayload, StickyPayload, SurfaceItem, TextPayload } from "../types";
import { isDrawable, rectBounds, STICKY_SHADOW } from "./geometry";
import { cssColor, noteFill } from "./style";
import { baselineOffset, cachedLayout, fontAt, LINE_HEIGHT, lineOffset, stickyInner, stickySize, type TextLayout } from "./text";

/**
 * Drawing a board's items into a canvas under a camera, bottom first. Strokes go through the ink engine
 * a run of consecutive strokes at a time. Text, notes and shapes are drawn here between those runs, in z-order.
 */

export interface DrawOptions {
  camera: InkCamera;
  region: Bounds;
  dark: boolean;
  hidden?: ReadonlySet<string>;
  replaced?: Parameters<typeof renderOrderedItems>[2]["replaced"];
  budgetMs?: number;
  quality?: "full" | "draft";
}

/** Below this many device pixels a line of text is drawn as a bar: unreadable anyway, and much cheaper. */
const GREEK_BELOW = 3.5;

export function drawBoardItems(ctx: CanvasRenderingContext2D, items: readonly SurfaceItem[], options: DrawOptions): { drawn: number; complete: boolean } {
  const { camera, region, dark, hidden, replaced, quality } = options;
  const deadline = options.budgetMs !== undefined ? performance.now() + options.budgetMs : Infinity;
  let run: SurfaceItem[] = [];
  let drawn = 0;
  let complete = true;
  const flush = () => {
    if (!run.length) return;
    const budgetMs = deadline === Infinity ? undefined : Math.max(0, deadline - performance.now());
    const result = renderOrderedItems(ctx, run, { camera, region, dark, hidden, replaced, quality, budgetMs });
    drawn += result.drawn;
    if (!result.complete) complete = false;
    run = [];
  };
  for (const item of items) {
    if (item.type === "stroke") {
      run.push(item);
      continue;
    }
    if (hidden?.has(item.id)) continue;
    flush();
    drawObject(ctx, item, camera, dark);
    drawn++;
  }
  flush();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  return { drawn, complete };
}

const setCamera = (ctx: CanvasRenderingContext2D, c: InkCamera) => ctx.setTransform(c.scale, 0, 0, c.scale, -c.originX * c.scale, -c.originY * c.scale);

/** A text, note, shape, or the placeholder of an item this client doesn't draw. */
export function drawObject(ctx: CanvasRenderingContext2D, item: SurfaceItem, camera: InkCamera, dark: boolean) {
  setCamera(ctx, camera);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  if (!isDrawable(item)) return drawPlaceholder(ctx, item.bounds, camera.scale);
  if (item.type === "text") {
    const p = item.payload as TextPayload;
    const text = typeof p.text === "string" ? p.text : "";
    const layout = cachedLayout(text, p.size, typeof p.width === "number" ? p.width : undefined);
    drawLines(ctx, layout, p.x, p.y, layout.width, p.align, cssColor(p.color, dark), camera.scale);
    return;
  }
  if (item.type === "sticky") return drawSticky(ctx, item.payload as StickyPayload, camera.scale, dark);
  drawShape(ctx, item.payload as ShapePayload, dark);
}

function drawLines(
  ctx: CanvasRenderingContext2D,
  layout: TextLayout,
  x: number,
  y: number,
  boxWidth: number,
  align: TextPayload["align"],
  color: string,
  scale: number,
) {
  const { size } = layout;
  const step = size * LINE_HEIGHT;
  ctx.fillStyle = color;
  if (size * scale < GREEK_BELOW) {
    ctx.globalAlpha = 0.35;
    layout.lines.forEach(
      (line, i) => line.width > 0 && ctx.fillRect(x + lineOffset(line, boxWidth, align), y + i * step + size * 0.35, line.width, size * 0.55),
    );
    ctx.globalAlpha = 1;
    return;
  }
  ctx.font = fontAt(size);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  const baseline = baselineOffset(size);
  layout.lines.forEach((line, i) => {
    if (line.text) ctx.fillText(line.text, x + lineOffset(line, boxWidth, align), y + i * step + baseline);
  });
}

function drawSticky(ctx: CanvasRenderingContext2D, p: StickyPayload, scale: number, dark: boolean) {
  const [x0, y0, x1, y1] = rectBounds(p.rect);
  const w = x1 - x0;
  const h = y1 - y0;
  ctx.fillStyle = dark ? "rgba(0,0,0,0.45)" : "rgba(15,23,42,0.10)";
  ctx.fillRect(x0 + STICKY_SHADOW * 0.3, y0 + STICKY_SHADOW, w, h);
  ctx.fillStyle = noteFill(p.color, dark);
  ctx.fillRect(x0, y0, w, h);
  const text = typeof p.text === "string" ? p.text : "";
  if (!text) return;
  const size = stickySize(p);
  const inner = stickyInner([x0, y0, w, h], size);
  if (!inner[2] || !inner[3]) return;
  const layout = cachedLayout(text, size, Math.max(1, inner[2]));
  ctx.save();
  ctx.beginPath();
  ctx.rect(...inner);
  ctx.clip();
  drawLines(ctx, layout, inner[0], inner[1], inner[2], "left", cssColor("default", dark), scale);
  ctx.restore();
}

/** Arrowheads: three stroke widths long and two wide on each side, as the contract allows at most. */
export const HEAD_LENGTH = 3;
export const HEAD_HALF_WIDTH = 2;

function drawShape(ctx: CanvasRenderingContext2D, p: ShapePayload, dark: boolean) {
  const width = typeof p.stroke?.width === "number" && p.stroke.width > 0 ? p.stroke.width : 1;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = cssColor(p.stroke?.color, dark);
  if (p.shape === "line" || p.shape === "arrow") {
    let [ax, ay] = p.from;
    let [bx, by] = p.to;
    const length = Math.hypot(bx - ax, by - ay);
    const head = Math.min(width * HEAD_LENGTH, length / (p.shape === "arrow" && p.heads === "both" ? 2 : 1));
    const heads: [number, number, number, number][] = [];
    if (p.shape === "arrow" && length > 0) {
      const ux = (bx - ax) / length;
      const uy = (by - ay) / length;
      heads.push([bx, by, ux, uy]);
      if (p.heads === "both") heads.push([ax, ay, -ux, -uy]);
      // The line stops inside each head, so that its round end never shows past the tip.
      bx -= ux * head * 0.8;
      by -= uy * head * 0.8;
      if (p.heads === "both") {
        ax += ux * head * 0.8;
        ay += uy * head * 0.8;
      }
    }
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.fillStyle = ctx.strokeStyle;
    for (const [tx, ty, ux, uy] of heads) {
      const half = width * HEAD_HALF_WIDTH * (head / (width * HEAD_LENGTH));
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(tx - ux * head - uy * half, ty - uy * head + ux * half);
      ctx.lineTo(tx - ux * head + uy * half, ty - uy * head - ux * half);
      ctx.closePath();
      ctx.fill();
    }
    return;
  }
  const [x0, y0, x1, y1] = rectBounds(p.rect);
  ctx.beginPath();
  if (p.shape === "ellipse") ctx.ellipse((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, 0, 0, Math.PI * 2);
  else ctx.rect(x0, y0, x1 - x0, y1 - y0);
  if (typeof p.fill === "string") {
    ctx.fillStyle = cssColor(p.fill, dark);
    ctx.fill();
  }
  ctx.stroke();
}

function drawPlaceholder(ctx: CanvasRenderingContext2D, b: Bounds, scale: number) {
  ctx.strokeStyle = "rgba(120,120,120,0.5)";
  ctx.lineWidth = 1 / scale;
  ctx.setLineDash([4 / scale, 4 / scale]);
  ctx.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
  ctx.setLineDash([]);
}

/**
 * Items drawn as they would be after a change not committed yet (a drag, a resize): strokes with the transform given
 * for them, other items from the payload given. Used for the preview layer, item by item in z-order.
 */
export function drawPreview(
  ctx: CanvasRenderingContext2D,
  items: readonly SurfaceItem[],
  camera: InkCamera,
  dark: boolean,
  transforms: ReadonlyMap<string, Affine>,
) {
  const tolerance = toleranceFor(camera.scale);
  for (const item of items) {
    if (item.type !== "stroke") {
      drawObject(ctx, item, camera, dark);
      continue;
    }
    const entry = inkCache.get(item);
    if (!entry.stroke) continue;
    const path = inkCache.path(entry, tolerance);
    if (!path) continue;
    const fill = strokeFill(entry.stroke.color, dark);
    const blend = strokeBlend(entry.stroke, dark);
    ctx.globalCompositeOperation = blend === "normal" ? "source-over" : blend;
    ctx.globalAlpha = fill.alpha;
    ctx.fillStyle = fill.rgb;
    setCamera(ctx, camera);
    const t = transforms.get(item.id) ?? entry.transform;
    if (t) ctx.transform(t[0], t[1], t[2], t[3], t[4], t[5]);
    ctx.fill(path, "nonzero");
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
}
