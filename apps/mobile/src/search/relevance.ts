import { SEARCH_WEIGHTS } from "../reuse/search";
import type { ReadTransaction, Task } from "../storage";

// How well pages match the words searched, told from what is in each of them alone: the server's rule
// (apps/server/src/search-relevance.ts), with the same numbers. FTS5's own score (bm25) also counts how often a word
// occurs in the whole index and how long its texts are on average, which on a device depends on what it has downloaded.
// The occurrences in a page are worked out from two of those scores and counted again with fixed numbers.
// test/search/parity-real-server.test.mjs keeps both in step.

/** The constants of FTS5's bm25. */
const K1 = 1.2;
const B = 0.75;
/** The length of an ordinary text, in words, in place of the average one of the index. */
const ORDINARY = 150;

/** The numbers in a record of FTS5: seven bits in each byte, the high bit set while more follow. */
function numbers(record: Uint8Array): number[] {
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

/** Of these rows of the page index, all of which match the full-text query: how well, by row. Stops early once cancelled. */
export function* relevance(tx: ReadTransaction, match: string, rows: readonly number[], signal?: AbortSignal): Task<Map<number, number>> {
  const scores = new Map(rows.map((row) => [row, 0]));
  if (!rows.length) return scores;
  const [totals] = yield* tx.all<{ block: Uint8Array }>("SELECT block FROM replica_search_data WHERE id = 1");
  if (signal?.aborted) return scores;
  const [count = 0, ...lengthsOfAll] = numbers(totals!.block);
  const average = sum(lengthsOfAll) / count;
  const wanted = JSON.stringify(rows);
  const lengths = new Map(
    (yield* tx.all<{ id: number; sz: Uint8Array }>("SELECT id, sz FROM replica_search_docsize WHERE id IN (SELECT value FROM json_each(?))", [wanted])).map(
      ({ id, sz }) => [id, sum(numbers(sz))],
    ),
  );
  const { title, body, cells } = SEARCH_WEIGHTS;
  for (const term of match.match(/"[^"]+"\*?/g) ?? []) {
    if (signal?.aborted) return scores;
    // "+rowid": the matches are read in one pass, not looked up one by one.
    const scored = yield* tx.all<{ rowid: number; whole: number; half: number }>(
      `SELECT rowid, bm25(replica_search, ${title}, ${body}, ${cells}) AS whole, bm25(replica_search, ${title / 2}, ${body / 2}, ${cells / 2}) AS half
         FROM replica_search WHERE replica_search MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
      [term, wanted],
    );
    for (const { rowid, whole, half } of scored) {
      if (!whole) continue;
      const length = lengths.get(rowid)!;
      // Each is rarity * f / (f + k), with half of f in the second: their quotient has no rarity in it.
      const quotient = half / whole;
      const k = K1 * (1 - B + (B * length) / average);
      const f = Math.round((k * (2 * quotient - 1)) / (1 - quotient));
      scores.set(rowid, scores.get(rowid)! + f / (f + K1 * (1 - B + (B * length) / ORDINARY)));
    }
  }
  return scores;
}
