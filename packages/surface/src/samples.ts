import { STROKE_LIMITS, roundMagnitude, type InkPoint, type Position } from "./model.ts";

export type PencilSample = Position & {
  width: number;
  force?: number;
  altitude?: number;
  azimuth?: number;
  timeOffset?: number;
};

const HALF_PI = Math.PI / 2;
const TURN = 2 * Math.PI;

function finite(value: number, field: string): number {
  if (!Number.isFinite(value)) throw new RangeError(`Invalid sample ${field}`);
  return value;
}

function scaleFor(pageWidth: number): number {
  const scale = 1000 / finite(pageWidth, "page width");
  if (scale <= 0 || !Number.isFinite(scale)) throw new RangeError("Invalid sample page width");
  return scale;
}

function channel(value: number, maximum: number): number {
  return roundMagnitude((Math.max(0, Math.min(maximum, value)) / maximum) * 255);
}

export function samplesToPoints(samples: readonly PencilSample[], pageWidth: number): InkPoint[] {
  const scale = scaleFor(pageWidth);
  const fields = ["force", "altitude", "azimuth"] as const;
  const first = samples[0];
  let dt = 0;
  let previousOffset = 0;
  return samples.map((sample) => {
    for (const field of fields) {
      if ((sample[field] !== undefined) !== (first[field] !== undefined)) throw new RangeError(`Inconsistent sample ${field} channel`);
    }
    if (sample.timeOffset !== undefined) {
      const offset = finite(sample.timeOffset, "time offset");
      dt = roundMagnitude(offset * 1000);
      if (offset < previousOffset || dt > STROKE_LIMITS.uint32) throw new RangeError("Invalid sample time offset");
      previousOffset = offset;
    }
    const point: InkPoint = {
      x: finite(sample.x * scale, "x"),
      y: finite(sample.y * scale, "y"),
      w: finite(sample.width * scale, "width"),
      dt,
    };
    if (point.w <= 0) throw new RangeError("Invalid sample width");
    if (sample.force !== undefined) point.force = channel(finite(sample.force, "force"), 1);
    if (sample.altitude !== undefined) point.altitude = channel(finite(sample.altitude, "altitude"), HALF_PI);
    if (sample.azimuth !== undefined) {
      const remainder = finite(sample.azimuth, "azimuth") % TURN;
      const wrapped = remainder < 0 ? remainder + TURN : remainder;
      point.azimuth = roundMagnitude((wrapped / TURN) * 256) % 256;
    }
    return point;
  });
}

export function pointsToSamples(points: readonly InkPoint[], pageWidth: number): PencilSample[] {
  scaleFor(pageWidth);
  const scale = pageWidth / 1000;
  return points.map(({ x, y, w, dt, force, altitude, azimuth }) => {
    const sample: PencilSample = {
      x: finite(x * scale, "x"),
      y: finite(y * scale, "y"),
      width: finite(w * scale, "width"),
      timeOffset: dt / 1000,
    };
    if (force !== undefined) sample.force = force / 255;
    if (altitude !== undefined) sample.altitude = (altitude / 255) * HALF_PI;
    if (azimuth !== undefined) sample.azimuth = (azimuth / 256) * TURN;
    return sample;
  });
}
