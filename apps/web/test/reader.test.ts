import { describe, expect, it } from "vitest";
import { inkAnchorSchema } from "@nibloft/shared";
import { asRotation, mergeLineRects, normalizeRect, rectFromCorners, rectToShown, rectToStored, toShown, toStored, type Rect } from "../src/reader/geometry";
import { computeLayout, fitScale, leftOf, locate, pageAtY, visibleRange, yOf, zoomStep } from "../src/reader/layout";
import {
  addRelease,
  centerPath,
  centerSamples,
  centerSamplesBetween,
  hasPressure,
  LIVE_PIECE_CURVES,
  LiveOutline,
  outlinePath,
  penPressure,
  pressureWidth,
  shownStrokePath,
  simplify,
  smooth,
  strokeNear,
  strokeOnScreen,
  toStroke,
  type DrawnPoint,
} from "../src/reader/ink";
import { cleanQuote, findAll, pageText, pieceAt, quoteContext } from "../src/reader/text";

const close = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 6));

describe("reader geometry", () => {
  it("turns points between the stored page and the page as shown, at every rotation", () => {
    for (const r of [0, 90, 180, 270] as const) {
      for (const p of [
        [0.1, 0.2],
        [0.9, 0.05],
        [0.5, 0.5],
      ] as [number, number][])
        close(toStored(toShown(p, r), r), p);
    }
    // Rotated a quarter turn clockwise: the stored top-left corner is shown at the top right.
    close(toShown([0, 0], 90), [1, 0]);
    close(toShown([0, 1], 90), [0, 0]);
    close(toShown([1, 0], 270), [0, 0]);
    expect(asRotation(-90)).toBe(270);
    expect(asRotation(450)).toBe(90);
  });

  it("keeps rectangles whole through rotations", () => {
    const r: Rect = [0.1, 0.2, 0.3, 0.05];
    for (const rot of [0, 90, 180, 270] as const) close(rectToStored(rectToShown(r, rot), rot), r);
    close(rectToShown(r, 90), [0.75, 0.1, 0.05, 0.3]);
  });

  it("measures screen boxes as fractions of the page, clipped to it", () => {
    const page = { left: 100, top: 50, width: 400, height: 800 };
    close(normalizeRect({ left: 140, top: 130, width: 200, height: 16 }, page)!, [0.1, 0.1, 0.5, 0.02]);
    close(normalizeRect({ left: 80, top: 40, width: 40, height: 20 }, page)!, [0, 0, 0.05, 0.0125]);
    expect(normalizeRect({ left: 0, top: 0, width: 10, height: 10 }, page)).toBeNull();
  });

  it("joins the boxes of a selection line by line", () => {
    const lines = mergeLineRects([
      [0.1, 0.1, 0.2, 0.02],
      [0.29, 0.101, 0.2, 0.019],
      [0.1, 0.1, 0.05, 0.02], // overlapping piece
      [0.1, 0.13, 0.3, 0.02], // next line
      [0.7, 0.13, 0.1, 0.02], // another column on the same line: kept apart
      [0.5, 0.5, 0, 0], // empty
    ]);
    expect(lines).toHaveLength(3);
    close(lines[0]!, [0.1, 0.1, 0.39, 0.02]);
    close(lines[1]!, [0.1, 0.13, 0.3, 0.02]);
    close(lines[2]!, [0.7, 0.13, 0.1, 0.02]);
  });

  it("draws a rectangle from either corner", () => {
    close(rectFromCorners([0.6, 0.4], [0.2, 0.1]), [0.2, 0.1, 0.4, 0.3]);
    close(rectFromCorners([-0.1, 0.5], [0.2, 1.4]), [0, 0.5, 0.2, 0.5]);
  });
});

