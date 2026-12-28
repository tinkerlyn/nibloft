/**
 * What one formula cell may still compute. A formula is computed on a server that serves everybody, by a single thread,
 * so each cell has an allowance: every step, item of a list and character of a text takes some of it.
 *
 * It is counted from the formula and its values only, never from time, from other cells or from what was computed
 * before, so that the server, the browser and the iPad agree on a cell that goes over it. A unit is about a nanosecond
 * on a server. Changing a price or the allowance changes results: see DATABASE_EVALUATOR_REVISION.
 */
export interface FormulaWork<Pattern = unknown> {
  left: number;
  /** How much of it regular expressions may still take. */
  patternsLeft: number;
  /** The regular expressions this cell has used. */
  patterns?: Map<string, Pattern>;
  /** The dates this cell has read. */
  dates?: Set<number>;
  /** The days whose time difference this cell has looked up, in blocks of four, with the lookups it paid for each. */
  days?: Map<number, number>;
  /** The cell is computed: others can take over its patterns, with what was learnt about them. */
  done: boolean;
}

/**
 * The allowance of a cell, and how much of it all its regular expressions may take together. docs/DATABASES.md says what
 * it is measured on.
 */
export const CELL_WORK = 30_000_000;
export const PATTERNS_WORK = 10_000_000;

/**
 * Finding the time difference of days a cell hasn't met yet. The calendar keeps those of the last 8,192 blocks of days
 * for all cells: what counts many cells together can count these once (TakenWork).
 */
export const NEW_DAYS = 10_000;

/** What a cell took: its units, and among them the lookups of days, by block. */
export interface TakenWork {
  units: number;
  days?: ReadonlyMap<number, number>;
}

export const formulaWork = (): FormulaWork<never> => ({ left: CELL_WORK, patternsLeft: PATTERNS_WORK, patterns: undefined, dates: undefined, days: undefined, done: false });

export function endFormulaWork(work: FormulaWork) {
  work.done = true;
  work.patterns?.clear();
}

/** Needles longer than this are searched here: an engine's own search can take their length times the text's. */
const LONG_NEEDLE = 64;

/** Like repeated `text.indexOf(needle, from)`, but in proportion to the lengths of both texts whatever they hold. */
export function textFinder(text: string, needle: string): (from: number) => number {
  if (needle.length <= LONG_NEEDLE) return (from) => text.indexOf(needle, from);
  // Knuth, Morris and Pratt: for each place of the needle, how much of its start ends there.
  const overlap = new Int32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i++) {
    const c = needle.charCodeAt(i);
    while (k > 0 && needle.charCodeAt(k) !== c) k = overlap[k - 1]!;
    if (needle.charCodeAt(k) === c) k++;
    overlap[i] = k;
  }
  return (from) => {
    for (let i = from, k = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      while (k > 0 && needle.charCodeAt(k) !== c) k = overlap[k - 1]!;
      if (needle.charCodeAt(k) === c) k++;
      if (k === needle.length) return i - k + 1;
    }
    return -1;
  };
}

/** Like `text.split(needle)`. */
export function splitText(text: string, needle: string): string[] {
  if (needle.length <= LONG_NEEDLE) return text.split(needle);
  const find = textFinder(text, needle);
  const parts: string[] = [];
  let from = 0;
  for (let at = find(0); at >= 0; at = find(from)) {
    parts.push(text.slice(from, at));
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return parts;
}

/** What searching for a text takes. The shortest ones are looked for wherever their first letter is. */
export function searchWork(text: string, needle: string): number {
  if (needle.length > LONG_NEEDLE) return 5 * (text.length + needle.length);
  return needle.length > 1 && needle.length < 7 ? 4 * text.length : text.length;
}

const letterOrDigit = (c: number) => (c >= 97 && c <= 122 ? 1 : c >= 48 && c <= 57 ? 2 : 0);
const lower = (c: number) => (c >= 65 && c <= 90 ? c + 32 : c);

const PIECE = 256;

/**
 * What comparing two texts in the order of a language takes: usually no more than their common start. Only two different
 * unaccented letters are sure to settle it there; accents, digits and marks can make it read on.
 */
export function compareWork(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  let i = 0;
  let x = 0;
  let y = 0;
  for (;;) {
    // A common start is quicker to find in pieces, which the engine compares at once.
    while (i + PIECE <= length && a.slice(i, i + PIECE) === b.slice(i, i + PIECE)) i += PIECE;
    const end = Math.min(i + PIECE, length);
    while (i < end && (x = lower(a.charCodeAt(i))) === (y = lower(b.charCodeAt(i)))) i++;
    if (i < end || i === length) break;
  }
  if (i < length && !(letterOrDigit(x) === 1 && letterOrDigit(y) === 1)) i = length;
  return 150 + 5 * i;
}
