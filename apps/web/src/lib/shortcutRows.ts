/**
 * How the compact sidebar shortcuts are spread over rows. `count` buttons, at most `perRow` of which fit in a row
 * at the current width: as few rows as possible, and the buttons shared out evenly between them, the larger rows
 * first (8 with room for 6 → 4 + 4; 7 → 4 + 3; 13 → 5 + 4 + 4). No row is left short, so none has an empty slot.
 */
export function balanceShortcutRows(count: number, perRow: number): number[] {
  const total = Math.max(0, Math.floor(count));
  if (total === 0) return [];
  const fit = Number.isFinite(perRow) ? Math.max(1, Math.floor(perRow)) : 1;
  const rows = Math.ceil(total / fit);
  const base = Math.floor(total / rows);
  const larger = total % rows;
  return Array.from({ length: rows }, (_, index) => base + (index < larger ? 1 : 0));
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a;
}

/**
 * A grid that gives every row the full width: `columns` equal tracks, and the buttons of a row span
 * `columns / size` of them. `spans[i]` is the span of the i-th button, row by row, in the order of `rows`.
 */
export function shortcutGrid(rows: readonly number[]): { columns: number; spans: number[] } {
  const sizes = rows.filter((size) => size > 0);
  if (sizes.length === 0) return { columns: 1, spans: [] };
  const columns = sizes.reduce((acc, size) => (acc / gcd(acc, size)) * size, 1);
  return { columns, spans: sizes.flatMap((size) => Array<number>(size).fill(columns / size)) };
}

/** How many buttons of at least `minWidth` fit in a row of `width`, `gap` apart; at least `floor`. */
export function shortcutsPerRow(width: number, minWidth: number, gap: number, floor = 1): number {
  if (!(width > 0) || !(minWidth > 0)) return Math.max(1, floor);
  return Math.max(1, floor, Math.floor((width + gap) / (minWidth + gap)));
}
