import type { Db } from "./db/index.js";

/**
 * How well pages, files and notes match the words searched, told from what is in each of them alone.
 *
 * FTS5's own score (bm25) also counts how often a word occurs in the whole index and how long its texts are on average. The
 * index is one for everybody, and a score should depend on the page alone. The occurrences in a text are worked out from two
 * of those scores and counted again with fixed numbers: the same formula, the same weights for the columns.
 */

/** The constants of FTS5's bm25. */
const K1 = 1.2;
const B = 0.75;
/** The length of an ordinary text, in words, in place of the average one of the index. */
const ORDINARY = 150;

/** The full-text indexes: of pages, of attached files, and of the notes on them. */
export const SEARCH_INDEXES = { pages: "pages_fts", files: "attachments_fts", notes: "annotations_fts" } as const;
export type SearchSource = keyof typeof SEARCH_INDEXES;

/** The numbers in a record of FTS5: seven bits in each byte, the high bit set while more follow. */
function numbers(record: Buffer): number[] {
  const found: number[] = [];
  let value = 0;
  for (const byte of record) {
    value = value * 128 + (byte & 127);
    if (byte < 128) {
      found.push(value);
      value = 0;
    }
  }
  return found;
}
const sum = (values: number[]) => values.reduce((all, value) => all + value, 0);

/** Of these lines of an index, all of which match: how well, by line. `more` are occurrences that aren't in the index, for each term. */
export function relevance(
  db: Db,
  source: SearchSource,
  weights: readonly number[],
  terms: readonly string[],
  lines: readonly number[],
  more?: ReadonlyMap<number, readonly number[]>,
): Map<number, number> {
  const scores = new Map<number, number>(lines.map((line) => [line, 0]));
  if (!lines.length) return scores;
  const table = SEARCH_INDEXES[source];
  const [count = 0, ...totals] = numbers(db.$client.prepare<[], Buffer>(`SELECT block FROM ${table}_data WHERE id = 1`).pluck().get()!);
  const average = sum(totals) / count;
  const wanted = JSON.stringify(lines);
  const lengths = new Map(
    (db.$client.prepare(`SELECT id, sz FROM ${table}_docsize WHERE id IN (SELECT value FROM json_each(?))`).raw().all(wanted) as [number, Buffer][]).map(
      ([line, sizes]) => [line, sum(numbers(sizes))],
    ),
  );
  // "+rowid": the matches are read in one pass, not looked up one by one.
  const scored = db.$client
    .prepare(
      `SELECT rowid, bm25(${table}, ${weights.join(", ")}) AS whole, bm25(${table}, ${weights.map((weight) => weight / 2).join(", ")}) AS half
         FROM ${table} WHERE ${table} MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
    )
    .raw();
  for (const [index, term] of terms.entries()) {
    const occurrences = new Map<number, number>();
    for (const [line, whole, half] of scored.all(term, wanted) as [number, number, number][]) {
      if (!whole) continue;
      // Each is rarity * f / (f + k), with half of f in the second: their quotient has no rarity in it.
      const quotient = half / whole;
      const k = K1 * (1 - B + (B * lengths.get(line)!) / average);
      occurrences.set(line, Math.round((k * (2 * quotient - 1)) / (1 - quotient)));
    }
    for (const line of lines) {
      const f = (occurrences.get(line) ?? 0) + (more?.get(line)?.[index] ?? 0);
      scores.set(line, scores.get(line)! + f / (f + K1 * (1 - B + (B * lengths.get(line)!) / ORDINARY)));
    }
  }
  return scores;
}
