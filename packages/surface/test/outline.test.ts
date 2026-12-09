import { describe, expect, it } from "vitest";
import { outlineToSvgPath, strokeBounds, strokeHitsCircle, strokeToOutline, type Position, type StrokeOutline } from "../src/index.ts";
import { handwriting, outlineCorpus } from "./outline-corpus.ts";
import { capsuleUnion, largestInteriorHole, rasterize } from "./outline-oracle.ts";

function covers(outline: StrokeOutline, { x, y }: Position): boolean {
  return rasterize(outline, { x: x - 0.5, y: y - 0.5, width: 1, height: 1, scale: 1 })[0] > 0;
}

describe("merged stroke outlines", () => {
  const corpus = outlineCorpus();

  it.each(corpus)("matches the capsule union at 4 px/unit for %s", (_, stroke) => {
    const scale = 4;
    const { minX, minY, maxX, maxY } = strokeBounds(stroke);
    const x = Math.floor(minX) - 1;
    const y = Math.floor(minY) - 1;
    const width = Math.ceil((maxX - x + 1) * scale);
    const height = Math.ceil((maxY - y + 1) * scale);
    const raster = { x, y, width, height, scale };
    const merged = strokeToOutline(stroke);
    const expected = rasterize(capsuleUnion(stroke.points, Math.PI / 360), raster);
    const actual = rasterize(merged, raster);
    let difference = 0;
    let area = 0;
    let minWinding = 0;
    for (let i = 0; i < actual.length; i++) {
      if (expected[i] !== 0) area++;
      if ((actual[i] !== 0) !== (expected[i] !== 0)) difference++;
      minWinding = Math.min(minWinding, actual[i]);
    }
    expect(minWinding).toBe(0);
    expect(difference).toBeLessThanOrEqual(Math.max(1, area * 0.005));
    expect(largestInteriorHole(actual, expected, width)).toBeLessThanOrEqual(1);
  });

  it("preserves each stored center and all but 0.05 units of its disk diameter at default tolerance", () => {
    for (const [, stroke] of corpus) {
      const outline = strokeToOutline(stroke);
      for (const { x, y, w } of stroke.points) {
        expect(covers(outline, { x, y })).toBe(true);
        const r = Math.max(0, w / 2 - 0.0249);
        for (let i = 0; i < 32; i++) {
          const angle = (i * Math.PI) / 16;
          expect(covers(outline, { x: x + r * Math.cos(angle), y: y + r * Math.sin(angle) })).toBe(true);
        }
      }
    }
  });

  it("keeps a bent hairline centered at the stored sample", () => {
    const stroke = {
      ...handwriting(0),
      points: [
        { x: -1, y: 0, w: 0.05, dt: 0 },
        { x: 0, y: 0, w: 0.05, dt: 1 },
        { x: 0, y: 1, w: 0.05, dt: 2 },
      ],
    };
    const outline = strokeToOutline(stroke, { tolerance: 0.0001 });
    const sample = stroke.points[1];
    // This direction goes out of the round join and away from both adjacent sweeps.
    for (const distance of [0.024, 0.026]) {
      const probe = { x: sample.x + distance / Math.SQRT2, y: sample.y - distance / Math.SQRT2 };
      expect(covers(outline, probe)).toBe(distance < 0.025);
      expect(strokeHitsCircle(stroke, { ...probe, radius: 0 })).toBe(distance < 0.025);
    }
  });

  it("covers near-contained short sweeps at large coordinates without growing a tangent spike", () => {
    const x = -999_980;
    const y = 999_980;
    const stroke = {
      ...handwriting(0),
      points: [
        { x, y, w: 1, dt: 0 },
        { x: x + 0.1, y: y + 0.1, w: 1.25, dt: 1 },
        { x: x + 0.1, y, w: 1.05, dt: 2 },
        { x: x + 0.2, y: y - 0.1, w: 1.3, dt: 3 },
      ],
    };
    const tolerance = 0.0001;
    const outline = strokeToOutline(stroke, { tolerance });
    const bounds = strokeBounds(stroke);
    for (const ring of outline) {
      expect(ring[0]).toEqual(ring.at(-1));
      for (const p of ring) {
        expect(p.x).toBeGreaterThanOrEqual(bounds.minX - tolerance);
        expect(p.x).toBeLessThanOrEqual(bounds.maxX + tolerance);
        expect(p.y).toBeGreaterThanOrEqual(bounds.minY - tolerance);
        expect(p.y).toBeLessThanOrEqual(bounds.maxY + tolerance);
      }
    }
    for (const sample of stroke.points) {
      for (const angle of [0, Math.PI / 3, Math.PI, (4 * Math.PI) / 3]) {
        const radius = sample.w / 2 - 2 * tolerance;
        expect(covers(outline, { x: sample.x + radius * Math.cos(angle), y: sample.y + radius * Math.sin(angle) })).toBe(true);
      }
    }
  });

  it("tessellates wide circles to the requested sagitta without changing the authored diameter", () => {
    const stroke = { ...handwriting(0), points: [{ x: 0, y: 0, w: 4_000, dt: 0 }] };
    const outline = strokeToOutline(stroke, { tolerance: 0.003 });
    const [ring] = outline;
    const [coarse] = strokeToOutline(stroke, { tolerance: 1 });
    expect(ring.length).toBeGreaterThan(coarse.length);
    expect(Math.max(...ring.map(({ x }) => x))).toBe(2000);
    expect(Math.min(...ring.map(({ x }) => x))).toBe(-2000);
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1];
      const b = ring[i];
      expect(2_000 - Math.hypot((a.x + b.x) / 2, (a.y + b.y) / 2)).toBeLessThanOrEqual(0.003);
    }
    expect(outlineToSvgPath(outline)).toBe(outlineToSvgPath(strokeToOutline(stroke, { tolerance: 0.003 })));
    expect(() => strokeToOutline(stroke, { tolerance: 0 })).toThrow(RangeError);
  });

  it("merges typical handwriting into fewer than five vertices per sample", () => {
    for (let i = 0; i < 4; i++) {
      const outline = strokeToOutline(handwriting(30, i * 0.4));
      expect(outline.reduce((count, ring) => count + ring.length, 0)).toBeLessThan(150);
    }
  });
});
