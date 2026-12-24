import { describe, expect, it } from "vitest";
import { openTracked } from "../../../src/document/edit/moves";
import { walk, type Again, type Walk } from "../../../src/reuse/document-walk-fixtures";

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
/**
 * Each kind of walk: a page that takes edits or one that waits, with some of its rows sent between the reads or none, or
 * with some that the server takes and whose reply is lost.
 */
const KINDS = [
  ["takes edits, nothing sent", { waits: "settle", sends: false }],
  ["takes edits, some rows sent", { waits: "settle", sends: true }],
  ["waits, nothing sent", { waits: "keep", sends: false }],
  ["waits, some rows sent", { waits: "keep", sends: true }],
  ["takes edits, some replies lost", { waits: "settle", sends: true, unheard: true }],
  ["waits, some replies lost", { waits: "keep", sends: true, unheard: true }],
] as const satisfies [string, Walk][];
const ends = (seeds: readonly number[], kind: Walk) =>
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

  // The page is built with what the server holds first, and only the moves of its unsent rows come from a second build. The
  // whole page in stored order, each seed of the first and the last list ended without text that nobody had deleted: those of
  // the first also on the page that stayed open, those of the last only on the one opened again, after a lost reply.
  it.each([
    [
      "with nothing sent",
      { waits: "settle", sends: false },
      [
        275, 770, 837, 1061, 1108, 1350, 1382, 1402, 1525, 1723, 1901, 2117, 2205, 3448, 3644, 3683, 3721, 3800, 3843, 3929, 4126, 4371, 4397, 4517, 4519, 4770,
        4889, 4921, 4925, 5023, 5068, 5233, 5294, 5333, 5431, 5594, 5704, 5838, 5893, 5951,
      ],
    ],
    // Here a repair had to find the copy a join made, and only the second build knew it.
    [
      "with nothing sent, and a repair that needs the copies the second build knows",
      { waits: "settle", sends: false },
      [230, 351, 703, 874, 1334, 1594, 1821, 1846, 1874],
    ],
    [
      "with some replies lost",
      { waits: "settle", sends: true, unheard: true },
      [
        67, 173, 202, 207, 304, 331, 396, 517, 566, 611, 836, 874, 987, 1025, 1061, 1070, 1071, 1154, 1176, 1211, 1221, 1281, 1293, 1409, 1525, 1591, 1672,
        1704, 1711, 1723,
      ],
    ],
  ] as const satisfies [string, Walk, number[]][])("no text is lost in seeds that lost some with another build, %s", (_, kind, seeds) => {
    expect(seeds.filter((seed) => walk(seed, { ...kind, again }).lost)).toEqual([]);
  });

  // One build keeps this text only because it settles nothing there, and shows it twice until a copy is deleted.
  it("text that only one build keeps goes on a page that stayed open too", () => {
    const all = ends([974, 2681, 5125, 5360, 5435, 5964], KINDS[0][1]);
    expect(all.filter(({ opened }) => !opened.lost)).toEqual([]);
    expect(all.map(({ opened }) => opened.lines)).toEqual(all.map(({ open }) => open.lines));
  });

  // The README, "Not yet supported", "What a repair knew is not stored": the page that stayed open knows that it left the copy.
  it.fails.each([KINDS[0], KINDS[2]])("FAULT: a copy that a repair left because its text may show nowhere else stays, on a page that %s", (_, kind) => {
    expect(walk(7001974, { ...kind, again }).lost).toBe("");
  });
  it.each([KINDS[0], KINDS[2]])("such a copy stays on a page left open, that %s", (_, kind) => {
    expect(walk(7001974, { ...kind, stays: true }).lost).toBe("");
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
