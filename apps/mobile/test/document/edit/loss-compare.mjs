/**
 * node loss-compare.mjs CHANGE.jsonl MAIN.jsonl [--show N]
 *
 * Compares two versions of the sources on the same seeds of one loss walk (`loss.random.test.ts`,
 * `loss-closed.random.test.ts` or `loss-moves.random.test.ts`), each run with `NIBLOFT_LOSS_OUT`, and lists the seeds
 * where the first is worse than the second, and where it is better: by `faults` in loss-judge.ts, and in the first two
 * walks also by the words only one version ends with, on the server or in the recovery text (`missing` from the other).
 *
 * A seed whose steps came out the same is compared word by word. One whose steps came out differently is judged by its
 * own end, so it is worse when it has a kind of fault the other version's end has not; it is marked with a `*`. What a
 * version does decides which steps follow (a read-only page takes no typing), so such a seed is one to look at, with
 * `--show`, before it counts as a fault of the change. For the closed walk it also counts the seeds where only one
 * version has a word before the page is opened again, which is no fault: it is sent once the page opens. `--show N`
 * prints the first N worse seeds. Exits with 1 when a seed is worse, a seed failed with an error, or a seed is only in
 * one file.
 */
import { readFileSync } from "node:fs";
import { faults, words } from "./loss-judge.ts";

const args = process.argv.slice(2);
const flag = args.indexOf("--show");
const show = flag < 0 ? 0 : Number(args.splice(flag, 2)[1]);
const [change, main] = args.map((path) => {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  return new Map(lines.map((line) => JSON.parse(line)).map((line) => [line.seed, line]));
});
if (!change || !main) throw new Error("Usage: node loss-compare.mjs CHANGE.jsonl MAIN.jsonl [--show N]");

const stats = { "same steps": 0, "other steps": 0, "failed with an error": 0, "only in one file": 0 };
const worse = new Map();
const better = new Map();
const totals = { change: {}, main: {} };
const note = (map, kind, seed) => map.set(kind, [...(map.get(kind) ?? []), seed]);
const without = (some, others) => some.filter((word) => !others.includes(word));
/** The words on the server or in the recovery text, without the ones somebody had deleted. */
const kept = (line, { server, recovered } = line) =>
  without([...new Set([...words(server).keys(), ...words(recovered).keys()])], [...line.webDeleted, ...faults(line).back]);
const other = new Set();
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
  const same = JSON.stringify(a.steps) === JSON.stringify(b.steps);
  stats[same ? "same steps" : "other steps"]++;
  if (!same) other.add(seed);
  const [mine, theirs] = [faults(a), faults(b)];
  for (const kind of Object.keys(mine)) {
    if (mine[kind].length) totals.change[kind] = (totals.change[kind] ?? 0) + 1;
    if (theirs[kind].length) totals.main[kind] = (totals.main[kind] ?? 0) + 1;
    if (same ? without(mine[kind], theirs[kind]).length : mine[kind].length && !theirs[kind].length) note(worse, kind, seed);
    if (same ? without(theirs[kind], mine[kind]).length : theirs[kind].length && !mine[kind].length) note(better, kind, seed);
  }
  for (const count of ["requests", "idle"]) {
    if (a[count] === undefined || b[count] === undefined) continue;
    totals.change[count] = (totals.change[count] ?? 0) + a[count];
    totals.main[count] = (totals.main[count] ?? 0) + b[count];
  }
  if (a.verdict) continue;
  if (without(kept(b), [...kept(a), ...mine.back]).length) note(worse, "missing", seed);
  if (without(kept(a), [...kept(b), ...theirs.back]).length) note(better, "missing", seed);
  if (a.whileClosed && b.whileClosed) {
    const [early, late] = [kept(a, a.whileClosed), kept(b, b.whileClosed)];
    if (without(late, early).length) closed["only main"].push(seed);
    if (without(early, late).length) closed["only the change"].push(seed);
  }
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
  for (const [kind, seeds] of map) console.log(`  ${kind}: ${seeds.length} [${seeds.map((seed) => `${seed}${other.has(seed) ? "*" : ""}`).join(", ")}]`);
}
for (const seed of [...new Set([...worse.values()].flat())].slice(0, show)) {
  const [a, b] = [change.get(seed), main.get(seed)];
  const from = other.has(seed) ? a.steps.findIndex((step, i) => step !== b.steps[i]) : a.steps.length;
  const shared = from < 0 ? a.steps.length : from;
  console.log(`\nseed ${seed}${a.mode ? `, ${a.mode}, loss: ${a.loss}` : ""}\n  ${a.steps.slice(0, shared).join("\n  ")}`);
  if (a.shown) console.log(`  shown ${a.shown}\n  after the loss ${a.floor}`);
  for (const [name, line] of [
    ["change", a],
    ["main", b],
  ]) {
    for (const step of line.steps.slice(shared)) console.log(`  ${name} alone: ${step}`);
    for (const check of line.checks ?? []) console.log(`  ${name}, ${check}`);
    console.log(`  ${name}: server ${JSON.stringify(line.server)}, recovery text ${JSON.stringify(line.recovered)}, ${JSON.stringify(faults(line))}`);
  }
}
process.exitCode = worse.size || stats["failed with an error"] || stats["only in one file"] ? 1 : 0;
