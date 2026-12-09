import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  decodeStroke,
  encodeStroke,
  outlineToSvgPath,
  simplifyPoints,
  splitStroke,
  strokeBounds,
  strokeHitsCircle,
  strokeToOutline,
  validateStrokeBytes,
  type InkPoint,
  type Position,
  type Stroke,
} from "../src/index";
import { roundMagnitude } from "../src/model";

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
const dot: Stroke = { ink: "pen", color: "default", width: 2, t0: 0, blend: "normal", points: [{ x: 0, y: 0, w: 2, dt: 0 }] };

function stroke(points: InkPoint[]): Stroke {
  return { ...dot, t0: 1_800_000_000_000, points };
}

describe("rounding and quantization", () => {
  it("rounds exact halves away from zero without depending on the engine's Math.round", () => {
    expect(roundMagnitude(0.5)).toBe(1);
    expect(roundMagnitude(-0.5)).toBe(-1);
    expect(roundMagnitude(2.5)).toBe(3);
    expect(roundMagnitude(-2.5)).toBe(-3);
    // The largest double below one half is not a tie. A naive floor(x + 0.5) rounds it up.
    expect(roundMagnitude(0.49999999999999994)).toBe(0);
    expect(roundMagnitude(-0.49999999999999994)).toBeCloseTo(0);
    expect(roundMagnitude(4503599627370497)).toBe(4503599627370497);
    expect(roundMagnitude(-4503599627370497)).toBe(-4503599627370497);
    expect(roundMagnitude(1_000_000.4999999999)).toBe(1_000_000);
  });

  it("never accumulates quantization error along a long delta-coded stroke", () => {
    // 0.0333 is not a multiple of a tick, so per-delta rounding would drift by about 0.03 units per point.
    const points = Array.from({ length: 20_000 }, (_, index) => ({ x: index * 0.0333, y: -index * 0.0071, w: 2, dt: index }));
    const result = decodeStroke(encodeStroke(stroke(points)));
    if (!result.ok) throw new Error(JSON.stringify(result));
    let worst = 0;
    for (const [index, point] of result.stroke.points.entries()) {
      worst = Math.max(worst, Math.abs(point.x - points[index].x), Math.abs(point.y - points[index].y));
    }
    expect(worst).toBeLessThanOrEqual(0.050000001);
  });

  it("reports a count beyond 2^53 as a point count error, as the specification says", () => {
    // Eight-group varint for 2^53 in the count field.
    const bytes = fromHex("4e49014000012800808080808080801000");
    const result = decodeStroke(bytes);
    expect(result).toEqual({ ok: false, error: { code: "point_count", offset: 8 } });
    expect(validateStrokeBytes(bytes)).toEqual(result);
    expect(strokeBounds(bytes)).toEqual(result);
  });

  it("keeps negative zero and signed-zero rounding out of the bytes", () => {
    const negative = encodeStroke({ ...dot, t0: -0, points: [{ x: -0.04, y: -0, w: 2, dt: -0, force: -0 } as InkPoint] });
    expect(negative).toEqual(encodeStroke({ ...dot, points: [{ x: 0, y: 0, w: 2, dt: 0, force: 0 }] }));
  });
});

describe("text and transport edge cases", () => {
  it("round-trips astral and combining ink names and rejects lone surrogates", () => {
    for (const ink of ["𝒜😀", "é", "\u0000", "A".repeat(64), "😀".repeat(16)]) {
      const result = decodeStroke(encodeStroke({ ...dot, ink }));
      expect(result).toEqual({ ok: true, stroke: { ...dot, ink } });
    }
    for (const ink of ["\udc00", "a\ud83d", "\ud83dx", "\ude00\ud83d"]) expect(() => encodeStroke({ ...dot, ink })).toThrow(RangeError);
    // Invalid sequences in the byte stream: lone continuation, truncated four-byte form, 0xc0 and 0xf5 leads, CESU-8 surrogate pair.
    for (const name of ["80", "f09f98", "c080", "f5808080", "eda080edb080", "ed9fc0"]) {
      const bytes = fromHex(`4e490140ff${(name.length / 2).toString(16).padStart(2, "0")}${name}`);
      const result = decodeStroke(bytes);
      expect(result.ok).toBe(false);
    }
  });

  it("rejects whitespace, URL-safe digits, astral characters and misplaced padding in base64", () => {
    for (const bad of ["Zm9v\n", " Zm9v", "Zm 9v", "Zm9v\r\n", "Zm-_", "Zm9💥", "Zg==\n", "Zg=A", "=Zg=", "Z===", "Zm9=Zm9v"]) {
      expect(base64ToBytes(bad), JSON.stringify(bad)).toBeNull();
    }
    // @ts-expect-error runtime guard for untrusted values
    expect(base64ToBytes(undefined)).toBeNull();
    for (let length = 0; length < 40; length++) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + length * 11) & 255);
      expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
      expect(bytesToBase64(bytes)).toBe(btoa(String.fromCharCode(...bytes)));
    }
  });
});

