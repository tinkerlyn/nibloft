import { describe, expect, it } from "vitest";
import { inkAnchorSchema } from "@nibloft/shared";
import { asRotation, mergeLineRects, normalizeRect, rectFromCorners, rectToShown, rectToStored, toShown, toStored, type Rect } from "../src/reader/geometry";
import { computeLayout, fitScale, leftOf, locate, pageAtY, visibleRange, yOf, zoomStep } from "../src/reader/layout";
import { centerPath, hasPressure, outlinePath, simplify, smooth, strokeNear, strokeOnScreen, toStroke, type DrawnPoint } from "../src/reader/ink";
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
    expect(outline).toMatch(/^M.*A.*A.*Z$/);
    expect(outline).not.toContain("NaN");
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
