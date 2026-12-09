import type { Position } from "./model.ts";

function segmentDistanceSquared(point: Position, start: Position, end: Position): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const x = point.x - start.x;
  const y = point.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, (x * dx + y * dy) / lengthSquared));
  return (x - dx * t) ** 2 + (y - dy * t) ** 2;
}

export function simplifyPoints<T extends Position>(points: readonly T[], tolerance: number): T[] {
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new RangeError("Invalid simplification tolerance");
  if (points.length <= 2 || tolerance === 0) return [...points];

  const keep = new Uint8Array(points.length);
  const last = points.length - 1;
  keep[0] = keep[last] = 1;
  const pending = [0, last, 0];
  const maxRdpDepth = 2 * Math.ceil(Math.log2(points.length));
  const toleranceSquared = tolerance * tolerance;
  while (pending.length > 0) {
    const depth = pending.pop()!;
    const end = pending.pop()!;
    const start = pending.pop()!;
    let furthest = -1;
    let distance = toleranceSquared;
    for (let index = start + 1; index < end; index++) {
      const candidate = segmentDistanceSquared(points[index], points[start], points[end]);
      if (candidate > distance) {
        furthest = index;
        distance = candidate;
      }
    }
    if (furthest !== -1) {
      // Repeated endpoint splits can make RDP quadratic. Deeper splits use
      // the midpoint, with the same tolerance check on every output segment.
      const split = depth < maxRdpDepth ? furthest : Math.floor((start + end) / 2);
      keep[split] = 1;
      pending.push(start, split, depth + 1, split, end, depth + 1);
    }
  }
  return points.filter((_, index) => keep[index] === 1);
}
