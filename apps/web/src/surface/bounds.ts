import { base64ToBytes, strokeBounds } from "@nibloft/surface";
import type { Affine, Bounds, SurfacePayload } from "./types";

/**
 * The bounds of an item as the server computes them (docs/SURFACE_SYNC.md, "Items"): for a stroke, the transformed
 * corners of `strokeBounds(data)`, rounded outward to whole units. The memory store uses it in the server's place;
 * the renderer culls by it. Null when the payload is not a valid stroke.
 */
export function transformBounds(bounds: Bounds, transform: Affine | undefined): Bounds {
  if (!transform) return [Math.floor(bounds[0]), Math.floor(bounds[1]), Math.ceil(bounds[2]), Math.ceil(bounds[3])];
  const [a, b, c, d, tx, ty] = transform;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const x of [bounds[0], bounds[2]]) {
    for (const y of [bounds[1], bounds[3]]) {
      const px = a * x + c * y + tx;
      const py = b * x + d * y + ty;
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
  }
  return [Math.floor(minX), Math.floor(minY), Math.ceil(maxX), Math.ceil(maxY)];
}

export function itemBounds(type: string, payload: SurfacePayload): Bounds | null {
  if (type === "stroke") {
    const data = (payload as { data?: unknown }).data;
    const bytes = typeof data === "string" ? base64ToBytes(data) : null;
    if (!bytes) return null;
    const result = strokeBounds(bytes);
    if (!result.ok) return null;
    const { minX, minY, maxX, maxY } = result.bounds;
    return transformBounds([minX, minY, maxX, maxY], (payload as { transform?: Affine }).transform);
  }
  // Other types are drawn by later surfaces; a rough box from their usual fields is enough to cull them.
  const p = payload as { x?: number; y?: number; rect?: number[]; from?: number[]; to?: number[]; size?: number; width?: number };
  if (Array.isArray(p.rect) && p.rect.length === 4)
    return transformBounds([p.rect[0]!, p.rect[1]!, p.rect[0]! + p.rect[2]!, p.rect[1]! + p.rect[3]!], undefined);
  if (Array.isArray(p.from) && Array.isArray(p.to)) {
    return transformBounds(
      [Math.min(p.from[0]!, p.to[0]!), Math.min(p.from[1]!, p.to[1]!), Math.max(p.from[0]!, p.to[0]!), Math.max(p.from[1]!, p.to[1]!)],
      undefined,
    );
  }
  if (typeof p.x === "number" && typeof p.y === "number") return transformBounds([p.x, p.y, p.x + (p.width ?? 200), p.y + (p.size ?? 20) * 1.4], undefined);
  return [0, 0, 0, 0];
}

export function supportsPreciseErase(transform: Affine | undefined) {
  if (!transform) return true;
  const [a, b, c, d] = transform;
  const scale = a * a + b * b;
  return Math.abs(a * c + b * d) <= scale * 1e-8 && Math.abs(scale - (c * c + d * d)) <= scale * 1e-8;
}

export const boundsIntersect = (a: Bounds, b: Bounds) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

export const unionBounds = (a: Bounds | null, b: Bounds): Bounds =>
  a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [b[0], b[1], b[2], b[3]];
