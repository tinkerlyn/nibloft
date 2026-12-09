import { base64ToBytes, decodeStroke, splitStroke } from "@nibloft/surface";
import { boundsIntersect, supportsPreciseErase } from "../bounds";
import { erasePart, eraseWhole, toLocal } from "../ink/erase";
import type { SurfaceIntent } from "../store";
import type { Affine, SurfaceItem } from "../types";

export function eraseFromIntent(items: readonly SurfaceItem[], intent: SurfaceIntent) {
  if (!intent.path.length) return null;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const { x, y } of intent.path) {
    minX = Math.min(minX, x - intent.radius);
    minY = Math.min(minY, y - intent.radius);
    maxX = Math.max(maxX, x + intent.radius);
    maxY = Math.max(maxY, y + intent.radius);
  }
  const cuts = [];
  for (const item of items) {
    if (item.type !== "stroke" || !boundsIntersect(item.bounds, [minX, minY, maxX, maxY])) continue;
    const { data, transform } = item.payload as { data: string; transform?: Affine };
    if (!supportsPreciseErase(transform)) continue;
    const bytes = base64ToBytes(data);
    if (!bytes) continue;
    const decoded = decodeStroke(bytes);
    if (!decoded.ok) continue;
    const local = toLocal(intent.path, intent.radius, transform);
    const pieces = splitStroke(decoded.stroke, local.points, local.radius);
    if (pieces.length === 1 && pieces[0] === decoded.stroke) continue;
    cuts.push({ item, pieces });
  }
  return intent.mode === "stroke" ? eraseWhole(cuts.map(({ item }) => item)) : erasePart(items, cuts);
}
