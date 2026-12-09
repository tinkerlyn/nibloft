import { bytesToBase64, encodeStroke, PALETTE, simplifyPoints, STROKE_LIMITS, type InkPoint, type Stroke, type StrokeColor } from "@nibloft/surface";
import type { StrokePayload } from "../types";

/**
 * From pointer samples to a stored stroke (docs/INK_FORMAT.md): positions in ink units, an observed width per point,
 * time offsets, and force and tilt when the device reports them. Pure functions, tested in test/surface.test.ts.
 */

/** One pointer sample, already in ink units. */
export interface InkSample {
  x: number;
  y: number;
  /** Pointer Events pressure, 0..1. Absent for devices without pressure (mouse, most touch screens). */
  pressure?: number;
  /** Event time in milliseconds (any origin: only differences are kept). */
  t: number;
  /** Radians, as Pointer Events' altitudeAngle and azimuthAngle (0 along +x, growing towards +y). */
  altitude?: number;
  azimuth?: number;
}

export interface StrokeStyle {
  ink: "pen" | "highlighter";
  color: StrokeColor;
  /** Nominal width in ink units. */
  width: number;
  /** Whether the width follows pressure: a pen with a pressure-sensing device. */
  pressure: boolean;
  /** A light taper at speed, for a mouse (off unless asked). */
  speedTaper?: boolean;
}

/** The width at the lightest touch and how much pressure adds, as fractions of the nominal width. */
export const PRESSURE_MIN = 0.45;
export const PRESSURE_RANGE = 1.1;

/**
 * The observed width of a point drawn at a pressure: nominal × (0.45 + 1.1 × pressure). A pressure of 0.5, which a
 * pen reports for an ordinary touch and the Pointer Events spec gives every pressed mouse, is exactly the nominal
 * width; the lightest touch is under half of it and the hardest about one and a half times. Linear on purpose: the
 * pen's own driver already shapes its pressure curve, and a second curve here would make the iPad's strokes (whose
 * widths come from PencilKit) and the web's differ more.
 */
export function pressureWidth(nominal: number, pressure: number | undefined): number {
  if (pressure === undefined || !Number.isFinite(pressure)) return nominal;
  const p = Math.min(1, Math.max(0, pressure));
  return nominal * (PRESSURE_MIN + PRESSURE_RANGE * p);
}

/** Pointer Events tilt (degrees, −90..90 on each axis) as altitude and azimuth, for browsers without the angles. */
export function tiltToAngles(tiltX: number, tiltY: number): { altitude: number; azimuth: number } {
  if (!tiltX && !tiltY) return { altitude: Math.PI / 2, azimuth: 0 };
  const tx = Math.tan((tiltX * Math.PI) / 180);
  const ty = Math.tan((tiltY * Math.PI) / 180);
  const azimuth = Math.atan2(ty, tx);
  return { altitude: Math.atan(1 / Math.hypot(tx, ty)), azimuth: azimuth < 0 ? azimuth + 2 * Math.PI : azimuth };
}

const HALF_PI = Math.PI / 2;
const TURN = 2 * Math.PI;
const byte = (value: number, maximum: number) => Math.round((Math.max(0, Math.min(maximum, value)) / maximum) * 255);

/**
 * Points whose width differs from the straight interpolation between their kept neighbours by more than this
 * (fraction of the width, and at least a tenth of a unit) are kept even on a straight run: RDP alone, being spatial,
 * would flatten a press made while drawing a straight line.
 */
const WIDTH_KEEP = 0.12;

function keepWidthChanges(all: readonly InkPoint[], kept: readonly InkPoint[]): InkPoint[] {
  const index = new Map(all.map((p, i) => [p, i]));
  const keep = new Uint8Array(all.length);
  for (const p of kept) keep[index.get(p)!] = 1;
  const pending: [number, number, number][] = [];
  const maxDepth = 2 * Math.ceil(Math.log2(all.length));
  let previous = -1;
  for (let i = 0; i < all.length; i++) {
    if (!keep[i]) continue;
    if (previous >= 0 && i - previous > 1) pending.push([previous, i, 0]);
    previous = i;
  }
  while (pending.length) {
    const [a, b, depth] = pending.pop()!;
    const pa = all[a]!;
    const pb = all[b]!;
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const lengthSquared = dx * dx + dy * dy;
    let worst = -1;
    let worstAt = -1;
    for (let i = a + 1; i < b; i++) {
      const p = all[i]!;
      const progress = lengthSquared ? Math.max(0, Math.min(1, ((p.x - pa.x) * dx + (p.y - pa.y) * dy) / lengthSquared)) : (i - a) / (b - a);
      const expected = pa.w + (pb.w - pa.w) * progress;
      const off = Math.abs(p.w - expected) - Math.max(0.1, WIDTH_KEEP * expected);
      if (off > worst) {
        worst = off;
        worstAt = i;
      }
    }
    if (worst > 0) {
      const split = depth < maxDepth ? worstAt : Math.floor((a + b) / 2);
      keep[split] = 1;
      if (split - a > 1) pending.push([a, split, depth + 1]);
      if (b - split > 1) pending.push([split, b, depth + 1]);
    }
  }
  return all.filter((_, i) => keep[i]);
}

