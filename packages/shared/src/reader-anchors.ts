import { ANNOTATION_LIMITS, type TextAnchor } from "./annotations.js";

/**
 * How the reader turns selected text into a text anchor (docs/READER.md), shared by the browser (apps/web/src/reader)
 * and the iPad (apps/mobile/src/ink/marks), so that a highlight made on either is found again by the other. What is
 * stored is always in fractions (0..1) of the page box before rotation, from its top-left corner; what is on screen is
 * the page as shown, maybe rotated. Pure functions.
 */

/** [x, y, width, height] */
export type PageRect = [number, number, number, number];
export type PagePoint = [number, number];

/** A rotation of the page as shown, clockwise. */
export type PageRotation = 0 | 90 | 180 | 270;

/** Short numbers, so that anchors stay small. */
export const roundFraction = (n: number, digits = 5) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

/** A point of the page as stored → where it is on the page as shown (fractions of the shown box). */
export function pointToShown([u, v]: PagePoint, rotation: PageRotation): PagePoint {
  if (rotation === 90) return [1 - v, u];
  if (rotation === 180) return [1 - u, 1 - v];
  if (rotation === 270) return [v, 1 - u];
  return [u, v];
}

/** A point of the page as shown → as stored. */
export function pointToStored([x, y]: PagePoint, rotation: PageRotation): PagePoint {
  if (rotation === 90) return [y, 1 - x];
  if (rotation === 180) return [1 - x, 1 - y];
  if (rotation === 270) return [1 - y, x];
  return [x, y];
}

function mapRect([x, y, w, h]: PageRect, map: (p: PagePoint) => PagePoint): PageRect {
  const [ax, ay] = map([x, y]);
  const [bx, by] = map([x + w, y + h]);
  return [Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay)];
}

export const rectToShown = (r: PageRect, rotation: PageRotation) => mapRect(r, (p) => pointToShown(p, rotation));
export const rectToStored = (r: PageRect, rotation: PageRotation) => mapRect(r, (p) => pointToStored(p, rotation));

/**
 * The boxes of a selection, cleaned: the browser gives one per piece of text (often overlapping, sometimes empty);
 * those of one line become one box. Works on the page as shown (fractions), top to bottom.
 */
export function mergeLineRects(rects: PageRect[]): PageRect[] {
  const sorted = rects.filter((r) => r[2] > 0.0005 && r[3] > 0.0005).sort((a, b) => a[1] + a[3] / 2 - (b[1] + b[3] / 2) || a[0] - b[0]);
  const lines: PageRect[] = [];
  for (const r of sorted) {
    const last = lines[lines.length - 1];
    if (last) {
      const lastMid = last[1] + last[3] / 2;
      const mid = r[1] + r[3] / 2;
      const sameLine = Math.abs(mid - lastMid) < Math.min(last[3], r[3]) * 0.6;
      // A small gap (a space between words) joins them; a column further right doesn't.
      const near = r[0] <= last[0] + last[2] + Math.max(last[3], r[3]) * 1.5;
      if (sameLine && near) {
        const x0 = Math.min(last[0], r[0]);
        const y0 = Math.min(last[1], r[1]);
        const x1 = Math.max(last[0] + last[2], r[0] + r[2]);
        const y1 = Math.max(last[1] + last[3], r[1] + r[3]);
        lines[lines.length - 1] = [x0, y0, x1 - x0, y1 - y0];
        continue;
      }
    }
    lines.push([...r]);
  }
  return lines;
}

export const roundRect = (r: PageRect): PageRect => [roundFraction(r[0]), roundFraction(r[1]), roundFraction(r[2]), roundFraction(r[3])];

/** Spaces of all kinds as one, and no space at the ends. */
export const cleanQuote = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, ANNOTATION_LIMITS.quote);

/** Words before and after a quote, to find it again if the file changes. */
export const QUOTE_CONTEXT_CHARS = 40;
export function quoteContext(before: string, after: string): { prefix?: string; suffix?: string } {
  const prefix = before.replace(/\s+/g, " ").trimStart().slice(-QUOTE_CONTEXT_CHARS);
  const suffix = after.replace(/\s+/g, " ").trimEnd().slice(0, QUOTE_CONTEXT_CHARS);
  return { ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) };
}

/** Whether a box of a selection, as shown, is the invisible block that ends a page's text (a whole page high or wide). */
export const isPageTextEnd = (r: PageRect) => r[3] > 0.25 || r[2] > 0.98;

/**
 * A text anchor from what a reader selected: for each page, the boxes of the selected pieces of text as shown
 * (fractions of the shown page, any order, overlapping), the page's rotation, the selected text with a space between
 * lines, and the text of the first page before it and of the last page after it. Null when nothing is left.
 *
 * `lineBoxes`: the boxes are already one per line (PDFKit's on the iPad), so nothing among them is the invisible block
 * that ends a browser text layer, and none is dropped for being as wide as the page.
 */
export function textAnchorFromSelection(
  selection: {
    pages: { page: number; rotation: PageRotation; rects: PageRect[] }[];
    text: string;
    before: string;
    after: string;
  },
  { lineBoxes = false }: { lineBoxes?: boolean } = {},
): TextAnchor | null {
  const quote = cleanQuote(selection.text);
  if (!quote) return null;
  const byPage = new Map<number, { rotation: PageRotation; rects: PageRect[] }>();
  for (const { page, rotation, rects } of selection.pages) {
    const kept = rects.filter((r) => r[2] > 0 && r[3] > 0 && (lineBoxes || !isPageTextEnd(r)));
    if (!kept.length) continue;
    const entry = byPage.get(page);
    if (entry) entry.rects.push(...kept);
    else byPage.set(page, { rotation, rects: kept });
  }
  if (!byPage.size) return null;
  const pages = [...byPage.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([page, { rotation, rects }]) => ({ page, rects: mergeLineRects(rects).map((r) => roundRect(rectToStored(r, rotation))) }))
    .slice(0, ANNOTATION_LIMITS.pages);
  return { v: 1, pages, text: { quote, ...quoteContext(selection.before, selection.after) } };
}
