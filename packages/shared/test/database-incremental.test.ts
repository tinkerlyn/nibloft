import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateDatabaseRows,
  snapshotDatabaseEvaluation,
  updateDatabaseEvaluation,
  type CellValue,
  type IncrementalDatabaseEvaluationInput,
  type DatabaseEvaluationSnapshot,
  type DatabaseProperty,
  type EvaluationChange,
  type EvaluationRow,
} from "../src/index.js";

const SEEDS = Number(process.env.NIBLOFT_INCREMENTAL_SEEDS ?? 24);
const STEPS = 60;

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
  return { int: (n: number) => Math.floor(next() * n), pick: <T>(a: readonly T[]): T => a[Math.floor(next() * a.length)]!, bool: (p = 0.5) => next() < p };
}

const prop = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  name: id,
  type,
  config,
  position: 0,
});
const OPTS = [
  { id: "x", name: "X", color: "gray" as const },
  { id: "y", name: "Y", color: "red" as const },
];

const SCHEMA = (other: string): DatabaseProperty[] => [
  prop("title", "title"),
  prop("n", "number"),
  prop("sw", "checkbox"),
  prop("t", "text"),
  prop("d", "date"),
  prop("tag", "select", { options: OPTS }),
  prop("link", "relation", { databaseId: other }),
  prop("peer", "relation", { databaseId: "self" }),
  prop("twice", "formula", { expression: 'prop("n") * 2' }),
  prop("tw2", "formula", { expression: 'prop("twice") + 1' }),
  prop("sum_rel", "rollup", { relationPropertyId: "link", targetPropertyId: "twice", rollupFunction: "sum" }),
  prop("sum_tw2", "rollup", { relationPropertyId: "link", targetPropertyId: "tw2", rollupFunction: "max" }),
  prop("mx", "rollup", { relationPropertyId: "link", targetPropertyId: "n", rollupFunction: "max" }),
  prop("early", "rollup", { relationPropertyId: "link", targetPropertyId: "d", rollupFunction: "earliest" }),
  prop("orig", "rollup", { relationPropertyId: "link", targetPropertyId: "t", rollupFunction: "show_original" }),
  prop("peer_n", "rollup", { relationPropertyId: "peer", targetPropertyId: "n", rollupFunction: "sum" }),
  prop("summary", "formula", { expression: 'prop("sum_rel") + prop("twice")' }),
  prop("cyc1", "formula", { expression: 'prop("cyc2")' }),
  prop("cyc2", "formula", { expression: 'if(prop("sw"), prop("cyc1"), 0)' }),
  prop("labels", "formula", { expression: 'join(prop("link"), ",")' }),
  prop("nested", "formula", { expression: 'join(prop("link").prop("link").flat(), ",")' }),
  prop("peerlabels", "formula", { expression: 'join(prop("peer").prop("peer"), ",")' }),
  prop("rel_n", "formula", { expression: 'sum(prop("link").prop("n"))' }),
  prop("rel_f", "formula", { expression: 'sum(prop("link").prop("twice"))' }),
  prop("rel_tw2", "formula", { expression: 'join(prop("link").prop("tw2"), "/")' }),
  prop("rel_cyc", "formula", { expression: 'join(prop("link").prop("cyc2"), "/")' }),
  prop("rf", "formula", { expression: 'prop("sum_tw2") * 2 + prop("mx")' }),
  prop("rr", "formula", { expression: 'prop("rf") + length(prop("orig"))' }),
  prop("chain", "formula", { expression: 'if(prop("sw"), prop("rr"), prop("summary"))' }),
  prop("text", "formula", { expression: 'upper(prop("t")) + format(prop("d")) + prop("tag")' }),
  prop("peer_sum", "formula", { expression: 'sum(prop("peer").prop("n")) + prop("peer_n")' }),
  prop("self_id", "formula", { expression: "id()" }),
  prop("dated", "formula", { expression: 'dateAdd(prop("d"), prop("n"), "days")' }),
];
const DBS = { a: "b", b: "c", c: "a" } as const;