describe("reader layout", () => {
  const sizes = [
    { width: 600, height: 800 },
    { width: 800, height: 600 },
    { width: 600, height: 800 },
  ];

  it("stacks pages with gaps and margins, at whole pixels", () => {
    const l = computeLayout(sizes, 0.5, 10, 20);
    expect(l.tops).toEqual([20, 430, 740]);
    expect(l.heights).toEqual([400, 300, 400]);
    expect(l.total).toBe(740 + 400 + 20);
    expect(l.width).toBe(400 + 40);
    expect(leftOf(l, 0, 1000)).toBe(350);
    expect(leftOf(l, 1, 200)).toBe(20);
  });

  it("finds the page at a height, and the pages to draw", () => {
    const l = computeLayout(sizes, 1, 10, 0);
    expect(pageAtY(l, 0)).toBe(0);
    expect(pageAtY(l, 805)).toBe(0); // in the gap: the page above
    expect(pageAtY(l, 810)).toBe(1);
    expect(pageAtY(l, 99999)).toBe(2);
    expect(visibleRange(l, 820, 1000, 0)).toEqual([1, 1]);
    expect(visibleRange(l, 820, 1000, 1)).toEqual([0, 2]);
    expect(visibleRange(computeLayout([], 1), 0, 100)).toEqual([0, -1]);
  });

  it("keeps a place through a change of zoom", () => {
    const a = computeLayout(sizes, 1);
    const spot = locate(a, yOf(a, 1, 0.25));
    expect(spot.page).toBe(1);
    expect(spot.offset).toBeCloseTo(0.25, 2);
    const b = computeLayout(sizes, 2.5);
    expect(locate(b, yOf(b, spot.page, spot.offset)).offset).toBeCloseTo(0.25, 2);
  });

  it("fits a page to the view, and zooms by steps", () => {
    expect(fitScale("fit-width", { width: 600, height: 800 }, { width: 632, height: 500 }, 16)).toBeCloseTo(1);
    expect(fitScale("fit-page", { width: 600, height: 800 }, { width: 632, height: 432 }, 16)).toBeCloseTo(0.5);
    expect(zoomStep(1, 1)).toBe(1.1);
    expect(zoomStep(1, -1)).toBe(0.9);
    expect(zoomStep(1.03, -1)).toBe(1);
    expect(zoomStep(6, 1)).toBe(6);
  });
});