function winding(rings: readonly (readonly Position[])[], x: number, y: number): number {
  let total = 0;
  for (const ring of rings) {
    for (let index = 1; index < ring.length; index++) {
      const a = ring[index - 1];
      const b = ring[index];
      if (a.y <= y) {
        if (b.y > y && (b.x - a.x) * (y - a.y) - (x - a.x) * (b.y - a.y) > 0) total++;
      } else if (b.y <= y && (b.x - a.x) * (y - a.y) - (x - a.x) * (b.y - a.y) < 0) total--;
    }
  }
  return total;
}

describe("outline fidelity", () => {
  const turning = stroke([
    { x: 0, y: 0, w: 2, dt: 0 },
    { x: 30, y: 0, w: 10, dt: 1 },
    { x: 30.2, y: 0.1, w: 10, dt: 2 },
    { x: 0, y: 1, w: 3, dt: 3 },
    { x: 15, y: 25, w: 6, dt: 4 },
  ]);

  it("covers the observed disk at every sample and nothing farther than the swept radius", () => {
    const outline = strokeToOutline(turning);
    for (const { x, y, w } of turning.points) {
      expect(winding(outline, x, y)).not.toBe(0);
      // Just inside the disk, in every direction.
      for (let step = 0; step < 16; step++) {
        const angle = (step * Math.PI) / 8;
        expect(winding(outline, x + Math.cos(angle) * w * 0.4, y + Math.sin(angle) * w * 0.4)).not.toBe(0);
      }
    }
    const bounds = strokeBounds(turning);
    expect(winding(outline, bounds.minX - 0.5, 0)).toBe(0);
    expect(winding(outline, bounds.maxX + 0.5, 0)).toBe(0);
    expect(winding(outline, 15, 12)).toBe(0);
    // Overlaps never wind to zero or reverse, so a single nonzero fill cannot punch holes at joins.
    for (let y = -6; y <= 31; y += 0.5) for (let x = -6; x <= 36; x += 0.5) expect(winding(outline, x, y)).toBeGreaterThanOrEqual(0);
  });

  it("keeps the output bounded for a maximum-length stroke", () => {
    const points = Array.from({ length: 20_000 }, (_, index) => ({ x: index * 0.05, y: Math.sin(index * 0.01) * 50, w: 2 + Math.sin(index * 0.1), dt: index }));
    const outline = strokeToOutline(stroke(points));
    const vertices = outline.reduce((sum, ring) => sum + ring.length, 0);
    expect(vertices).toBeLessThan(6 * points.length);
    expect(outlineToSvgPath(outline).length).toBeLessThan(2 * 1024 * 1024);
  });
});

it("bounds simplification work when RDP repeatedly splits near an endpoint", () => {
  let reads = 0;
  const points = Array.from({ length: 8_000 }, (_, i) => ({
    get x() {
      reads++;
      return i;
    },
    y: i % 2,
  }));
  expect(simplifyPoints(points, 0.25)).toHaveLength(points.length);
  expect(reads).toBeLessThan(160 * points.length);
});