type Row = EvaluationRow;

function make(seed: number) {
  const r = rng(seed);
  const props = new Map<string, DatabaseProperty[]>();
  const rows = new Map<string, Row[]>();
  for (const [db, other] of Object.entries(DBS)) {
    props.set(
      db,
      SCHEMA(other).map((p) => (p.id === "peer" ? { ...p, config: { databaseId: db } } : p)),
    );
    const list: Row[] = [];
    for (let i = 0; i < 6; i++) list.push(newRow(db, i, r));
    rows.set(db, list);
  }
  return { r, props, rows };
}

function newRow(db: string, i: number, r: ReturnType<typeof rng>): Row {
  const other = DBS[db as keyof typeof DBS];
  return {
    id: `${db}${i}`,
    title: r.pick(["", "A", "b", "Éclair", "10"]) + i,
    values: {
      n: r.pick([null, 0, 1, 2, -3, 2.5]),
      sw: r.bool(),
      t: r.pick([null, "a", "bb", ""]),
      d: r.pick([null, { start: "2026-03-01" }, { start: "2026-03-08T10:00" }]),
      tag: r.pick([null, "x", "y"]),
      link: r.bool(0.7) ? Array.from({ length: r.int(3) }, () => `${other}${r.int(6)}`) : null,
      peer: r.bool(0.5) ? Array.from({ length: r.int(3) }, () => `${db}${r.int(6)}`) : null,
    },
  };
}

const env = {
  locale: "en",
  contextRevision: 0,
  timeZone: "UTC",
  now: () => Date.parse("2026-03-08T04:30:00.000Z"),
  functions: () => undefined,
  personName: () => "",
} as const;

