/**
 * Incremental evaluation across changes to rows, schemas and the evaluation context.
 * After every edit in a random sequence the incremental update must equal a full recomputation, for three mutually
 * related databases. Edit kinds: cell edits, whole-row edits, relation add/remove, insert/remove rows, cell access
 * changes, formula edits, column rename / retype / retarget / add / remove, related-database schema edits (with the
 * documented contextRevision bump), locale, time zone, clock (small, across midnight, backwards), function and person
 * resolver identity. The oracle is evaluateDatabaseRows on the same inputs.
 *
 *   NIBLOFT_EVALUATION_SEEDS=200 NIBLOFT_EVALUATION_STEPS=80 pnpm test
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateDatabaseRows,
  snapshotDatabaseEvaluation,
  updateDatabaseEvaluation,
  type CellValue,
  type DatabaseEvaluationSnapshot,
  type DatabaseProperty,
  type EvaluationChange,
  type EvaluationRow,
  type IncrementalDatabaseEvaluationInput,
} from "../src/index.js";

const SEEDS = Number(process.env.NIBLOFT_EVALUATION_SEEDS ?? 60);
const STEPS = Number(process.env.NIBLOFT_EVALUATION_STEPS ?? 60);
const FIRST_SEED = Number(process.env.NIBLOFT_EVALUATION_FIRST_SEED ?? 1);

function rng(seed: number) {
  let s = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(a: readonly T[]): T => a[Math.floor(next() * a.length)]!, bool: (p = 0.5) => next() < p };
}
type R = ReturnType<typeof rng>;

const prop = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({ id, name: id, type, config, position: 0 });
const OPTS = [
  { id: "x", name: "X", color: "gray" as const },
  { id: "y", name: "Y", color: "red" as const },
];
const DBS = { a: "b", b: "c", c: "a" } as const;
/** A second relation per database, pointing at the database the first relation's targets point at: nested ids become visible labels. */
const DBS2 = { a: "c", b: "a", c: "b" } as const;
type Db = keyof typeof DBS;

/** Formula pool. Names refer to column names; some read the clock, some only under a condition, some the zone. */
const FORMULAS: string[] = [
  'prop("n") * 2',
  'prop("n") + 1',
  'formatDate(now(), "YYYY-MM-DD HH:mm")',
  'if(prop("sw"), timestamp(now()), 1)',
  'if(prop("sw"), dateBetween(prop("d"), today(), "days"), 0)',
  'dateAdd(prop("d"), prop("n"), "months")',
  "format(prop(\"d\"))",
  'hour(dateAdd(parseDate("2026-03-08T01:30"), prop("n"), "hours"))',
  'join(prop("link").prop("d"), "|")',
  'join(prop("link").prop("link").flat(), ",")',
  'join(prop("link"), ",")',
  'sum(prop("link").prop("n"))',
  'sum(prop("link").prop("twice"))',
  'join(prop("link").prop("clock"), "/")',
  'prop("sum_rel") + prop("twice")',
  'if(prop("sw"), prop("clock"), prop("twice"))',
  'prop("cyc2")',
  'if(prop("sw"), prop("cyc1"), 0)',
  'format(today())',
  'week(prop("d")) + month(prop("d"))',
  'prop("early")',
  'format(prop("early"))',
  'upper(prop("t")) + format(prop("d")) + prop("tag")',
  'length(prop("orig"))',
  'if(prop("sw"), prop("rr"), prop("summary"))',
  'prop("nope") + 1',
  'prop("unknownfn") ',
  'join(map(prop("link"), format(current.prop("d"))), ";")',
  'id()',
  'dateBetween(now(), prop("d"), "hours")',
  'formatDate(dateAdd(prop("d"), 24, "hours"), "YYYY-MM-DD HH:mm")',
];