/** The simplification tolerance for strokes written at a zoom: a third of a screen pixel, within sane limits. */
export const simplifyTolerance = (cssPixelsPerUnit: number) => Math.min(0.5, Math.max(0.03, 0.33 / cssPixelsPerUnit));

/**
 * A finished stroke from its samples: one point per distinct position (the first and the last always kept, so that a
 * dot or a short tick registers), simplified with `simplifyPoints` while keeping meaningful width changes, with times
 * as offsets from the first sample, and force and tilt channels only when every sample has them.
 */
export function finishStroke(samples: readonly InkSample[], style: StrokeStyle, options: { tolerance: number; t0?: number }): Stroke | null {
  if (!Object.hasOwn(PALETTE, style.color) && !/^#[0-9a-f]{8}$/i.test(style.color)) return null;
  const first = samples.find((s) => Number.isFinite(s.t));
  const wallTime = options.t0 ?? Date.now();
  const t0 = Number.isFinite(wallTime) ? Math.min(STROKE_LIMITS.timestamp, Math.max(0, Math.round(wallTime))) : Date.now();
  const maxDt = Math.min(STROKE_LIMITS.uint32, STROKE_LIMITS.timestamp - t0);
  const width = Number.isFinite(style.width) ? Math.max(0.05, Math.min(STROKE_LIMITS.width, style.width)) : 0.05;
  const usePressure = style.pressure && samples.every((s) => Number.isFinite(s.pressure)) && samples.some((s) => s.pressure! > 0);
  const useTilt =
    style.ink !== "highlighter" &&
    samples.every((s) => Number.isFinite(s.altitude) && Number.isFinite(s.azimuth)) &&
    samples.some((s) => s.altitude! < HALF_PI - 1e-3);
  const limit = STROKE_LIMITS.coordinate;
  const points: InkPoint[] = [];
  let pressure: number | undefined;
  let lastDt = 0;
  let prev: InkSample | undefined;
  for (const s of samples) {
    if (!Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
    // A light low-pass on pressure: pens report it in steps, which would show as ripples along the edge.
    if (usePressure) {
      const samplePressure = Math.min(1, Math.max(0, s.pressure!));
      pressure = pressure === undefined ? samplePressure : pressure * 0.4 + samplePressure * 0.6;
    }
    let w = usePressure ? pressureWidth(width, pressure) : width;
    const dt = first && Number.isFinite(s.t) ? Math.max(lastDt, Math.min(maxDt, Math.round(s.t - first.t))) : lastDt;
    const x = Math.max(-limit, Math.min(limit, s.x));
    const y = Math.max(-limit, Math.min(limit, s.y));
    if (style.speedTaper && prev) {
      const speed = Math.hypot(x - prev.x, y - prev.y) / Math.max(1, dt - lastDt);
      w *= Math.max(0.6, 1 - speed * 0.25);
    }
    prev = { x, y, t: dt };
    lastDt = dt;
    const point: InkPoint = {
      x,
      y,
      w: Math.max(0.05, Math.min(STROKE_LIMITS.width, w)),
      dt,
    };
    if (usePressure) point.force = byte(s.pressure!, 1);
    if (useTilt) {
      point.altitude = byte(s.altitude!, HALF_PI);
      const wrapped = ((s.azimuth! % TURN) + TURN) % TURN;
      point.azimuth = Math.round((wrapped / TURN) * 256) % 256;
    }
    const last = points[points.length - 1];
    // Same place as the previous sample (a pen held still, a coalesced duplicate): one point, the widest.
    if (last && Math.abs(last.x - point.x) < 0.05 && Math.abs(last.y - point.y) < 0.05) {
      if (point.w > last.w) points[points.length - 1] = { ...point, x: last.x, y: last.y, dt: last.dt };
      continue;
    }
    points.push(point);
  }
  if (!points.length) return null;
  const simplified = points.length > 2 && options.tolerance !== 0 ? keepWidthChanges(points, simplifyPoints(points, options.tolerance)) : points;
  // Spread the available samples over the full gesture, including both endpoints. Even at 19 bytes per point
  // plus the v1 header, the point limit fits in the codec's byte limit.
  const count = STROKE_LIMITS.points;
  const retained =
    simplified.length <= count ? simplified : Array.from({ length: count }, (_, i) => simplified[Math.round((i * (simplified.length - 1)) / (count - 1))]!);
  return {
    ink: style.ink,
    color: style.color,
    width,
    blend: style.ink === "highlighter" ? "multiply" : "normal",
    t0,
    points: retained,
  };
}

/** The payload of a stroke item: its packed bytes in standard base64, and a transform if it has one. */
export function strokePayload(stroke: Stroke, transform?: StrokePayload["transform"]): StrokePayload {
  const payload: StrokePayload = { data: bytesToBase64(encodeStroke(stroke)) };
  if (transform) payload.transform = transform;
  return payload;
}
