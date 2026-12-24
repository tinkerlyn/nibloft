import { describe, expect, test } from "vitest";
import { walk, type Repair } from "./waits-walk";

/**
 * Random walks of a page that waits: the iPad edits, then takes no edits while it reads what three browsers did, once or
 * more, and repairs with `settle: false`; then it is whole, and repairs as any page does. Every character of a walk is a
 * different one, so that at the end each can be looked for: gone though nobody deleted it, or there twice.
 *
 * `WAITS_SEEDS` and `WAITS_FIRST_SEED` (1) run more seeds to compare, each with and without rows sent while the page
 * waits, and print in how many text was lost, is there twice, or was taken off the page by a repair that settles: with no
 * repair while the page waits ("none"), with one that settles ("settle", what a page that does not wait does when it reads
 * as often) and as built ("keep").
 */
const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const SEEDS = Number(env.WAITS_SEEDS ?? 0);
const FIRST = Number(env.WAITS_FIRST_SEED ?? 1);
describe("a page that waits, repaired with `settle: false`", () => {
  // Each lost text while such a repair took no note of text the iPad itself had hidden (`keptCopies`), and the last six, and
  // the last one, while it did not note what the server held by then for the next repair (`serverHolds`).
  test.each([
    [
      false,
      [
        396, 941, 1156, 2200, 2381, 3190, 5395, 5604, 6300, 7798, 8160, 8300, 9641, 9779, 10355, 10685, 10878, 10954, 11574, 12025, 12288, 12344, 13089, 13245,
        14349, 14641, 15250, 15484, 15808, 15985, 16420, 16899, 17519, 17648, 18917, 19823, 1769, 2536, 3260, 3889, 6169, 8995,
      ],
    ],
    [
      true,
      [
        100835, 102024, 102195, 103846, 103917, 104494, 110303, 110348, 110512, 110713, 111498, 111791, 111887, 113008, 113224, 113636, 114104, 115059, 115984,
        117892, 117959, 120053, 120617, 123173, 3889,
      ],
    ],
  ])("loses nothing in seeds that lost text (rows sent while it waits: %s)", (sends, seeds) => {
    expect(seeds.filter((seed) => walk(seed, { waits: "keep", sends }).lost)).toEqual([]);
  });

  test("takes no text off the page", () => {
    const seeds = Array.from({ length: 300 }, (_, index) => index + 1);
    expect(seeds.filter((seed) => walk(seed, { waits: "keep", sends: seed % 2 === 0 }).fewer)).toEqual([]);
  });

  test.runIf(SEEDS)("compared with no repair and with one that settles", { timeout: 1_800_000 }, () => {
    for (const sends of [false, true]) {
      const seeds = Array.from({ length: SEEDS }, (_, index) => FIRST + index);
      const ends = seeds.map((seed) => ({
        none: walk(seed, { waits: "none", sends }),
        settle: walk(seed, { waits: "settle", sends }),
        keep: walk(seed, { waits: "keep", sends }),
      }));
      for (const what of ["lost", "twice", "taken"] as const) {
        const more = (repair: Repair, than: Repair) =>
          seeds.filter((_, index) => [...ends[index]![repair][what]].some((char) => !ends[index]![than][what].includes(char)));
        const all = (["none", "settle", "keep"] as const).map((repair) => `${repair} ${ends.filter((end) => end[repair][what]).length}`);
        const [here, there, beyond] = [more("keep", "none"), more("none", "keep"), more("keep", "settle")];
        console.log(
          `${sends ? "sent while it waits" : "not sent"}, ${what} in: ${all.join(", ")}; keep and not none ${here.length} (${here.slice(0, 8).join(" ")}), none and not keep ${there.length}, keep and not settle ${beyond.length} (${beyond.slice(0, 8).join(" ")})`,
        );
      }
    }
  });
});