function baseSchema(db: Db): DatabaseProperty[] {
  const other = DBS[db];
  return [
    prop("title", "title"),
    prop("n", "number"),
    prop("sw", "checkbox"),
    prop("t", "text"),
    prop("d", "date"),
    prop("tag", "select", { options: OPTS }),
    prop("link", "relation", { databaseId: other }),
    prop("peer", "relation", { databaseId: db }),
    prop("link2", "relation", { databaseId: DBS2[db] }),
    prop("twice", "formula", { expression: 'prop("n") * 2' }),
    prop("clock", "formula", { expression: "timestamp(now())" }),
    prop("sum_rel", "rollup", { relationPropertyId: "link", targetPropertyId: "twice", rollupFunction: "sum" }),
    prop("early", "rollup", { relationPropertyId: "link", targetPropertyId: "d", rollupFunction: "earliest" }),
    prop("orig", "rollup", { relationPropertyId: "link", targetPropertyId: "t", rollupFunction: "show_original" }),
    prop("clk_roll", "rollup", { relationPropertyId: "link", targetPropertyId: "clock", rollupFunction: "max" }),
    prop("summary", "formula", { expression: 'prop("sum_rel") + prop("twice")' }),
    prop("rr", "formula", { expression: 'prop("summary") + length(prop("orig"))' }),
    prop("zc", "formula", { expression: 'if(prop("t") == "a", prop("cyc2"), 0)' }),
    prop("cyc1", "formula", { expression: 'prop("cyc2")' }),
    prop("cyc2", "formula", { expression: 'if(prop("sw"), prop("cyc1"), 0)' }),
    prop("f1", "formula", { expression: 'join(prop("link"), ",")' }),
    prop("f2", "formula", { expression: 'if(prop("sw"), dateBetween(prop("d"), today(), "days"), 0)' }),
    prop("f3", "formula", { expression: 'join(prop("link").prop("link").flat(), ",")' }),
    prop("f4", "formula", { expression: 'join(prop("link").prop("d"), "|")' }),
    prop("f5", "formula", { expression: 'if(prop("sw"), prop("clock"), 1)' }),
    prop("f9", "formula", { expression: 'join(prop("link").prop("cyc2"), "/")' }),
    prop("f10", "formula", { expression: 'join(prop("link").prop("cyc1"), "/") + format(prop("zc"))' }),
    prop("f7", "formula", { expression: 'join(prop("link").prop("link").flat(), ",")' }),
    prop("f8", "formula", { expression: 'join(map(prop("link"), join(current.prop("link2"), "+")), ";")' }),
    prop("f6", "formula", { expression: 'format(prop("early")) + formatDate(dateAdd(prop("d"), 24, "hours"), "YYYY-MM-DD HH:mm")' }),
  ];
}

type Row = EvaluationRow;
function newRow(db: Db, i: number, r: R): Row {
  const other = DBS[db];
  return {
    id: `${db}${i}`,
    title: r.pick(["", "A", "b", "Éclair", "10"]) + i,
    values: {
      n: r.pick([null, 0, 1, 2, -3, 2.5, 24]),
      sw: r.bool(),
      t: r.pick([null, "a", "bb", ""]),
      d: r.pick([null, { start: "2026-03-01" }, { start: "2026-03-08T01:30" }, { start: "2026-10-04T02:30" }, { start: "2026-11-01T01:30" }, { start: "2026-03-08T23:59" }, { start: "bad" }]),
      tag: r.pick([null, "x", "y"]),
      link: r.bool(0.7) ? Array.from({ length: r.int(3) }, () => `${other}${r.int(6)}`) : null,
      peer: r.bool(0.5) ? Array.from({ length: r.int(3) }, () => `${db}${r.int(6)}`) : null,
      link2: r.bool(0.5) ? Array.from({ length: r.int(3) }, () => `${DBS2[db]}${r.int(6)}`) : null,
    },
  };
}

interface World {
  r: R;
  props: Map<string, DatabaseProperty[]>;
  rows: Map<string, Row[]>;
  locale: "en" | "fr" | "de";
  timeZone: string;
  clock: number;
  functions: () => undefined;
  personName: (id: string) => string;
  schemaEdits: Map<string, number>; // per db: schema edits made to *other* databases (the honest contextRevision)
}

