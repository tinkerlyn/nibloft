/**
 * Where the pages of a document are in the reader's scrolling area: one column, top to bottom, each page centered.
 * Only the pages near what is on screen are drawn; the others are just room of the right height. Pure functions,
 * tested in test/reader.test.ts.
 */

/** A page's size as shown (rotation applied), in PDF points. */
export interface PageSize {
  width: number;
  height: number;
}

export interface Layout {
  scale: number;
  /** Top of each page, in CSS pixels from the top of the scrolling content. */
  tops: number[];
  widths: number[];
  heights: number[];
  /** Height of the whole column. */
  total: number;
  /** Width of the widest page, with the margins. */
  width: number;
}

/** Space between pages, and around the column. */
export const PAGE_GAP = 12;
export const PAGE_MARGIN = 16;

export function computeLayout(sizes: PageSize[], scale: number, gap = PAGE_GAP, margin = PAGE_MARGIN): Layout {
  const tops: number[] = new Array(sizes.length);
  const widths: number[] = new Array(sizes.length);
  const heights: number[] = new Array(sizes.length);
  let y = margin;
  let widest = 0;
  for (let i = 0; i < sizes.length; i++) {
    // Whole pixels, so that pages and their canvases line up exactly.
    const w = Math.round(sizes[i]!.width * scale);
    const h = Math.round(sizes[i]!.height * scale);
    tops[i] = y;
    widths[i] = w;
    heights[i] = h;
    widest = Math.max(widest, w);
    y += h + gap;
  }
  return { scale, tops, widths, heights, total: sizes.length ? y - gap + margin : 0, width: widest + 2 * margin };
}

/** The page at height `y` of the content (the one before, in the gap after a page). */
export function pageAtY(layout: Layout, y: number): number {
  const { tops } = layout;
  if (!tops.length) return 0;
  let lo = 0;
  let hi = tops.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid]! <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The pages to keep drawn for a view from `top` to `bottom`: those in it, and `around` more on each side. */
export function visibleRange(layout: Layout, top: number, bottom: number, around = 1): [number, number] {
  const n = layout.tops.length;
  if (!n) return [0, -1];
  const first = pageAtY(layout, top);
  const last = pageAtY(layout, bottom);
  return [Math.max(0, first - around), Math.min(n - 1, last + around)];
}

/** Where height `y` is, as a page and how far down it (0..1; a gap counts as the end of the page above). */
export function locate(layout: Layout, y: number): { page: number; offset: number } {
  const page = pageAtY(layout, y);
  const h = layout.heights[page] ?? 1;
  return { page, offset: Math.min(1, Math.max(0, (y - (layout.tops[page] ?? 0)) / h)) };
}

/** The height of a point `offset` (0..1) down a page. */
export const yOf = (layout: Layout, page: number, offset: number) => (layout.tops[page] ?? 0) + offset * (layout.heights[page] ?? 0);

/** Left edge of a page, centered in content `contentWidth` wide. */
export const leftOf = (layout: Layout, page: number, contentWidth: number) =>
  Math.round((Math.max(contentWidth, layout.width) - (layout.widths[page] ?? 0)) / 2);

export const MIN_SCALE = 0.25;
export const MAX_SCALE = 6;
export const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

/** The scale at which a page fills the view's width, or fits in it whole. */
export function fitScale(mode: "fit-width" | "fit-page", page: PageSize, view: { width: number; height: number }, margin = PAGE_MARGIN): number {
  const width = Math.max(50, view.width - 2 * margin);
  const byWidth = width / page.width;
  if (mode === "fit-width") return clampScale(byWidth);
  const height = Math.max(50, view.height - 2 * margin);
  return clampScale(Math.min(byWidth, height / page.height));
}

/** Steps of "zoom in" and "zoom out". */
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6];
export function zoomStep(scale: number, direction: 1 | -1): number {
  if (direction > 0) return STEPS.find((s) => s > scale + 0.001) ?? MAX_SCALE;
  return [...STEPS].reverse().find((s) => s < scale - 0.001) ?? MIN_SCALE;
}
