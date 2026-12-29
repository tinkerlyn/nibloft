import { space } from "../../design/tokens";
import type { Range } from "../table/window";

/** Space between two columns. Web: apps/web/src/database/BoardView.tsx `gap-3`. */
export const columnGap = space[3];
/** A column's width at the standard text size. Web: `w-64` (256). */
const baseColumnWidth = 264;
/** Cards a cell of a row of columns shows at first, and how many more each "Show more" adds (the web adds 50). */
export const laneBatch = { first: 20, more: 50 } as const;

/**
 * A column's width: the web's at the standard text size, wider as the text grows, and never wider than the pane, so
 * that a column stays readable at the largest accessibility sizes.
 */
export function boardColumnWidth(paneWidth: number, scale: number) {
  const wanted = Math.round(baseColumnWidth * Math.min(Math.max(1, scale), 2.4));
  return Math.max(200, Math.min(wanted, paneWidth - 2 * columnGap));
}

/** The column under a point of the board (`x` from the board's left edge), given how far the columns are scrolled. */
export function columnAt(x: number, scrollX: number, width: number, count: number) {
  if (!count) return -1;
  const index = Math.floor((x + scrollX) / (width + columnGap));
  return Math.max(0, Math.min(count - 1, index));
}

/** As `columnAt`, for a card: -1 beside the columns, where it can be let go to leave it where it was. */
export function columnUnder(x: number, scrollX: number, width: number, count: number) {
  const index = Math.floor((x + scrollX) / (width + columnGap));
  return x + scrollX < 0 || index >= count ? -1 : index;
}

export type Edges = { top: number; bottom: number };

/**
 * The gap between the cards of a column that a point is nearest to, and where the line that marks it goes. `shown`: the
 * places of the cards that are drawn, in order: one that is out of sight has no edges. Web: `dropSpot` in ordering.tsx.
 */
export function gapAt(y: number, shown: readonly number[], edges: (index: number) => Edges | undefined): { index: number; line: number } | undefined {
  let low = 0;
  let high = shown.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const card = edges(shown[mid]!);
    if (card && y < (card.top + card.bottom) / 2) high = mid;
    else low = mid + 1;
  }
  const above = low > 0 ? edges(shown[low - 1]!) : undefined;
  const below = low < shown.length ? edges(shown[low]!) : undefined;
  if (!above && !below) return;
  const index = below ? shown[low]! : shown[low - 1]! + 1;
  return { index, line: above && below ? (above.bottom + below.top) / 2 : below ? below.top - 3 : above!.bottom + 3 };
}

/** The cards a column asks for: those visible, and as many again above and below, so that scrolling finds them read. */
export function columnRange(first: number, last: number, count: number): Range {
  const size = Math.max(8, last - first + 1);
  const start = Math.max(0, first - size);
  return { start, end: Math.min(count, last + 1 + size) };
}

/** How fast a drag near the left or right edge scrolls the columns (points per frame), or 0 away from the edges. */
export function edgeScroll(x: number, width: number, edge = 56, speed = 18) {
  if (x < edge) return -Math.ceil(((edge - Math.max(0, x)) / edge) * speed);
  if (x > width - edge) return Math.ceil(((Math.min(width, x) - (width - edge)) / edge) * speed);
  return 0;
}

/** The new order of a view's groups when one moves one place earlier (-1) or later (1), with the shared `moveGroup`. */
export function neighbour(keys: readonly string[], key: string, step: -1 | 1) {
  const at = keys.indexOf(key);
  const target = keys[at + step];
  return at < 0 || target === undefined ? undefined : { target, after: step === 1 };
}
