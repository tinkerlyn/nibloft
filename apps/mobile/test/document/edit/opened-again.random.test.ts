import { describe, expect, it } from "vitest";
import { openTracked } from "../../../src/document/edit/moves";
import { walk, type Again, type Repair } from "../../../src/reuse/document-walk-fixtures";

/**
 * Random walks of a page that is closed and opened again now and then, also killed between a read and its repair, beside the
 * same walk with the page left open (packages/document-model/test/waits-walk.ts; the README, "The loss walks").
 *
 * `AGAIN_SEEDS` and `AGAIN_FIRST_SEED` (1) run more seeds to compare, and print in how many the two end alike, and in how
 * many text is lost or there twice with only one of them.
 */
const SEEDS = Number(process.env.AGAIN_SEEDS ?? 0);
const FIRST = Number(process.env.AGAIN_FIRST_SEED ?? 1);

const again: Again = (start, rows) => {
  const stored = rows.map(({ bytes, own, held }, index) => ({
    bytes,
    origin: own ? "local" : "remote",
    acknowledged: held ? 1 : 0,
    sequence: index + 1,
    server: false,
  }));
  const { doc, tracker, known, broken, aside } = openTracked(start, stored);
  if (broken || !known || aside.length) throw new Error("The page does not open whole.");
  return { doc, tracker, known };
};
/** Each kind of walk: a page that takes edits or one that waits, with some of its rows sent between the reads or none. */
const KINDS = [
  ["takes edits, nothing sent", { waits: "settle", sends: false }],
  ["takes edits, some rows sent", { waits: "settle", sends: true }],
  ["waits, nothing sent", { waits: "keep", sends: false }],
  ["waits, some rows sent", { waits: "keep", sends: true }],
] as const satisfies [string, { waits: Repair; sends: boolean }][];
const ends = (seeds: readonly number[], kind: { waits: Repair; sends: boolean }) =>
  seeds.map((seed) => ({ seed, opened: walk(seed, { ...kind, again }), open: walk(seed, { ...kind, stays: true }) }));
const more = (a: string, b: string) => [...a].some((char) => !b.includes(char));

describe("a page opened again ends as one that stayed open", () => {
  it.each(KINDS)("it %s: no text is lost by it, and little shows twice", (_, kind) => {
    const all = ends(
      Array.from({ length: 200 }, (_, index) => index + 1),
      kind,
    );
    expect(all.filter(({ opened, open }) => more(opened.lost, open.lost)).map(({ seed }) => seed)).toEqual([]);
    // What is left comes from repairs stored before: their notes are not (the README, "Not yet supported").
    expect(all.filter(({ opened, open }) => more(opened.twice, open.twice)).length).toBeLessThanOrEqual(5);
  });

  it.runIf(SEEDS)("compared", { timeout: 1_800_000 }, () => {
    for (const [name, kind] of KINDS) {
      const all = ends(
        Array.from({ length: SEEDS }, (_, index) => FIRST + index),
        kind,
      );
      const alike = all.filter(({ opened, open }) => JSON.stringify(opened.lines) === JSON.stringify(open.lines)).length;
      const counts = (["lost", "twice"] as const).map((what) => {
        const [here, there] = [
          all.filter(({ opened, open }) => more(opened[what], open[what])),
          all.filter(({ opened, open }) => more(open[what], opened[what])),
        ];
        return `${what} opened again ${all.filter(({ opened }) => opened[what]).length}, left open ${all.filter(({ open }) => open[what]).length}, only opened again ${here.length} (${here
          .slice(0, 8)
          .map(({ seed }) => seed)
          .join(" ")}), only left open ${there.length}`;
      });
      console.log(`${name}: ${alike} of ${all.length} end alike; ${counts.join("; ")}`);
    }
  });
});