describe("erasing edge cases", () => {
  const line = stroke([
    { x: 0, y: 0, w: 2, dt: 0, force: 0 },
    { x: 100, y: 0, w: 10, dt: 100, force: 200 },
  ]);

  it("leaves the stroke untouched when the eraser only grazes it or ends right at the cap", () => {
    // The eraser circle is exactly tangent to the round cap of the first sample.
    expect(splitStroke(line, [{ x: -3, y: 0 }], 2)[0]).toBe(line);
    expect(splitStroke(line, [{ x: 50, y: 10 }], 1)[0]).toBe(line);
  });

  it("trims an endpoint, interpolating width, force and time at the new end", () => {
    const [rest, ...extra] = splitStroke(line, [{ x: 0, y: 0 }], 4);
    expect(extra).toHaveLength(0);
    const first = rest.points[0];
    // The child starts at dt 0 and inherits the absolute time of its first sample through t0.
    expect(first.dt).toBe(0);
    expect(rest.t0 - line.t0).toBe(Math.round(first.x));
    expect(first.w).toBeCloseTo(2 + (8 * first.x) / 100, 9);
    expect(first.force).toBe(Math.round((200 * first.x) / 100));
    // The new cap is tangent to the eraser, so no ink remains under it.
    expect(Math.hypot(first.x, first.y) - first.w / 2).toBeGreaterThanOrEqual(4 - 1e-9);
    expect(rest.points.at(-1)).toEqual({ ...line.points[1], dt: 100 - (rest.t0 - line.t0) });
  });

  it("splits a hairpin crossed on both legs into three source-ordered pieces, whichever way the eraser moves", () => {
    const hairpin = stroke([
      { x: 0, y: 0, w: 2, dt: 0 },
      { x: 40, y: 0, w: 2, dt: 40 },
      { x: 40, y: 10, w: 2, dt: 50 },
      { x: 0, y: 10, w: 2, dt: 60 },
    ]);
    const path = [
      { x: 20, y: -5 },
      { x: 20, y: 15 },
    ];
    const pieces = splitStroke(hairpin, path, 1);
    expect(pieces).toHaveLength(3);
    // Absolute sample times never go backwards from one piece to the next.
    for (let index = 1; index < pieces.length; index++) {
      expect(pieces[index].t0).toBeGreaterThanOrEqual(pieces[index - 1].t0 + pieces[index - 1].points.at(-1)!.dt);
    }
    expect(pieces[1].points.map(({ x, y }) => [Math.round(x), Math.round(y)])).toEqual([
      [22, 0],
      [40, 0],
      [40, 10],
      [22, 10],
    ]);
    expect(splitStroke(hairpin, [path[1], path[0]], 1)).toEqual(pieces);
    // Passing between the legs without reaching either footprint removes nothing.
    expect(splitStroke(hairpin, [{ x: 20, y: 5 }], 3.5)[0]).toBe(hairpin);
    const all = splitStroke(
      hairpin,
      [
        { x: 10, y: -5 },
        { x: 10, y: 15 },
        { x: 30, y: 15 },
        { x: 30, y: -5 },
      ],
      1,
    );
    expect(all.length).toBeGreaterThanOrEqual(2);
    for (const piece of all) {
      for (let index = 1; index < piece.points.length; index++) expect(piece.points[index].dt).toBeGreaterThanOrEqual(piece.points[index - 1].dt);
      expect(decodeStroke(encodeStroke(piece)).ok).toBe(true);
    }
  });

  it("removes coincident samples cleanly and returns [] when the eraser covers everything", () => {
    const stalled = stroke([
      { x: 5, y: 5, w: 4, dt: 0 },
      { x: 5, y: 5, w: 4, dt: 5 },
      { x: 5, y: 5, w: 4, dt: 9 },
      { x: 20, y: 5, w: 4, dt: 20 },
    ]);
    expect(splitStroke(stalled, [{ x: 12, y: 5 }], 100)).toEqual([]);
    const pieces = splitStroke(stalled, [{ x: 14, y: 5 }], 2);
    expect(pieces).toHaveLength(2);
    expect(pieces.every(({ points }) => points.every(({ x, y, w }) => Number.isFinite(x + y + w)))).toBe(true);
    expect(pieces[0].points.slice(0, 3)).toEqual(stalled.points.slice(0, 3));
    expect(pieces[0].points.at(-1)?.x).toBeCloseTo(10);
    expect(pieces[1].points[0].x).toBeCloseTo(18);
  });

  it("stays fast and finite on maximum-size input", () => {
    const points = Array.from({ length: 20_000 }, (_, index) => ({ x: index * 0.05, y: Math.sin(index * 0.01) * 50, w: 2, dt: index }));
    const big = stroke(points);
    const started = Date.now();
    const pieces = splitStroke(big, points.slice(1000, 1400), 1.5);
    expect(pieces).toHaveLength(2);
    expect(strokeHitsCircle(big, { x: 500, y: 25, radius: 3 })).toBeTypeOf("boolean");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(simplifyPoints(points, 0.01).length).toBeLessThan(points.length);
  });

  it("does not hang or throw on non-finite eraser coordinates", () => {
    expect(splitStroke(line, [{ x: NaN, y: 0 }], 2)).toEqual([line]);
    expect(splitStroke(line, [{ x: Infinity, y: 0 }], 2)).toEqual([line]);
  });
});
