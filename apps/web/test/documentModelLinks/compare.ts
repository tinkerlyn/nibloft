import { current, inFull, show, type Model } from "./world";
import type { End, Kind, Run } from "./runs";

/*
 * Plays each run with this checkout's document model ("now") and with another commit's ("then"), and counts. Two
 * questions, as one alone misses faults:
 * - Does the page end as it does for the same link stored in full (with this checkout's model)? The distance is the
 *   number of characters whose link differs. This misses a fault that a full link has too.
 * - Is each letter linked as it was when it was typed, or stored at first? Not asked of the runs of kind `links`: they
 *   change links on purpose.
 */
export type Totals = Record<string, number>;
export type Comparison = { totals: Totals; found: Record<string, { run: string; then: string[]; now: string[]; full: string[] }[]> };

const text = ({ seen }: End) => seen.map(([character]) => character).join("");
const sorted = (end: End) =>
  [...text(end)]
    .filter((character) => !"\n# \u25a1".includes(character))
    .sort()
    .join("");
function distance(end: End, full: End) {
  if (text(end) !== text(full)) return Infinity;
  return end.seen.filter(([, link], n) => link !== full.seen[n]![1]).length;
}
const more = (one: string, other: string) => [...one].some((letter) => !other.includes(letter));

export function compare(runs: Iterable<Run | null>, kind: Kind, then: Model): Comparison {
  const totals: Totals = {};
  const found: Comparison["found"] = {};
  for (const run of runs) {
    if (!run) continue;
    const ends = {
      then: run.play(run.old, then),
      now: run.play(run.old, current),
      full: run.play(inFull(run.old), current),
      fullThen: run.play(inFull(run.old), then),
    };
    const count = (what: string, holds = true) => {
      const key = `${run.pair}: ${what}`;
      totals[key] = (totals[key] ?? 0) + Number(holds);
      if (holds && /WORSE|better|differs/.test(what))
        (found[key] ??= []).push({ run: run.name, then: show(ends.then.seen), now: show(ends.now.seen), full: show(ends.full.seen) });
    };
    count("runs");
    const far = { then: distance(ends.then, ends.full), now: distance(ends.now, ends.full) };
    count("old link ends unlike a full one, then", far.then > 0);
    count("old link ends unlike a full one, now", far.now > 0);
    count("old link further from a full one: WORSE", far.now > far.then);
    count("old link nearer to a full one: better", far.now < far.then);
    count("old link: text differs", text(ends.now) !== text(ends.then));
    count("full link: bytes differ", Buffer.compare(ends.full.bytes, ends.fullThen.bytes) !== 0);
    count("full link: page differs", JSON.stringify(ends.full.seen) !== JSON.stringify(ends.fullThen.seen));
    if (kind === "links") continue;
    count("old link: text differs, the same letters in another order", text(ends.now) !== text(ends.then) && sorted(ends.now) === sorted(ends.then));
    for (const [link, was, is] of [
      ["old", ends.then, ends.now],
      ["full", ends.fullThen, ends.full],
    ] as const)
      for (const [what, name] of [
        ["plain", "a linked letter ends plain"],
        ["hole", "a linked letter ends as a hole in the link"],
        ["linked", "a plain letter ends linked"],
        ["gone", "a letter nobody deleted is gone"],
        ["back", "a deleted letter is back"],
        ["twice", "a letter is there twice"],
      ] as const) {
        count(`${link} link: ${name}, then`, !!was[what]);
        count(`${link} link: ${name}, now`, !!is[what]);
        count(`${link} link: ${name}: WORSE`, more(is[what], was[what]));
        count(`${link} link: ${name}: better`, more(was[what], is[what]));
      }
  }
  return { totals, found };
}