function input(w: ReturnType<typeof make>, db: string): IncrementalDatabaseEvaluationInput {
  return {
    ...env,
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

function compare(label: string, a: ReturnType<typeof evaluateDatabaseRows>, b: DatabaseEvaluationSnapshot) {
  const keys = (m: ReadonlyMap<string, unknown>) => JSON.stringify([...m.keys()]);
  if (keys(a.rows) !== keys(b.rows)) return `${label}: row order ${keys(a.rows)} vs ${keys(b.rows)}`;
  for (const [id, full] of a.rows) {
    const inc = b.rows.get(id)!;
    for (const p of Object.keys(full.values)) {
      if (JSON.stringify(full.values[p]) !== JSON.stringify(inc.values[p]))
        return `${label}: ${id}.${p} full=${JSON.stringify(full.values[p])} incremental=${JSON.stringify(inc.values[p])}`;
    }
    if (Object.keys(inc.values).length !== Object.keys(full.values).length) return `${label}: ${id} value keys differ`;
    const sorted = (o: object | undefined) => JSON.stringify(Object.entries(o ?? {}).sort(([x], [y]) => (x < y ? -1 : 1)));
    if (sorted(full.incomplete) !== sorted(inc.incomplete))
      return `${label}: ${id} incomplete full=${JSON.stringify(full.incomplete)} incremental=${JSON.stringify(inc.incomplete)}`;
  }
  if (JSON.stringify(a.rollupTargets) !== JSON.stringify(b.rollupTargets)) return `${label}: rollupTargets`;
  return null;
}

test("incremental evaluation matches full recomputation across related databases", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const w = make(seed);
    const { r } = w;
    let snaps = new Map(Object.keys(DBS).map((db) => [db, snapshotDatabaseEvaluation(input(w, db))]));
    let nextId = 100;
    for (let step = 0; step < STEPS; step++) {
      const db = r.pick(Object.keys(DBS));
      const other = DBS[db as keyof typeof DBS];
      const list = w.rows.get(db)!;
      const at = r.int(list.length);
      const row = list[at]!;
      const changes: EvaluationChange[] = [];
      const kind = r.pick([
        "n",
        "sw",
        "t",
        "d",
        "tag",
        "title",
        "link+",
        "link-",
        "peer+",
        "peer-",
        "unknown",
        "insert",
        "remove",
        "redact",
        "unavail",
        "uncell",
        "twin",
        "dangling",
        "title-only-target",
      ]);
      const replace = (patch: Partial<Row>, change: EvaluationChange = { databaseId: db, rowId: row.id }) => {
        list[at] = { ...row, ...patch, values: { ...row.values, ...(patch.values ?? {}) } };
        changes.push(change);
      };
      const cell = (p: string, v: CellValue) => replace({ values: { [p]: v } }, { databaseId: db, rowId: row.id, propertyId: p });
      switch (kind) {
        case "n":
          cell("n", r.pick([null, 0, 1, 7, -2, 2.5]));
          break;
        case "sw":
          cell("sw", !row.values.sw);
          break;
        case "t":
          cell("t", r.pick([null, "a", "zz", ""]));
          break;
        case "d":
          cell("d", r.pick([null, { start: "2026-03-09" }, { start: "bad" }]));
          break;
        case "tag":
          cell("tag", r.pick([null, "x", "y", "gone"]));
          break;
        case "title":
          replace({ title: `T${step}` });
          break;
        case "link+":
          cell("link", [...((row.values.link as string[] | null) ?? []), `${other}${r.int(6)}`]);
          break;
        case "link-":
          cell("link", ((row.values.link as string[] | null) ?? []).slice(1).length ? (row.values.link as string[]).slice(1) : null);
          break;
        case "peer+":
          cell("peer", [...((row.values.peer as string[] | null) ?? []), `${db}${r.int(6)}`]);
          break;
        case "peer-":
          cell("peer", null);
          break;
        case "unknown":
          cell("link", ["nope", `${other}${r.int(6)}`]);
          break;
        case "insert": {
          const id = `${db}${nextId++}`;
          const fresh = { ...newRow(db, 0, r), id };
          list.push(fresh);
          changes.push({ databaseId: db, rowId: id });
          // somebody points at it
          const holder = w.rows.get(db)![r.int(list.length - 1)]!;
          const idx = list.findIndex((x) => x.id === holder.id);
          list[idx] = { ...holder, values: { ...holder.values, peer: [...((holder.values.peer as string[] | null) ?? []), id] } };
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
        case "redact":
          replace({ cellAccess: { [r.pick(["n", "link", "peer", "t"])]: "redacted" } });
          break;
        case "unavail":
          replace({ cellAccess: { [r.pick(["n", "link", "peer", "d"])]: "unavailable" } });
          break;
        case "uncell":
          replace({ cellAccess: undefined });
          break;
        case "twin": {
          // reciprocal edit across databases
          const targets = w.rows.get(other)!;
          const ti = r.int(targets.length);
          const target = targets[ti]!;
          list[at] = { ...row, values: { ...row.values, link: [...((row.values.link as string[] | null) ?? []), target.id] } };
          targets[ti] = { ...target, values: { ...target.values, n: r.int(10) } };
          changes.push({ databaseId: db, rowId: row.id, propertyId: "link" }, { databaseId: other, rowId: target.id, propertyId: "n" });
          break;
        }
        case "dangling": {
          // a related row disappears without touching the referencing cell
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
      }
      const next = new Map<string, DatabaseEvaluationSnapshot>();
      for (const d of Object.keys(DBS)) {
        const args = input(w, d);
        const inc = updateDatabaseEvaluation(args, snaps.get(d)!, changes);
        const bad = compare(`seed ${seed} step ${step} (${kind}) db ${d}`, evaluateDatabaseRows(args), inc);
        assert.equal(bad, null);
        next.set(d, inc);
      }
      snaps = next;
    }
  }
});
