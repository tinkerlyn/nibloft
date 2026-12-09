/** Measures CPU time in database enrichment. Run from apps/server with:
 * node --expose-gc --import tsx bench/database-evaluation.ts [runs] [base checkout] [reviewed checkout]
 * ONLY selects a shape by its letter. EROWS controls the date-heavy row count.
 * Optional checkouts let all three implementations take turns over identical inputs in one process.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { databaseProperties, pages } from "../src/db/schema.js";
import { enrichRows, listProperties, listRowPages, toRow } from "../src/databases.js";

const RUNS = Number(process.argv[2] ?? 15);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-evaluation-bench-"));
const db = openDb(":memory:");
const app = await buildApp({
  db,
  config: loadConfig({ APP_SECRET: "bench-secret-0123456789", APP_URL: "http://localhost:3000", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" }),
});
const ws = await app.inject({ method: "POST", url: "/api/setup", payload: { name: "B", email: "b@example.com", password: "motdepasse-bench", locale: "fr" } });
const cookie = `nibloft_session=${ws.cookies.find((c) => c.name === "nibloft_session")!.value}`;
const workspaceId = (await app.inject({ method: "GET", url: "/api/workspaces", headers: { cookie } })).json().workspaces[0].id as string;

let rowN = 0;
function makeDb(name: string) {
  const id = `db-${name}`;
  db.insert(pages).values({ id, kind: "database", workspaceId, title: name, props: {}, position: 0 }).run();
  return id;
}
const prop = (database: string, name: string, type: string, config: object = {}) => {
  const id = `${database}.${name}`;
  db.insert(databaseProperties)
    .values({ id, databaseId: database, name, type: type as never, config, position: listProperties(db, database).length })
    .run();
  return id;
};
function rows(database: string, n: number, make: (i: number) => Record<string, unknown>, title = (i: number) => `Row ${i}`) {
  db.transaction((tx) => {
    for (let i = 0; i < n; i++)
      tx.insert(pages)
        .values({ id: `${database}.r${i}`, kind: "row", workspaceId, parentId: database, title: title(i), props: make(i), position: rowN++ })
        .run();
  });
}
const OPT = ["a", "b", "c", "d"].map((x) => ({ id: x, name: x.toUpperCase(), color: "gray" as const }));

// --- shapes ---------------------------------------------------------------------------------------------------------
const shapes: Record<string, string> = {};

// A. Habit tracker: habit tracker, 5,000 rows, 2 formulas, no relation.
{
  const d = makeDb("habit");
  prop(d, "Title", "title");
  const date = prop(d, "Date", "date");
  const habits = ["Sport", "Lecture", "Meditation", "Eau", "Sommeil", "Ecran"].map((n) => prop(d, n, "checkbox"));
  prop(d, "Score", "formula", { expression: ["Sport", "Lecture", "Meditation", "Eau", "Sommeil", "Ecran"].map((n) => `toNumber(prop("${n}"))`).join(" + ") });
  prop(d, "Progression", "formula", { expression: 'round(prop("Score") / 6 * 100) + "%"' });
  rows(d, 5000, (i) => ({
    [date]: { start: new Date(Date.UTC(2010, 0, 1) + i * 86_400_000).toISOString().slice(0, 10) },
    ...Object.fromEntries(habits.map((h, j) => [h, (i * 7 + j * 3) % 5 < 3])),
  }));
  shapes["A habit 5000r x 2 formulas"] = d;
}
// B. Formula heavy: 10,000 rows x 40 columns (25 raw, 10 formulas, 5 rollups), relation to a 2,000-row database.
{
  const t = makeDb("btarget");
  prop(t, "Title", "title");
  const tn = prop(t, "Amount", "number");
  const td = prop(t, "Due", "date");
  prop(t, "Double", "formula", { expression: 'prop("Amount") * 2' });
  rows(t, 2000, (i) => ({ [tn]: i % 97, [td]: { start: `2026-0${1 + (i % 9)}-1${i % 9}` } }));
  const d = makeDb("bheavy");
  prop(d, "Title", "title");
  const raw: string[] = [];
  for (let i = 0; i < 6; i++) raw.push(prop(d, `N${i}`, "number"));
  for (let i = 0; i < 6; i++) raw.push(prop(d, `T${i}`, "text"));
  for (let i = 0; i < 3; i++) raw.push(prop(d, `D${i}`, "date"));
  for (let i = 0; i < 4; i++) raw.push(prop(d, `S${i}`, "select", { options: OPT }));
  for (let i = 0; i < 4; i++) raw.push(prop(d, `C${i}`, "checkbox"));
  const rel = prop(d, "Rel", "relation", { databaseId: t });
  for (const [fn, target] of [
    ["sum", tn],
    ["max", tn],
    ["average", tn],
    ["earliest", td],
    ["show_original", tn],
  ] as const)
    prop(d, `Roll ${fn}`, "rollup", { relationPropertyId: rel, targetPropertyId: target, rollupFunction: fn });
  const F = [
    'prop("N0") + prop("N1") * 2',
    'round(prop("N2") / (prop("N3") + 1), 2)',
    'upper(prop("T0")) + "-" + prop("T1")',
    'if(prop("C0"), prop("N0"), prop("N1"))',
    'formatDate(prop("D0"), "YYYY-MM-DD")',
    'dateBetween(prop("D1"), prop("D2"), "days")',
    'join(map([prop("S0"), prop("S1")], upper(current)), "/")',
    'prop("F0") + prop("F1")',
    'prop("Roll sum") + prop("N4")',
    'length(prop("Rel")) + sum(prop("Rel").prop("Amount"))',
  ];
  F.forEach((e, i) => prop(d, `F${i}`, "formula", { expression: e }));
  rows(d, 10000, (i) => {
    const v: Record<string, unknown> = {};
    raw.forEach((id, k) => {
      const n = id.split(".")[1]!;
      v[id] = n.startsWith("N")
        ? (i + k) % 53
        : n.startsWith("T")
          ? `text ${i % 17} ${k}`
          : n.startsWith("D")
            ? { start: `2026-0${1 + ((i + k) % 9)}-${10 + ((i + k) % 18)}` }
            : n.startsWith("S")
              ? OPT[(i + k) % 4]!.id
              : (i + k) % 3 === 0;
    });
    v[rel] = [0, 1, 2].map((k) => `${t}.r${(i * 3 + k) % 2000}`);
    return v;
  });
  shapes["B heavy 10000r x ~40col (10 formulas, 5 rollups, relation)"] = d;
}
// C. Rollup heavy: 5,000 rows, 5 rollups (2 over formula targets), 5 links each into 5,000 targets with 3 formulas.
{
  const t = makeDb("ctarget");
  prop(t, "Title", "title");
  const a = prop(t, "A", "number");
  const b = prop(t, "B", "text");
  const c = prop(t, "C", "checkbox");
  prop(t, "FA", "formula", { expression: 'prop("A") * 2 + length(prop("B"))' });
  prop(t, "FB", "formula", { expression: 'if(prop("C"), "yes", "no")' });
  prop(t, "FC", "formula", { expression: 'dateAdd(parseDate("2026-01-31"), prop("A"), "days")' });
  rows(t, 5000, (i) => ({ [a]: i % 101, [b]: `b${i % 13}`, [c]: i % 2 === 0 }));
  const d = makeDb("crollup");
  prop(d, "Title", "title");
  const rel = prop(d, "Rel", "relation", { databaseId: t });
  for (const [fn, target] of [
    ["sum", `${t}.A`],
    ["unique", `${t}.B`],
    ["percent_checked", `${t}.C`],
    ["sum", `${t}.FA`],
    ["unique", `${t}.FB`],
    ["latest", `${t}.FC`],
  ] as const)
    prop(d, `R ${fn} ${target}`, "rollup", { relationPropertyId: rel, targetPropertyId: target, rollupFunction: fn });
  rows(d, 5000, (i) => ({ [rel]: [0, 1, 2, 3, 4].map((k) => `${t}.r${(i * 5 + k) % 5000}`) }));
  shapes["C rollup 5000r x 6 rollups x 5 links, 5000 targets"] = d;
}
// D. Relation formulas: prop("Rel").prop(...) and nested labels.
{
  const d = makeDb("drel");
  prop(d, "Title", "title");
  const rel = prop(d, "Rel", "relation", { databaseId: "db-drel" });
  const n = prop(d, "N", "number");
  prop(d, "SumRel", "formula", { expression: 'sum(prop("Rel").prop("N"))' });
  prop(d, "Labels", "formula", { expression: 'join(prop("Rel"), ", ")' });
  prop(d, "Nested", "formula", { expression: 'join(prop("Rel").prop("Rel").flat(), ", ")' });
  rows(d, 3000, (i) => ({ [n]: i % 31, [rel]: [1, 2, 3].map((k) => `db-drel.r${(i + k) % 3000}`) }));
  shapes["D relation formulas 3000r (self relation, nested labels)"] = d;
}

// E. Date-heavy: 10,000 rows, two date columns with distinct values (task list), 5 formulas over them.
{
  const d = makeDb("edates");
  prop(d, "Title", "title");
  const due = prop(d, "Due", "date");
  const made = prop(d, "Start", "date");
  prop(d, "Late", "formula", { expression: 'dateBetween(prop("Due"), today(), "days")' });
  prop(d, "Label", "formula", { expression: 'formatDate(prop("Due"), "YYYY-MM-DD HH:mm")' });
  prop(d, "Week", "formula", { expression: 'week(prop("Due")) + hour(prop("Start"))' });
  prop(d, "Span", "formula", { expression: 'dateBetween(prop("Start"), prop("Due"), "hours")' });
  prop(d, "Next", "formula", { expression: 'format(dateAdd(prop("Due"), 1, "months"))' });
  const count = Number(process.env.EROWS ?? 10_000);
  rows(d, count, (i) => ({ [due]: { start: new Date(Date.UTC(2020, 0, 1) + i * 3_600_000 * 7 + (i % 60) * 60_000).toISOString().slice(0, 16) }, [made]: { start: new Date(Date.UTC(2019, 5, 1) + i * 3_600_000 * 5 + (i % 59) * 60_000).toISOString().slice(0, 16) } }));
  shapes[`E dates ${count}r x 2 distinct date cols x 5 formulas`] = d;
}

const canRead = () => true;
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
const p95 = (a: number[]) => [...a].sort((x, y) => x - y)[Math.ceil(a.length * 0.95) - 1]!;
const gc = (globalThis as { gc?: () => void }).gc;

const variants = [{ label: "current", run: enrichRows }];
for (const [i, checkout] of process.argv.slice(3).entries()) {
  const entry = pathToFileURL(path.resolve(checkout, "apps/server/src/databases.ts"));
  const version = (await import(entry.href)) as { enrichRows: typeof enrichRows };
  variants.push({ label: i === 0 ? "base" : "reviewed", run: version.enrichRows });
}

for (const [label, id] of Object.entries(shapes)) {
  if (process.env.ONLY && !label.startsWith(process.env.ONLY)) continue;
  const props = listProperties(db, id);
  const samples = variants.map(() => ({ times: [] as number[], heap: [] as number[], check: "" }));
  for (let run = 0; run < RUNS + 3; run++) {
    for (let offset = 0; offset < variants.length; offset++) {
      const index = (run + offset) % variants.length;
      const variant = variants[index]!;
      const sample = samples[index]!;
      const loaded = listRowPages(db, id).map((r) => toRow(r, props));
      gc?.();
      const before = process.memoryUsage().heapUsed;
      const cpu0 = process.cpuUsage();
      const out = variant.run(db, props, loaded, canRead);
      const cpu = process.cpuUsage(cpu0);
      if (run >= 3) {
        sample.times.push((cpu.user + cpu.system) / 1000);
        sample.heap.push((process.memoryUsage().heapUsed - before) / 1048576);
      }
      if (run === 0) sample.check = JSON.stringify([loaded.slice(0, 3).map((r) => r.values), Object.keys(out.related).length]).length.toString();
    }
  }
  for (const [i, variant] of variants.entries()) {
    const { times, heap, check } = samples[i]!;
    console.log(
      `${label} | ${variant.label} | CPU median ${median(times).toFixed(1)} ms | p95 ${p95(times).toFixed(1)} ms | heap delta median ${median(heap).toFixed(1)} MB | check ${check}`,
    );
  }
}
await app.close();
fs.rmSync(dataDir, { recursive: true, force: true });
