import { roundMagnitude, type Bounds, type Circle, type InkPoint, type Position, type Stroke } from "./model.ts";

type Range = [start: number, end: number];

// Solve |p + t*d|² <= (radius + t*change)² on the specified interval.
function appendContact(ranges: Range[], lo: number, hi: number, x: number, y: number, dx: number, dy: number, radius: number, change: number): void {
  const a = dx * dx + dy * dy - change * change;
  const halfB = x * dx + y * dy - radius * change;
  const c = x * x + y * y - radius * radius;
  const append = (start: number, end: number) => {
    start = Math.max(start, lo);
    end = Math.min(end, hi);
    if (start <= end) ranges.push([start, end]);
  };
  if (a === 0) {
    if (halfB > 0) append(lo, -c / (2 * halfB));
    else if (halfB < 0) append(-c / (2 * halfB), hi);
    else if (c <= 0) append(lo, hi);
    return;
  }

  // This form of the discriminant avoids subtracting two large squared distances for long segments.
  const length = Math.hypot(radius * dx - change * x, radius * dy - change * y);
  const cross = Math.abs(x * dy - y * dx);
  const discriminant = (length - cross) * (length + cross);
  if (discriminant < 0) {
    if (a < 0) append(lo, hi);
    return;
  }
  const q = -halfB - (halfB < 0 ? -1 : 1) * Math.sqrt(discriminant);
  const first = q / a;
  const second = q === 0 ? first : c / q;
  const lower = Math.min(first, second);
  const upper = Math.max(first, second);
  if (a > 0) append(lower, upper);
  else {
    append(lo, lower);
    append(upper, hi);
  }
}

// Return source-segment parameters swept by the target segment's circle.
function contactRanges(a: InkPoint, b: InkPoint, c: Position, d: Position, eraserRadius: number): Range[] {
  const radius = eraserRadius + a.w / 2;
  const change = (b.w - a.w) / 2;
  const pad = eraserRadius + Math.max(a.w, b.w) / 2;
  if (
    Math.min(a.x, b.x) - pad > Math.max(c.x, d.x) ||
    Math.max(a.x, b.x) + pad < Math.min(c.x, d.x) ||
    Math.min(a.y, b.y) - pad > Math.max(c.y, d.y) ||
    Math.max(a.y, b.y) + pad < Math.min(c.y, d.y)
  ) {
    return [];
  }
  const x = a.x - c.x;
  const y = a.y - c.y;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(d.x - c.x, d.y - c.y);
  const ranges: Range[] = [];
  if (length === 0) {
    appendContact(ranges, 0, 1, x, y, dx, dy, radius, change);
    return ranges;
  }
  const ux = (d.x - c.x) / length;
  const uy = (d.y - c.y) / length;
  const along = x * ux + y * uy;
  const velocity = dx * ux + dy * uy;
  const cuts = [0, 1];
  if (velocity !== 0) {
    for (const edge of [0, length]) {
      const t = (edge - along) / velocity;
      if (t > 0 && t < 1) cuts.push(t);
    }
    cuts.sort((first, second) => first - second);
  }
  for (let index = 1; index < cuts.length; index++) {
    const lo = cuts[index - 1];
    const hi = cuts[index];
    const projection = along + ((lo + hi) / 2) * velocity;
    if (projection < 0) appendContact(ranges, lo, hi, x, y, dx, dy, radius, change);
    else if (projection > length) appendContact(ranges, lo, hi, a.x - d.x, a.y - d.y, dx, dy, radius, change);
    else appendContact(ranges, lo, hi, x * uy - y * ux, 0, dx * uy - dy * ux, 0, radius, change);
  }
  return ranges;
}

function hitsSegment(stroke: Stroke, start: Position, end: Position, radius: number): boolean {
  const dot = stroke.points.length === 1;
  let previous: InkPoint | undefined;
  for (const point of stroke.points) {
    if ((previous || dot) && contactRanges(previous ?? point, point, start, end, radius).length > 0) return true;
    previous = point;
  }
  return false;
}

