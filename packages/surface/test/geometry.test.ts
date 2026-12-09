import { describe, expect, it } from "vitest";
import {
  A4_PORTRAIT,
  LETTER_PORTRAIT,
  decodeStroke,
  encodeStroke,
  outlineToSvgPath,
  pointsToSamples,
  resolveStrokeColor,
  samplesToPoints,
  simplifyPoints,
  splitStroke,
  strokeBounds,
  strokeHitsCircle,
  strokeIntersectsRect,
  strokeToOutline,
  type InkPoint,
  type Stroke,
} from "../src/index";

function stroke(points: InkPoint[]): Stroke {
  return { ink: "pen", width: 2, color: "default", blend: "normal", t0: 1_800_000_000_000, points };
}

const horizontal = stroke([
  { x: 0, y: 0, w: 2, dt: 0, force: 0, altitude: 0, azimuth: 250 },
  { x: 10, y: 0, w: 2, dt: 10, force: 100, altitude: 100, azimuth: 0 },
  { x: 20, y: 0, w: 2, dt: 20, force: 200, altitude: 200, azimuth: 10 },
]);

describe("ink geometry", () => {
  it("calculates width-aware bounds for decoded and binary strokes", () => {
    const ink = stroke([
      { x: -7, y: 5, w: 4, dt: 0 },
      { x: 2, y: 7, w: 10, dt: 20 },
      { x: 5, y: 0, w: 2, dt: 40 },
    ]);
    const bounds = { minX: -9, minY: -1, maxX: 7, maxY: 12 };
    expect(strokeBounds(ink)).toEqual(bounds);
    expect(strokeBounds(encodeStroke(ink))).toEqual({ ok: true, bounds });
  });

  it("simplifies by location, retaining complete samples and their order", () => {
    const points = [
      { x: 0, y: 0, w: 1, force: 10, dt: 0 },
      { x: 2, y: 0.1, w: 2, force: 20, dt: 5 },
      { x: 4, y: 4, w: 3, force: 30, dt: 10 },
      { x: 6, y: 2, w: 4, force: 40, dt: 15 },
      { x: 8, y: 0, w: 5, force: 50, dt: 20 },
    ];
    expect(simplifyPoints(points, 0.6)).toEqual([points[0], points[1], points[2], points[4]]);
    expect(simplifyPoints(points, 0)).toEqual(points);
    expect(simplifyPoints(points, 10)).toEqual([points[0], points[4]]);
    expect(simplifyPoints([points[0], points[1], points[0]], 0.5)).toEqual([points[0], points[1], points[0]]);
    expect(() => simplifyPoints(points, NaN)).toThrow(RangeError);
  });

  it("intersects strokes between samples and uses their observed width", () => {
    const taper = stroke([
      { x: 0, y: 0, w: 2, dt: 0 },
      { x: 20, y: 0, w: 10, dt: 20 },
    ]);
    expect(strokeHitsCircle(taper, { x: 10, y: 3.05, radius: 0 })).toBe(true);
    expect(strokeHitsCircle(taper, { x: 2, y: 3.2, radius: 0 })).toBe(false);
    expect(strokeHitsCircle(horizontal, { x: -1, y: 0, radius: 0 })).toBe(true);
    expect(strokeIntersectsRect(taper, { minX: 9, minY: 3, maxX: 11, maxY: 3.2 })).toBe(true);
    expect(strokeIntersectsRect(taper, { minX: 9, minY: 5, maxX: 11, maxY: 6 })).toBe(false);
    expect(strokeIntersectsRect(taper, { minX: -30, minY: -10, maxX: 30, maxY: 10 })).toBe(true);
    expect(strokeIntersectsRect(stroke([horizontal.points[0]]), { minX: 0.6, minY: 0.6, maxX: 1, maxY: 1 })).toBe(true);
    expect(strokeIntersectsRect(stroke([horizontal.points[0]]), { minX: 0.8, minY: 0.8, maxX: 1, maxY: 1 })).toBe(false);
  });

  it("cuts through adjacent source segments, keeping absolute sample times and wrapped azimuth", () => {
    const path = [{ x: 10, y: 0 }];
    const [left, right, ...extra] = splitStroke(horizontal, path, 2);
    expect(extra).toHaveLength(0);
    expect(left.points).toEqual([horizontal.points[0], { x: 7, y: 0, w: 2, dt: 7, force: 70, altitude: 70, azimuth: 254 }]);
    expect(right.points).toEqual([
      { x: 13, y: 0, w: 2, dt: 0, force: 130, altitude: 130, azimuth: 3 },
      { ...horizontal.points[2], dt: 7 },
    ]);
    expect(right.t0).toBe(horizontal.t0 + 13);
    expect(left.t0).toBe(horizontal.t0);
    expect(strokeHitsCircle(left, { x: 10, y: 0, radius: 1.99 })).toBe(false);
    expect(strokeHitsCircle(right, { x: 10, y: 0, radius: 1.99 })).toBe(false);
    expect(splitStroke(horizontal, path, 2)).toEqual([left, right]);
    for (const piece of [left, right]) expect(decodeStroke(encodeStroke(piece))).toEqual({ ok: true, stroke: piece });
  });

  it("cuts on the stored segments and keeps the parent group and seed", () => {
    const ink: Stroke = {
      ...horizontal,
      group: 0,
      seed: 0,
      points: [horizontal.points[0], horizontal.points[1], { ...horizontal.points[2], x: 10, y: 10 }],
    };
    const pieces = splitStroke(ink, [{ x: 10, y: 0 }], 2);
    expect(pieces).toHaveLength(2);
    expect(pieces.map(({ group, seed }) => [group, seed])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(pieces[0].points[1]).toMatchObject({ x: 7, y: 0, w: 2 });
    expect(pieces[1].points[0]).toMatchObject({ x: 10, y: 3, w: 2 });
  });

  it("uses the swept pointer path and unions overlapping cuts in travel order", () => {
    const path = [
      { x: 15, y: 4 },
      { x: 15, y: -4 },
      { x: 5, y: -4 },
      { x: 5, y: 4 },
    ];
    const pieces = splitStroke(horizontal, path, 1);
    expect(pieces.map(({ points }) => points.map(({ x }) => x))).toEqual([
      [0, 3],
      [7, 10, 13],
      [17, 20],
    ]);
    expect(splitStroke(horizontal, path.slice().reverse(), 1)).toEqual(pieces);
    expect(
      splitStroke(
        horizontal,
        [
          { x: 10, y: 0 },
          { x: 13, y: 0 },
          { x: 11, y: 0 },
        ],
        1,
      ).map(({ points }) => points.map(({ x }) => x)),
    ).toEqual([
      [0, 8],
      [15, 20],
    ]);
    expect(splitStroke(horizontal, [{ x: 10, y: 0 }], 16)).toEqual([]);
    expect(splitStroke(horizontal, [{ x: 10, y: 3 }], 2)[0]).toBe(horizontal);
    expect(splitStroke(horizontal, [], 2)[0]).toBe(horizontal);
    expect(splitStroke(stroke([horizontal.points[0]]), [{ x: 0, y: 0 }], 2)).toEqual([]);
  });

  it("cuts a wide stroke at its footprint and handles tiny cuts on long segments", () => {
    const wide = stroke([
      { x: -10, y: 0, w: 6, dt: 0 },
      { x: 10, y: 0, w: 6, dt: 20 },
    ]);
    const [left, right] = splitStroke(wide, [{ x: 0, y: 3 }], 2);
    expect(left.points.at(-1)?.x).toBeCloseTo(-4);
    expect(right.points[0].x).toBeCloseTo(4);

    const fine = stroke([
      { x: -1_000_000, y: 0, w: 0.05, dt: 0 },
      { x: 1_000_000, y: 0, w: 0.05, dt: 1000 },
    ]);
    const tiny = splitStroke(fine, [{ x: 0, y: 0 }], 0.025);
    expect(tiny).toHaveLength(2);
    expect(tiny[0].points.at(-1)?.x).toBeCloseTo(-0.05, 6);
    expect(tiny[1].points[0].x).toBeCloseTo(0.05, 6);
  });
});

describe("width-aware outlines", () => {
  it.each([
    ["a dot", [{ x: 0, y: 0, w: 4, dt: 0 }]],
    [
      "two tapered samples",
      [
        { x: 0, y: 0, w: 2, dt: 0 },
        { x: 20, y: 0, w: 8, dt: 5 },
      ],
    ],
    [
      "coincident samples",
      [
        { x: 0, y: 0, w: 2, dt: 0 },
        { x: 0, y: 0, w: 8, dt: 5 },
      ],
    ],
    ["a reversing stroke", [...horizontal.points, { ...horizontal.points[1], dt: 25 }, { x: 3, y: 4, w: 3, dt: 30 }]],
  ] satisfies [string, InkPoint[]][])("produces closed, finite, consistently wound rings for %s", (_, points) => {
    const ink = stroke(points);
    const bounds = strokeBounds(ink);
    const outline = strokeToOutline(ink);
    expect(outline.length).toBeGreaterThan(0);
    for (const polygon of outline) {
      expect(polygon.length).toBeGreaterThan(3);
      expect(polygon[0]).toEqual(polygon.at(-1));
      let area = 0;
      for (let index = 1; index < polygon.length; index++) {
        const { x, y } = polygon[index];
        const a = polygon[index - 1];
        expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
        expect(x).toBeGreaterThanOrEqual(bounds.minX - 1e-10);
        expect(x).toBeLessThanOrEqual(bounds.maxX + 1e-10);
        expect(y).toBeGreaterThanOrEqual(bounds.minY - 1e-10);
        expect(y).toBeLessThanOrEqual(bounds.maxY + 1e-10);
        area += a.x * y - a.y * x;
      }
      expect(area).toBeGreaterThan(0);
    }
    const svg = outlineToSvgPath(outline);
    expect(svg).toMatch(/^M.*Z$/);
    expect(svg.match(/Z/g)).toHaveLength(outline.length);
    expect(svg).not.toMatch(/NaN|Infinity/);
  });

  it("fills with the observed nib size and rounds corners at the stored centers", () => {
    const dot = strokeToOutline(stroke([{ x: 8, y: -5, w: 8, dt: 0 }]))[0];
    expect(Math.max(...dot.map(({ x }) => x))).toBeCloseTo(12);
    expect(Math.min(...dot.map(({ y }) => y))).toBeCloseTo(-9);
    const corner = stroke([
      { x: 0, y: 0, w: 2, dt: 0 },
      { x: 10, y: 0, w: 2, dt: 5 },
      { x: 10, y: 10, w: 2, dt: 10 },
    ]);
    expect(strokeHitsCircle(corner, { x: 10.95, y: -0.3, radius: 0 })).toBe(true);
    expect(strokeHitsCircle(corner, { x: 10.97, y: -0.3, radius: 0 })).toBe(false);
    expect(strokeHitsCircle(corner, { x: 9.95, y: 0.3, radius: 0 })).toBe(true);
    expect(strokeToOutline(corner)).toHaveLength(1);
  });
});

describe("PencilKit bridge values", () => {
  it("converts isotropic page points, angles, force and time", () => {
    const [point] = samplesToPoints([{ x: 12, y: 20, width: 2, timeOffset: 0.125, force: 0.5, altitude: Math.PI / 4, azimuth: -Math.PI / 2 }], 500);
    expect(point).toEqual({ x: 24, y: 40, w: 4, dt: 125, force: 128, altitude: 128, azimuth: 192 });
    const [sample] = pointsToSamples([point], 500);
    expect(sample).toMatchObject({ x: 12, y: 20, width: 2, timeOffset: 0.125, force: 128 / 255 });
    expect(sample.altitude).toBeCloseTo(Math.PI / 4, 2);
    expect(sample.azimuth).toBeCloseTo((3 * Math.PI) / 2);
    expect(samplesToPoints([sample], 500)).toEqual([point]);
  });

  it("carries missing time, preserves absent channels and validates samples", () => {
    const sample = { x: 1, y: 0, width: 2 };
    expect(samplesToPoints([sample, { ...sample, timeOffset: 0.0055 }, sample], 1000).map(({ dt }) => dt)).toEqual([0, 6, 6]);
    expect(samplesToPoints([sample], 1000)).toEqual([{ x: 1, y: 0, w: 2, dt: 0 }]);
    expect(() => samplesToPoints([sample, { ...sample, force: 0 }], 1000)).toThrow(RangeError);
    expect(() => samplesToPoints([sample], 0)).toThrow(RangeError);
    expect(() => samplesToPoints([{ ...sample, x: Infinity }], 1000)).toThrow(RangeError);
    expect(() =>
      samplesToPoints(
        [
          { ...sample, timeOffset: 2 },
          { ...sample, timeOffset: 1 },
        ],
        1000,
      ),
    ).toThrow(RangeError);
  });

  it("exports the paper scale and resolves authored colors for either theme", () => {
    expect(A4_PORTRAIT).toEqual({ width: 1000, height: 1414.2 });
    expect(LETTER_PORTRAIT.height).toBeCloseTo(1294.117647);
    expect(resolveStrokeColor("default", false)).toBe("#202124ff");
    expect(resolveStrokeColor("default", true)).toBe("#eceef2ff");
    expect(resolveStrokeColor("#11223344", true)).toBe("#11223344");
  });
});