describe("reader ink", () => {
  const line: DrawnPoint[] = Array.from({ length: 50 }, (_, i) => ({ x: i * 2, y: 100 + (i % 2 ? 0.2 : -0.2), pressure: 0.5, t: i * 8 }));

  it("smooths and simplifies a hand-drawn line", () => {
    const s = simplify(smooth(line), 0.5);
    expect(s.length).toBeLessThan(5);
    expect(s[0]).toEqual(line[0]);
    expect(s[s.length - 1]!.x).toBe(98);
  });

  it("stores strokes in the shared format, in fractions of the unrotated page", () => {
    const stroke = toStroke(line, { width: 400, height: 800 }, 0, { tool: "pen", color: "#2563eb", width: 4 })!;
    expect(stroke.width).toBeCloseTo(0.01);
    expect(stroke.points[0]).toEqual([0, 0.12475, 0.5, 0]);
    expect(inkAnchorSchema.safeParse({ v: 1, pages: [{ page: 0 }], strokes: [stroke] }).success).toBe(true);
    // Shown rotated, the page's own width is the height on screen.
    const rotated = toStroke([{ x: 400, y: 0 }], { width: 400, height: 800 }, 90, { tool: "pen", color: "blue", width: 8 })!;
    expect(rotated.points[0]).toEqual([0, 0]);
    expect(rotated.width).toBeCloseTo(0.01);
    const back = strokeOnScreen(rotated, { width: 400, height: 800 }, 90);
    expect(back.points[0]).toMatchObject({ x: 400, y: 0 });
    expect(back.width).toBeCloseTo(8);
  });

  it("draws strokes as paths, following the pressure of a pen", () => {
    expect(centerPath([{ x: 0, y: 0 }])).toMatch(/^M0 0/);
    expect(centerPath(line.slice(0, 3))).toMatch(/^M0 99.8Q/);
    expect(hasPressure(line)).toBe(false);
    expect(
      hasPressure([
        { x: 0, y: 0, pressure: 0.2 },
        { x: 1, y: 1, pressure: 0.9 },
      ]),
    ).toBe(true);
    const outline = outlinePath(
      [
        { x: 0, y: 0, pressure: 0.2 },
        { x: 10, y: 0, pressure: 0.8 },
        { x: 20, y: 0, pressure: 0.5 },
      ],
      4,
    );
    expect(outline).toMatch(/^M[^A]*Z$/);
    expect(outline).not.toContain("NaN");
  });

  // The owner saw PDF ink on the web as "cut shapes": both round ends of a pressure stroke curved into it, and its sides
  // wobbled with the direction of each sample. The outline is now a round nib swept along the smoothed line.
  it("draws a pressure stroke as a round nib swept along its line, ends bulging outwards", () => {
    const stroke = [
      { x: 0, y: 0, pressure: 0.2 },
      { x: 10, y: 0, pressure: 0.8 },
      { x: 20, y: 0, pressure: 0.5 },
    ];
    const inside = rings(outlinePath(stroke, 4));
    const start = pressureWidth(4, 0.2) / 2;
    const end = pressureWidth(4, 0.5) / 2;
    expect(contains(inside, -start + 0.1, 0)).toBe(true);
    expect(contains(inside, -start - 0.1, 0)).toBe(false);
    expect(contains(inside, 20 + end - 0.1, 0)).toBe(true);
    expect(contains(inside, 20 + end + 0.1, 0)).toBe(false);
    // The pressure follows the same curve as the line: at x = 10 (t ≈ 0.586 from the start towards (15, 0)) it is 0.645.
    const middle = pressureWidth(4, 0.645) / 2;
    expect(contains(inside, 10, middle - 0.1)).toBe(true);
    expect(contains(inside, 10, middle + 0.1)).toBe(false);
    expect(contains(inside, 0, start - 0.1)).toBe(true);
  });

  it("keeps the sides of a curved pressure stroke smooth", () => {
    // A quarter circle of radius 40, sparsely sampled, pressure rising.
    const stroke = Array.from({ length: 7 }, (_, i) => {
      const a = (i / 6) * (Math.PI / 2);
      return { x: 40 * Math.cos(a), y: 40 * Math.sin(a), pressure: 0.2 + i * 0.1 };
    });
    const samples = centerSamples(stroke);
    // The samples lie on centerPath's curves: the first is a quadratic from the first point through the second
    // towards the middle of the second and third.
    const control = stroke[1]!;
    const end = { x: (stroke[1]!.x + stroke[2]!.x) / 2, y: (stroke[1]!.y + stroke[2]!.y) / 2 };
    const half = { x: 0.25 * stroke[0]!.x + 0.5 * control.x + 0.25 * end.x, y: 0.25 * stroke[0]!.y + 0.5 * control.y + 0.25 * end.y };
    expect(samples.some((p) => Math.hypot(p.x - half.x, p.y - half.y) < 1e-9)).toBe(true);
    const inside = rings(outlinePath(stroke, 6));
    // Every outline vertex is on the nib's edge: as far from the line as the nib's radius there, never further.
    for (const ring of inside) {
      for (const [x, y] of ring) {
        const nearest = Math.min(...samples.map((p) => Math.hypot(x - p.x, y - p.y) - pressureWidth(6, p.pressure) / 2));
        expect(nearest).toBeLessThan(0.05);
        expect(nearest).toBeGreaterThan(-0.6);
      }
    }
    // And the whole nib is covered along the line.
    for (const p of samples) {
      const r = pressureWidth(6, p.pressure) / 2 - 0.05;
      for (let k = 0; k < 8; k++) expect(contains(inside, p.x + r * Math.cos((k * Math.PI) / 4), p.y + r * Math.sin((k * Math.PI) / 4))).toBe(true);
    }
  });

  // A long pen stroke was outlined whole on every pointer move. Live, it is drawn in finished pieces and the rest, which
  // sweep the nib along the same samples as the whole stroke.
  it("outlines a live pen stroke in final pieces that join into the whole stroke", () => {
    const stroke = wandering(300, 11);
    const runs: [number, number][] = [
      [1, 65],
      [65, 129],
      [129, 299],
    ];
    const joined = [...runs.flatMap(([from, to], i) => centerSamplesBetween(stroke, from, to).slice(i ? 1 : 0)), stroke[299]];
    expect(joined).toEqual(centerSamples(stroke));
    // Drawn point by point or all at once, a stroke makes the same pieces: a piece never changes once drawn.
    const live = new LiveOutline(3);
    const pieces: string[] = [];
    for (let n = 1; n <= stroke.length; n++) pieces.push(...live.finished(stroke.slice(0, n)));
    expect(new LiveOutline(3).finished(stroke)).toEqual(pieces);
    expect(pieces).toHaveLength(Math.floor((stroke.length - 2) / LIVE_PIECE_CURVES));
    // Together with the rest they cover the whole line, to its last point.
    const parts = [...pieces, live.rest(stroke)].map(rings);
    for (const p of centerSamples(stroke)) expect(parts.some((inside) => contains(inside, p.x, p.y))).toBe(true);
    expect(live.rest(stroke)).not.toContain("NaN");
    expect(new LiveOutline(3).rest(stroke.slice(0, 2))).toMatch(/^M[^A]*Z$/);
  });

  it("outlines a stored stroke once for each size it is shown at", () => {
    const page = { width: 400, height: 800 };
    const stroke = toStroke(wandering(120, 5), page, 0, { tool: "pen", color: "#000000", width: 2 })!;
    const shown = shownStrokePath(stroke, page, 0);
    expect(shownStrokePath(stroke, { ...page }, 0)).toBe(shown);
    const { points, width } = strokeOnScreen(stroke, page, 0);
    expect(shown).toMatchObject({ d: outlinePath(points, width), filled: true, strokeWidth: width });
    const zoomed = shownStrokePath(stroke, { width: 800, height: 1600 }, 0);
    expect(zoomed).not.toBe(shown);
    const big = strokeOnScreen(stroke, { width: 800, height: 1600 }, 0);
    expect(zoomed.d).toBe(outlinePath(big.points, big.width));
    expect(shownStrokePath(stroke, { width: 800, height: 1600 }, 90)).not.toBe(zoomed);
    const highlight = toStroke(wandering(40, 3), page, 0, { tool: "highlighter", color: "yellow", width: 12 })!;
    expect(shownStrokePath(highlight, page, 0)).toMatchObject({ filled: false, d: centerPath(strokeOnScreen(highlight, page, 0).points) });
  });

  it("ends a stroke where the pen lifted, with the pressure it had", () => {
    // A pen's pointerup reports no pressure: the stroke keeps the last it had rather than pinching to nothing.
    expect(penPressure(0, 0.62)).toBe(0.62);
    expect(penPressure(0.3, 0.62)).toBe(0.3);
    expect(penPressure(0, undefined)).toBe(0.5);
    const drawn: DrawnPoint[] = [
      { x: 10, y: 10, pressure: 0.5, t: 0 },
      { x: 40, y: 12, pressure: 0.6, t: 8 },
    ];
    // A flick: the pen lifts 120 pixels further on, before the next frame.
    addRelease(drawn, { x: 160, y: 20, pressure: penPressure(0, drawn[1]!.pressure), t: 12 });
    // A release where the last sample was adds nothing.
    addRelease(drawn, { x: 160, y: 20, pressure: 0.6, t: 13 });
    expect(drawn).toHaveLength(3);
    const stroke = toStroke(drawn, { width: 200, height: 100 }, 0, { tool: "pen", color: "#2563eb", width: 2 })!;
    expect(stroke.points.at(-1)).toEqual([0.8, 0.2, 0.6, 12]);
  });

  it("finds the stroke under the eraser", () => {
    const stroke = toStroke(line, { width: 400, height: 800 }, 0, { tool: "pen", color: "#000000", width: 2 })!;
    expect(strokeNear(stroke, [0.1, 0.126], 0.01, 2)).toBe(true);
    expect(strokeNear(stroke, [0.1, 0.2], 0.01, 2)).toBe(false);
  });
});

