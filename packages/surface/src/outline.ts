import type { InkPoint, Position, Stroke } from "./model.ts";

export type StrokeOutline = readonly (readonly Position[])[];

export type StrokeOutlineOptions = {
  /** Maximum arc deviation in ink units, from 0.0001 up. Defaults to 0.0125. */
  tolerance?: number;
};

type Tangents = { axis: number; angle: number; length: number };

const TURN = 2 * Math.PI;

function tangents(a: InkPoint, b: InkPoint): Tangents | undefined {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const distance = Math.hypot(dx, dy);
  const difference = (a.w - b.w) / 2;
  if (Math.abs(difference) >= distance) return;
  return {
    axis: Math.atan2(dy, dx),
    angle: Math.acos(difference / distance),
    length: Math.sqrt((distance - difference) * (distance + difference)),
  };
}

function circlePoint(point: InkPoint, angle: number, radius = point.w / 2): Position {
  return { x: point.x + radius * Math.cos(angle), y: point.y + radius * Math.sin(angle) };
}

function appendArc(path: Position[], point: InkPoint, start: number, end: number, tolerance: number): void {
  path.push(circlePoint(point, start));
  if (start === end) return;
  // All arcs at a sample share a grid. The sagitta of a chord of angle d is
  // 2r sin²(d/4). Round up to whole quadrants to include the cardinal points.
  const quadrantSteps = Math.max(1, Math.ceil(Math.PI / (8 * Math.asin(Math.sqrt(Math.min(1, tolerance / point.w))))));
  const step = Math.PI / (2 * quadrantSteps);
  if (start < end) {
    for (let index = Math.floor(start / step) + 1; index * step < end; index++) path.push(circlePoint(point, index * step));
  } else {
    for (let index = Math.ceil(start / step) - 1; index * step > end; index--) path.push(circlePoint(point, index * step));
  }
  path.push(circlePoint(point, end));
}

function disk(point: InkPoint, tolerance: number): Position[] {
  const ring: Position[] = [];
  appendArc(ring, point, 0, TURN, tolerance);
  ring[ring.length - 1] = ring[0];
  return ring;
}

function appendJoin(lower: Position[], upper: Position[], point: InkPoint, incoming: Tangents, outgoing: Tangents, tolerance: number): boolean {
  const angleChange = outgoing.axis - incoming.axis;
  const turn = angleChange > Math.PI ? angleChange - TURN : angleChange < -Math.PI ? angleChange + TURN : angleChange;
  const lowerIn = -incoming.angle;
  const lowerOut = turn - outgoing.angle;
  const upperIn = incoming.angle;
  const upperOut = turn + outgoing.angle;
  const lowerSweep = lowerOut - lowerIn;
  const upperSweep = upperIn - upperOut;

  // Keep the two transitions in disjoint angular intervals, each shorter than
  // a half turn. The uncovered arcs can then use just their own contact points.
  if (
    Math.abs(lowerSweep) >= Math.PI ||
    Math.abs(upperSweep) >= Math.PI ||
    Math.max(lowerIn, lowerOut) > Math.min(upperIn, upperOut) ||
    Math.max(upperIn, upperOut) > Math.min(lowerIn, lowerOut) + TURN
  ) {
    return false;
  }

  const radius = point.w / 2;
  const tangentLength = Math.min(incoming.length, outgoing.length);
  const innerSweep = Math.min(0, lowerSweep, upperSweep);
  if (radius * Math.tan(-innerSweep / 2) > tangentLength) return false;

  // Replacing the two caps subtracts the shared disk and any inner wedges.
  // Each wedge is in both capsules: its tip lies on both finite tangents.
  // At any pixel, adjacent covering capsules form runs. Subtracting at most
  // one per adjacent pair leaves positive winding even when the path crosses.
  const axis = incoming.axis;
  if (lowerSweep < 0) lower.push(circlePoint(point, axis + (lowerIn + lowerOut) / 2, radius / Math.cos(lowerSweep / 2)));
  else appendArc(lower, point, axis + lowerIn, axis + lowerOut, tolerance);
  if (upperSweep < 0) upper.push(circlePoint(point, axis + (upperIn + upperOut) / 2, radius / Math.cos(upperSweep / 2)));
  else appendArc(upper, point, axis + upperIn, axis + upperOut, tolerance);
  return true;
}

export function strokeToOutline(stroke: Stroke, options?: StrokeOutlineOptions): StrokeOutline {
  const tolerance = options?.tolerance ?? 0.0125;
  if (!Number.isFinite(tolerance) || tolerance < 0.0001) throw new RangeError("Invalid outline tolerance");
  const { points } = stroke;
  if (points.length === 0) return [];
  let previous = points[0];
  let incoming: Tangents | undefined;
  let coveredByPreviousDisk = false;
  let lower: Position[] = [];
  let upper: Position[] = [];
  const rings: Position[][] = [];

  function finishRun(end: InkPoint, segment: Tangents): void {
    appendArc(lower, end, segment.axis - segment.angle, segment.axis + segment.angle, tolerance);
    for (let index = upper.length - 1; index >= 0; index--) lower.push(upper[index]);
    lower.push(lower[0]);
    rings.push(lower);
    lower = [];
    upper = [];
  }

  for (let index = 1; index < points.length; index++) {
    const point = points[index];
    if (point.x === previous.x && point.y === previous.y && point.w === previous.w) continue;
    const outgoing = tangents(previous, point);
    if (!outgoing || !incoming || !appendJoin(lower, upper, previous, incoming, outgoing, tolerance)) {
      if (incoming) finishRun(previous, incoming);
      if (outgoing) appendArc(lower, previous, outgoing.axis + outgoing.angle, outgoing.axis - outgoing.angle + TURN, tolerance);
      else if (!incoming && !coveredByPreviousDisk && previous.w > point.w) rings.push(disk(previous, tolerance));
    }
    // A contained sweep adds only its larger endpoint disk. Emit it once
    // unless an adjacent capsule or an even larger disk already covers it.
    coveredByPreviousDisk = !outgoing && previous.w > point.w;
    incoming = outgoing;
    previous = point;
  }
  if (incoming) finishRun(previous, incoming);
  else if (!coveredByPreviousDisk) rings.push(disk(previous, tolerance));
  return rings;
}

function svgCoordinate(value: number): string {
  return String(Math.round(value * 10_000) / 10_000);
}

export function outlineToSvgPath(outline: StrokeOutline): string {
  return outline
    .map((polygon) => {
      const first = polygon[0];
      if (!first) return "";
      let path = `M${svgCoordinate(first.x)} ${svgCoordinate(first.y)}`;
      for (let index = 1; index < polygon.length - 1; index++) {
        const { x, y } = polygon[index];
        path += `L${svgCoordinate(x)} ${svgCoordinate(y)}`;
      }
      return `${path}Z`;
    })
    .join("");
}