function make(seed: number): World {
  const r = rng(seed);
  const props = new Map<string, DatabaseProperty[]>();
  const rows = new Map<string, Row[]>();
  for (const db of Object.keys(DBS) as Db[]) {
    props.set(db, baseSchema(db));
    rows.set(db, Array.from({ length: 6 }, (_, i) => newRow(db, i, r)));
  }
  return {
    r,
    props,
    rows,
    locale: "en",
    timeZone: r.pick(["UTC", "Australia/Sydney", "America/New_York", "Pacific/Chatham"]),
    clock: Date.parse("2026-03-08T04:30:00.000Z"),
    functions: () => undefined,
    personName: () => "",
    schemaEdits: new Map(),
  };
}

function inputFor(w: World, db: string): IncrementalDatabaseEvaluationInput {
  let others = 0;
  for (const [d, n] of w.schemaEdits) if (d !== db) others += n;
  const clock = w.clock;
  return {
    locale: w.locale,
    timeZone: w.timeZone,
    now: () => clock,
    functions: w.functions,
    personName: w.personName,
    contextRevision: others,
    databaseId: db,
    properties: w.props.get(db)!,
    rows: w.rows.get(db)!,
    relatedDatabase: (id) => {
      const list = w.rows.get(id);
      if (!list) return { kind: "empty" };
      return {
        kind: "available",
        value: {
          properties: w.props.get(id)!,
          row: (rowId) => {
            const row = list.find((x) => x.id === rowId);
            return row ? { kind: "available", value: { label: row.title, raw: { kind: "available", value: row } } } : { kind: "empty" };
          },
        },
      };
    },
  };
}

function compare(label: string, full: ReturnType<typeof evaluateDatabaseRows>, inc: DatabaseEvaluationSnapshot): string | null {
  const keys = (m: ReadonlyMap<string, unknown>) => JSON.stringify([...m.keys()]);
  if (keys(full.rows) !== keys(inc.rows)) return `${label}: row order ${keys(full.rows)} vs ${keys(inc.rows)}`;
  const sorted = (o: object | undefined) => JSON.stringify(Object.entries(o ?? {}).sort(([x], [y]) => (x < y ? -1 : 1)));
  for (const [id, f] of full.rows) {
    const i = inc.rows.get(id)!;
    if (sorted(f.values) !== sorted(i.values)) {
      for (const p of new Set([...Object.keys(f.values), ...Object.keys(i.values)])) {
        if (JSON.stringify(f.values[p]) !== JSON.stringify(i.values[p])) return `${label}: ${id}.${p} full=${JSON.stringify(f.values[p])} incremental=${JSON.stringify(i.values[p])}`;
      }
    }
    if (sorted(f.incomplete) !== sorted(i.incomplete)) return `${label}: ${id} incomplete full=${JSON.stringify(f.incomplete)} incremental=${JSON.stringify(i.incomplete)}`;
  }
  if (JSON.stringify(full.rollupTargets) !== JSON.stringify(inc.rollupTargets)) return `${label}: rollupTargets full=${JSON.stringify(full.rollupTargets)} inc=${JSON.stringify(inc.rollupTargets)}`;
  return null;
}

/** A value of the shape a column of this type holds (the server converts or clears cells when a type changes). */
function fit(w: World, db: string, propId: string, v: CellValue): CellValue {
  const p = w.props.get(db)!.find((x) => x.id === propId);
  if (!p || v === null || v === undefined) return v ?? null;
  const ok =
    p.type === "number" ? typeof v === "number" :
    p.type === "text" || p.type === "select" ? typeof v === "string" :
    p.type === "checkbox" ? typeof v === "boolean" :
    p.type === "date" ? typeof v === "object" && !Array.isArray(v) && "start" in (v as object) :
    true;
  return ok ? v : null;
}
function fitRow(w: World, db: string, row: Row): Row {
  const values: Record<string, CellValue> = { ...row.values };
  for (const id of ["n", "t", "d", "sw", "tag"]) values[id] = fit(w, db, id, values[id] ?? null);
  return { ...row, values };
}