describe("reader text", () => {
  it("cleans quotes and keeps some context", () => {
    expect(cleanQuote("  the  variance\nmeasures ")).toBe("the variance measures");
    expect(quoteContext("x".repeat(100) + " Recall that ", " around the mean.")).toEqual({
      prefix: "x".repeat(27) + " Recall that ",
      suffix: " around the mean.",
    });
    expect(quoteContext("", "")).toEqual({});
  });

  it("finds words across pieces of text and lines, without case or accents", () => {
    const page = pageText([{ str: "Résumé of the " }, { str: "variance", hasEOL: true }, { str: "measures the" }, { str: "  spread" }]);
    expect(page.text).toBe("Résumé of the variance measures the  spread");
    expect(findAll(page.text, "resume")).toEqual([[0, 6]]);
    expect(findAll(page.text, "variance measures")).toEqual([[14, 31]]);
    expect(findAll(page.text, "the spread")).toEqual([[32, 43]]);
    expect(findAll(page.text, "THE")).toHaveLength(2);
    expect(findAll(page.text, "  ")).toEqual([]);
    expect(pieceAt(page, 14)).toEqual({ piece: 1, at: 0 });
    expect(pieceAt(page, 13)).toEqual({ piece: 0, at: 13 });
    expect(pieceAt(page, 40)).toEqual({ piece: 3, at: 5 });
  });
});

/** The polygons of an outline path made of M, L and Z commands. */
/** A hand-drawn line: `n` points 2 px apart, turning and pressing at random (seeded). */
function wandering(n: number, seed: number): DrawnPoint[] {
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let x = 100;
  let y = 100;
  let a = 0;
  return Array.from({ length: n }, (_, i) => {
    a += (rand() - 0.5) * 0.6;
    x += Math.cos(a) * 2;
    y += Math.sin(a) * 2;
    return { x, y, pressure: 0.3 + 0.4 * rand(), t: i * 4 };
  });
}

function rings(path: string): [number, number][][] {
  return path
    .split("Z")
    .filter(Boolean)
    .map((ring) => [...ring.matchAll(/[ML](-?[\d.e-]+) (-?[\d.e-]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as [number, number]));
}

/** Nonzero winding containment of a point in an outline's polygons. */
function contains(polygons: [number, number][][], x: number, y: number): boolean {
  let winding = 0;
  for (const ring of polygons) {
    for (let i = 0; i < ring.length; i++) {
      const [x0, y0] = ring[i]!;
      const [x1, y1] = ring[(i + 1) % ring.length]!;
      if (y0 <= y && y1 > y && (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0) > 0) winding++;
      else if (y0 > y && y1 <= y && (x1 - x0) * (y - y0) - (x - x0) * (y1 - y0) < 0) winding--;
    }
  }
  return winding !== 0;
}
