import type { InkPoint, Position, StrokeOutline } from "../src/index.ts";

const TURN = 2 * Math.PI;

// The previous renderer's capsule union, evaluated at the unchanged samples.
// Its angular step can be tightened to separate union errors from old faceting.
export function capsuleUnion(points: readonly InkPoint[], step = Math.PI / 12): StrokeOutline {
  function arc(polygon: Position[], point: InkPoint, start: number, sweep: number): void {
    const segments = Math.max(1, Math.ceil(sweep / step));
    for (let index = 0; index <= segments; index++) {
      const angle = start + (sweep * index) / segments;
      polygon.push({ x: point.x + (point.w / 2) * Math.cos(angle), y: point.y + (point.w / 2) * Math.sin(angle) });
    }
  }

  function disk(point: InkPoint): Position[] {
    const ring: Position[] = [];
    arc(ring, point, 0, TURN);
    ring[ring.length - 1] = ring[0];
    return ring;
  }

  if (points.length <= 1) return points.length === 0 ? [] : [disk(points[0])];
  return points.slice(1).map((b, index) => {
    const a = points[index];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.hypot(dx, dy);
    const difference = (a.w - b.w) / 2;
    if (Math.abs(difference) >= distance) return disk(a.w >= b.w ? a : b);
    const axis = Math.atan2(dy, dx);
    const angle = Math.acos(difference / distance);
    const ring: Position[] = [];
    arc(ring, a, axis + angle, TURN - 2 * angle);
    arc(ring, b, axis - angle, 2 * angle);
    ring.push(ring[0]);
    return ring;
  });
}

export type Raster = { x: number; y: number; width: number; height: number; scale: number };

export function rasterize(outline: StrokeOutline, { x, y, width, height, scale }: Raster): Int32Array {
  const crossings: { x: number; delta: number }[][] = Array.from({ length: height }, () => []);
  for (const ring of outline) {
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1];
      const b = ring[i];
      if (a.y === b.y) continue;
      const rowAt = (value: number) => Math.ceil((value - y) * scale - 0.5);
      const start = Math.max(0, rowAt(Math.min(a.y, b.y)));
      const end = Math.min(height, rowAt(Math.max(a.y, b.y)));
      for (let row = start; row < end; row++) {
        const sampleY = y + (row + 0.5) / scale;
        const sampleX = a.x + ((sampleY - a.y) / (b.y - a.y)) * (b.x - a.x);
        crossings[row].push({ x: sampleX, delta: a.y > b.y ? 1 : -1 });
      }
    }
  }
  const winding = new Int32Array(width * height);
  for (let row = 0; row < height; row++) {
    const events = crossings[row].sort((a, b) => a.x - b.x);
    let next = 0;
    let value = 0;
    for (let column = 0; column < width; column++) {
      const sampleX = x + (column + 0.5) / scale;
      while (next < events.length && events[next].x <= sampleX) value += events[next++].delta;
      winding[row * width + column] = value;
    }
  }
  return winding;
}

export function largestInteriorHole(actual: Int32Array, expected: Int32Array, width: number): number {
  const visited = new Uint8Array(actual.length);
  let largest = 0;
  for (let i = 0; i < actual.length; i++) {
    if (visited[i] || actual[i]) continue;
    let isHole = true;
    const pending = [i];
    visited[i] = 1;
    for (let j = 0; j < pending.length; j++) {
      const pixel = pending[j];
      if (!expected[pixel]) isHole = false;
      const column = pixel % width;
      for (const neighbor of [column > 0 ? pixel - 1 : -1, column < width - 1 ? pixel + 1 : -1, pixel - width, pixel + width]) {
        if (neighbor < 0 || neighbor >= actual.length || visited[neighbor] || actual[neighbor]) continue;
        visited[neighbor] = 1;
        pending.push(neighbor);
      }
    }
    if (isHole) largest = Math.max(largest, pending.length);
  }
  return largest;
}