const KINDS = {
  cells: ["n", "sw", "t", "d", "tag", "title", "link+", "link-", "peer+", "peer-", "link2+", "link2-", "link2+", "unknown", "insert", "remove", "redact", "unavail", "uncell", "twin", "dangling", "title-only-target", "titleprop", "label-only"],
  schema: ["formula-edit", "formula-edit", "formula-edit", "rename", "rename-fix", "retype", "retarget", "add-formula", "remove-col", "related-formula-edit", "related-rename", "related-retype", "rollup-retarget", "rollup-fn"],
  env: ["locale", "zone", "functions", "people", "same-clock-noop"],
  clock: ["tick", "midnight", "back", "hour", "far"],
};

test("incremental equals full recomputation over random edit sequences", () => {
  const failures: string[] = [];
  const kindPool = [...KINDS.cells, ...KINDS.schema, ...KINDS.env, ...KINDS.clock, ...KINDS.clock];
  for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed++) {
    const w = make(seed);
    const { r } = w;
    let snaps = new Map(Object.keys(DBS).map((db) => [db, snapshotDatabaseEvaluation(inputFor(w, db))]));
    let nextId = 100;
    const log: string[] = [];
    for (let step = 0; step < STEPS; step++) {
      const db = r.pick(Object.keys(DBS)) as Db;
      const other = DBS[db];
      const list = w.rows.get(db)!;
      const at = r.int(list.length);
      const row = list[at]!;
      const changes: EvaluationChange[] = [];
      const kind = r.pick(kindPool);
      log.push(`${step}:${kind}@${db}`);
      const replace = (patch: Partial<Row>, change: EvaluationChange = { databaseId: db, rowId: row.id }) => {
        list[at] = fitRow(w, db, { ...row, ...patch, values: { ...row.values, ...(patch.values ?? {}) } });
        changes.push(change);
      };
      const cell = (p: string, v: CellValue) => replace({ values: { [p]: v } }, { databaseId: db, rowId: row.id, propertyId: p });
      const schema = () => w.props.get(db)!;
      const setSchema = (d: string, next: DatabaseProperty[]) => {
        w.props.set(d, next);
        w.schemaEdits.set(d, (w.schemaEdits.get(d) ?? 0) + 1);
      };
      const formulaCols = (d: string) => w.props.get(d)!.filter((p) => p.type === "formula");
      switch (kind) {
        case "n": cell("n", r.pick([null, 0, 1, 7, -2, 2.5, 24])); break;
        case "sw": cell("sw", !row.values.sw); break;
        case "t": cell("t", r.pick([null, "a", "zz", ""])); break;
        case "d": cell("d", r.pick([null, { start: "2026-03-09" }, { start: "bad" }, { start: "2026-03-08T02:30" }, { start: "2026-10-04T02:30" }, { start: "2026-03-08T00:00" }])); break;
        case "tag": cell("tag", r.pick([null, "x", "y", "gone"])); break;
        case "title": replace({ title: `T${step}` }); break;
        case "titleprop": {
          list[at] = { ...row, title: `P${step}` };
          changes.push({ databaseId: db, rowId: row.id, propertyId: "title" });
          break;
        }
        case "label-only": changes.push({ databaseId: db, rowId: row.id }); break;
        case "link+": cell("link", [...((row.values.link as string[] | null) ?? []), `${other}${r.int(6)}`]); break;
        case "link-": cell("link", ((row.values.link as string[] | null) ?? []).slice(1).length ? (row.values.link as string[]).slice(1) : null); break;
        case "peer+": cell("peer", [...((row.values.peer as string[] | null) ?? []), `${db}${r.int(6)}`]); break;
        case "peer-": cell("peer", null); break;
        case "link2+": cell("link2", [...((row.values.link2 as string[] | null) ?? []), `${DBS2[db]}${r.int(6)}`]); break;
        case "link2-": cell("link2", null); break;
        case "unknown": cell("link", ["nope", `${other}${r.int(6)}`]); break;
        case "insert": {
          const id = `${db}${nextId++}`;
          const fresh = fitRow(w, db, { ...newRow(db, 0, r), id });
          list.push(fresh);
          changes.push({ databaseId: db, rowId: id });
          const holderIdx = r.int(list.length - 1);
          const holder = list[holderIdx]!;
          list[holderIdx] = { ...holder, values: { ...holder.values, peer: [...((holder.values.peer as string[] | null) ?? []), id] } };
          changes.push({ databaseId: db, rowId: holder.id, propertyId: "peer" });
          const upstream = Object.entries(DBS).find(([, o]) => o === db)![0];
          const ul = w.rows.get(upstream)!;
          const ui = r.int(ul.length);
          ul[ui] = { ...ul[ui]!, values: { ...ul[ui]!.values, link: [...((ul[ui]!.values.link as string[] | null) ?? []), id] } };
          changes.push({ databaseId: upstream, rowId: ul[ui]!.id, propertyId: "link" });
          break;
        }
        case "remove": {
          if (list.length < 3) break;
          list.splice(at, 1);
          changes.push({ databaseId: db, rowId: row.id });
          break;
        }
        case "redact": replace({ cellAccess: { ...(row.cellAccess ?? {}), [r.pick(["n", "link", "peer", "link2", "t", "title", "d"])]: "redacted" } }); break;
        case "unavail": replace({ cellAccess: { ...(row.cellAccess ?? {}), [r.pick(["n", "link", "peer", "link2", "d", "title"])]: "unavailable" } }); break;
        case "uncell": replace({ cellAccess: undefined }); break;
        case "twin": {
          const targets = w.rows.get(other)!;
          const ti = r.int(targets.length);
          const target = targets[ti]!;
          list[at] = { ...row, values: { ...row.values, link: [...((row.values.link as string[] | null) ?? []), target.id] } };
          targets[ti] = fitRow(w, other, { ...target, values: { ...target.values, n: r.int(10), d: r.pick([null, { start: "2026-03-08T03:30" }]) } });
          changes.push({ databaseId: db, rowId: row.id, propertyId: "link" }, { databaseId: other, rowId: target.id, propertyId: "n" }, { databaseId: other, rowId: target.id, propertyId: "d" });
          break;
        }
        case "dangling": {
          const ol = w.rows.get(other)!;
          if (ol.length < 3) break;
          const gone = ol.splice(r.int(ol.length), 1)[0]!;
          changes.push({ databaseId: other, rowId: gone.id });
          break;
        }
        case "title-only-target": {
          const ol = w.rows.get(other)!;
          const oi = r.int(ol.length);
          ol[oi] = { ...ol[oi]!, title: `L${step}` };
          changes.push({ databaseId: other, rowId: ol[oi]!.id });
          break;
        }
        // ---- schema edits of the root database (the update must notice them itself) ----
        case "formula-edit": {
          const target = r.pick(formulaCols(db));
          setSchema(db, schema().map((p) => (p.id === target.id ? { ...p, config: { ...p.config, expression: r.pick(FORMULAS) } } : p)));
          break;
        }
        case "rename": {
          const target = r.pick(schema().filter((p) => p.id !== "title"));
          setSchema(db, schema().map((p) => (p.id === target.id ? { ...p, name: `${p.name}_r${step}` } : p)));
          break;
        }
        case "rename-fix": {
          const target = r.pick(schema().filter((p) => p.type !== "title"));
          const newName = `${target.id}_x${step}`;
          setSchema(
            db,
            schema().map((p) => {
              if (p.id === target.id) return { ...p, name: newName };
              if (p.type === "formula" && p.config.expression) return { ...p, config: { ...p.config, expression: p.config.expression.split(`prop("${target.name}")`).join(`prop("${newName}")`) } };
              return p;
            }),
          );
          break;
        }
        case "retype": {
          const target = r.pick(schema().filter((p) => ["n", "t", "d", "sw", "tag"].includes(p.id)));
          const type = r.pick(["number", "text", "date", "checkbox", "select"] as const);
          if (type === target.type) break;
          setSchema(db, schema().map((p) => (p.id === target.id ? { ...p, type, config: type === "select" ? { options: OPTS } : {} } : p)));
          // The server converts stored cells when a column changes type: here they are cleared.
          w.rows.set(db, w.rows.get(db)!.map((x) => ({ ...x, values: { ...x.values, [target.id]: null } })));
          break;
        }
        case "retarget": {
          const rel = r.pick(["link", "peer", "link2"]);
          const dst = r.pick(Object.keys(DBS));
          setSchema(db, schema().map((p) => (p.id === rel ? { ...p, config: { databaseId: dst } } : p)));
          break;
        }
        case "add-formula": {
          setSchema(db, [...schema(), prop(`add${step}`, "formula", { expression: r.pick(FORMULAS) })]);
          break;
        }
        case "remove-col": {
          const target = r.pick(schema().filter((p) => !["title", "link", "peer"].includes(p.id)));
          setSchema(db, schema().filter((p) => p.id !== target.id));
          break;
        }
        case "rollup-retarget": {
          const roll = r.pick(schema().filter((p) => p.type === "rollup"));
          setSchema(db, schema().map((p) => (p.id === roll.id ? { ...p, config: { ...p.config, relationPropertyId: r.pick(["link", "peer"]), targetPropertyId: r.pick(["n", "d", "twice", "clock", "t", "title", "tag", "sw"]) } } : p)));
          break;
        }
        case "rollup-fn": {
          const roll = r.pick(schema().filter((p) => p.type === "rollup"));
          setSchema(db, schema().map((p) => (p.id === roll.id ? { ...p, config: { ...p.config, rollupFunction: r.pick(["sum", "max", "min", "earliest", "latest", "count_all", "show_original", "unique", "range", "date_range", "median", "average"]) } } : p)));
          break;
        }
        // ---- schema edits of a related database (the caller bumps the context revision, as documented) ----
        case "related-formula-edit": {
          const target = r.pick(formulaCols(other));
          setSchema(other, w.props.get(other)!.map((p) => (p.id === target.id ? { ...p, config: { ...p.config, expression: r.pick(FORMULAS) } } : p)));
          break;
        }
        case "related-rename": {
          const target = r.pick(w.props.get(other)!.filter((p) => p.id !== "title"));
          setSchema(other, w.props.get(other)!.map((p) => (p.id === target.id ? { ...p, name: `${p.name}_q${step}` } : p)));
          break;
        }
        case "related-retype": {
          const target = r.pick(w.props.get(other)!.filter((p) => ["n", "t", "d"].includes(p.id)));
          const type = r.pick(["number", "text", "date"] as const);
          if (type === target.type) break;
          setSchema(other, w.props.get(other)!.map((p) => (p.id === target.id ? { ...p, type } : p)));
          w.rows.set(other, w.rows.get(other)!.map((x) => ({ ...x, values: { ...x.values, [target.id]: null } })));
          break;
        }
        // ---- environment ----
        case "locale": w.locale = r.pick(["en", "fr", "de"] as const); break;
        case "zone": w.timeZone = r.pick(["UTC", "Australia/Sydney", "America/New_York", "Pacific/Chatham", "Asia/Kolkata", "Europe/Amsterdam"]); break;
        case "functions": w.functions = () => undefined; break;
        case "people": w.personName = () => ""; break;
        case "same-clock-noop": break;
        // ---- clock ----
        case "tick": w.clock += r.pick([1, 1000, 60_000]); break;
        case "hour": w.clock += 3_600_000; break;
        case "midnight": w.clock = Date.parse("2026-03-08T23:59:59.999Z") + r.pick([0, 1, 1000]); break;
        case "back": w.clock -= r.pick([1, 3_600_000]); break;
        case "far": w.clock += r.pick([86_400_000, 40 * 86_400_000]); break;
      }
      // Cell edits do not stand for changes the caller did not list: send exactly `changes`.
      const next = new Map<string, DatabaseEvaluationSnapshot>();
      for (const d of Object.keys(DBS)) {
        const args = inputFor(w, d);
        const inc = updateDatabaseEvaluation(args, snaps.get(d)!, changes);
        const bad = compare(`seed ${seed} step ${step} (${kind}@${db}) db ${d} history ${log.slice(-6).join(" ")}`, evaluateDatabaseRows(args), inc);
        if (bad) {
          failures.push(bad);
          // Resynchronise so later steps are judged on their own.
          next.set(d, snapshotDatabaseEvaluation(args));
        } else next.set(d, inc);
      }
      snaps = next;
    }
  }
  assert.equal(failures.length, 0, failures.slice(0, 3).join("\n"));
});
