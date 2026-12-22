/**
 * node loss-compare.mjs CHANGE.jsonl MAIN.jsonl [--show N]
 *
 * Compares two versions of the sources on the same seeds of one loss walk (`loss.random.test.ts` or
 * `loss-closed.random.test.ts`), each run with `NIBLOFT_LOSS_OUT`, and lists the seeds where the first is worse than the
 * second, and where it is better: by `judge` in loss-judge.ts, and by the words the person saw last, the browser's
 * included, that only one version keeps (`gone`). Seeds whose steps came out differently with the two versions are
 * counted, not compared. For the closed walk it also counts the seeds where only one version has a word before the page
 * is opened again, which is no fault: it is sent once the page opens. `--show N` prints the first N worse seeds.
 * Exits with 1 when a seed is worse, a seed failed with an error, or a seed is only in one file.
 */
import { readFileSync } from "node:fs";
import { judge, words } from "./loss-judge.ts";

const args = process.argv.slice(2);
const flag = args.indexOf("--show");
const show = flag < 0 ? 0 : Number(args.splice(flag, 2)[1]);
const [change, main] = args.map((path) => {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  return new Map(lines.map((line) => JSON.parse(line)).map((line) => [line.seed, line]));
});
if (!change || !main) throw new Error("Usage: node loss-compare.mjs CHANGE.jsonl MAIN.jsonl [--show N]");

const stats = { compared: 0, "steps differ": 0, "failed with an error": 0, "only in one file": 0 };
const worse = new Map();
const better = new Map();
const totals = { change: {}, main: {} };
const note = (map, kind, seed) => map.set(kind, [...(map.get(kind) ?? []), seed]);
/** The words the person saw last, without the ones the browser deleted, that are on the server or in the recovery text. */
const kept = (line, { server, recovered } = line) => {
  const [there, saved] = [words(server), words(recovered)];
  return [...words(line.shown).keys()].filter((word) => !line.webDeleted.includes(word) && (there.has(word) || saved.has(word)));
};
const without = (some, others) => some.filter((word) => !others.includes(word));
const closed = { "only main": [], "only the change": [] };
for (const seed of [...new Set([...change.keys(), ...main.keys()])].sort((a, b) => a - b)) {
  const [a, b] = [change.get(seed), main.get(seed)];
  if (!a || !b) {
    stats["only in one file"]++;
    continue;
  }
  if (a.error || b.error) {
    stats["failed with an error"]++;
    console.log(`seed ${seed}: ${a.error ? `change: ${a.error}` : `main: ${b.error}`}`);
    continue;
  }
  if (JSON.stringify(a.steps) !== JSON.stringify(b.steps)) {
    stats["steps differ"]++;
    continue;
  }
  stats.compared++;
  const [mine, theirs] = [a, b].map((line, i, both) => ({ ...judge(line), gone: without(kept(both[1 - i]), kept(line)) }));
  for (const kind of Object.keys(mine)) {
    if (mine[kind].length) totals.change[kind] = (totals.change[kind] ?? 0) + 1;
    if (theirs[kind].length) totals.main[kind] = (totals.main[kind] ?? 0) + 1;
    if (without(mine[kind], theirs[kind]).length) note(worse, kind, seed);
    if (without(theirs[kind], mine[kind]).length) note(better, kind, seed);
  }
  if (a.whileClosed && b.whileClosed) {
    const [early, late] = [kept(a, a.whileClosed), kept(b, b.whileClosed)];
    if (without(late, early).length) closed["only main"].push(seed);
    if (without(early, late).length) closed["only the change"].push(seed);
  }
  totals.change.requests = (totals.change.requests ?? 0) + a.requests;
  totals.main.requests = (totals.main.requests ?? 0) + b.requests;
}
for (const [name, count] of Object.entries(stats)) console.log(`${name}: ${count}`);
for (const [name, counts] of Object.entries(totals)) console.log(`${name}: ${JSON.stringify(counts)}`);
for (const [name, seeds] of Object.entries(closed))
  if (seeds.length) console.log(`a word before the page is opened again, ${name}: ${seeds.length} [${seeds.join(", ")}]`);
const distinct = (map) => new Set([...map.values()].flat()).size;
for (const [name, map] of [
  ["WORSE than main", worse],
  ["better than main", better],
]) {
  console.log(`${name}: ${distinct(map)} seeds`);
  for (const [kind, seeds] of map) console.log(`  ${kind}: ${seeds.length} [${seeds.join(", ")}]`);
}
for (const seed of [...new Set([...worse.values()].flat())].slice(0, show)) {
  const [a, b] = [change.get(seed), main.get(seed)];
  console.log(`\nseed ${seed}, ${a.mode}, loss: ${a.loss}\n  ${a.steps.join("\n  ")}`);
  console.log(`  shown ${a.shown}\n  after the loss ${a.floor}`);
  for (const [name, line] of [
    ["change", a],
    ["main", b],
  ]) {
    console.log(`  ${name}: server ${JSON.stringify(line.server)}, recovery text ${JSON.stringify(line.recovered)}, ${JSON.stringify(judge(line))}`);
  }
}
process.exitCode = worse.size || stats["failed with an error"] || stats["only in one file"] ? 1 : 0;