function checkRadius(radius: number): void {
  if (!Number.isFinite(radius) || radius < 0) throw new RangeError("Invalid circle radius");
}

export function strokeHitsCircle(stroke: Stroke, circle: Circle): boolean {
  checkRadius(circle.radius);
  return hitsSegment(stroke, circle, circle, circle.radius);
}

export function strokeIntersectsRect(stroke: Stroke, rect: Bounds): boolean {
  const { minX, minY, maxX, maxY } = rect;
  if (![minX, minY, maxX, maxY].every(Number.isFinite) || minX > maxX || minY > maxY) throw new RangeError("Invalid rectangle");
  const point = stroke.points[0];
  if (!point) return false;
  if (point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY) return true;
  const topLeft = { x: minX, y: minY };
  const topRight = { x: maxX, y: minY };
  const bottomLeft = { x: minX, y: maxY };
  const bottomRight = { x: maxX, y: maxY };
  return (
    hitsSegment(stroke, topLeft, topRight, 0) ||
    hitsSegment(stroke, topRight, bottomRight, 0) ||
    hitsSegment(stroke, bottomRight, bottomLeft, 0) ||
    hitsSegment(stroke, bottomLeft, topLeft, 0)
  );
}

function pointAt(a: InkPoint, b: InkPoint, t: number): InkPoint {
  if (t === 0) return a;
  if (t === 1) return b;
  const lerp = (start: number, end: number) => start + (end - start) * t;
  const point: InkPoint = { x: lerp(a.x, b.x), y: lerp(a.y, b.y), w: lerp(a.w, b.w), dt: roundMagnitude(lerp(a.dt, b.dt)) };
  if (a.force !== undefined && b.force !== undefined) point.force = roundMagnitude(lerp(a.force, b.force));
  if (a.altitude !== undefined && b.altitude !== undefined) point.altitude = roundMagnitude(lerp(a.altitude, b.altitude));
  if (a.azimuth !== undefined && b.azimuth !== undefined) {
    const delta = ((b.azimuth - a.azimuth + 384) % 256) - 128;
    point.azimuth = roundMagnitude(a.azimuth + delta * t + 256) % 256;
  }
  return point;
}

export function splitStroke(stroke: Stroke, eraserPath: readonly Position[], radius: number): Stroke[] {
  checkRadius(radius);
  if (eraserPath.length === 0) return [stroke];
  const { points } = stroke;
  const eraserSegments: [Position, Position][] = [];
  for (let index = 0; index < Math.max(1, eraserPath.length - 1); index++) {
    const start = eraserPath[index];
    const end = eraserPath[index + 1] ?? start;
    eraserSegments.push([start, end]);
  }
  if (points.length === 1) {
    return eraserSegments.some(([start, end]) => hitsSegment(stroke, start, end, radius)) ? [] : [stroke];
  }

  const children: Stroke[] = [];
  let current: InkPoint[] = [];
  let erased = false;
  function finish() {
    if (current.length === 0) return;
    const offset = current[0].dt;
    children.push({ ...stroke, t0: stroke.t0 + offset, points: current.map((point) => ({ ...point, dt: point.dt - offset })) });
    current = [];
  }

  for (let index = 1; index < points.length; index++) {
    const a = points[index - 1];
    const b = points[index];
    const contacts: Range[] = [];
    for (const [start, end] of eraserSegments) {
      for (const range of contactRanges(a, b, start, end, radius)) {
        if (range[0] < range[1]) contacts.push(range);
      }
    }
    contacts.sort((first, second) => first[0] - second[0] || first[1] - second[1]);
    let cursor = 0;
    for (const [start, end] of contacts) {
      if (start > cursor) {
        if (current.length === 0) current.push(pointAt(a, b, cursor));
        current.push(pointAt(a, b, start));
      }
      finish();
      erased = true;
      cursor = Math.max(cursor, end);
    }
    if (cursor < 1) {
      if (current.length === 0) current.push(pointAt(a, b, cursor));
      current.push(b);
    }
  }
  if (!erased) return [stroke];
  finish();
  return children;
}
