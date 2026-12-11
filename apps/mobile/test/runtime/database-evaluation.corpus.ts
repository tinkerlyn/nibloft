import calendar from "../../../../packages/shared/test/fixtures/database-calendar.json";
import golden from "../../../../packages/shared/test/fixtures/database-evaluation.json";
import dateGolden from "../../../../packages/shared/test/fixtures/formula-dates.json";
import { compareFormulaDates } from "../../src/reuse/database-evaluation-fixtures";
import {
  affectedDatabaseCells,
  DATABASE_EVALUATOR_REVISION,
  evaluateDatabaseRows,
  snapshotDatabaseEvaluation,
  updateDatabaseEvaluation,
  type DatabaseEvaluationInput,
  type DatabaseEvaluationResult,
  type IncrementalDatabaseEvaluationInput,
  type DatabaseProperty,
  type EvaluationChange,
  type EvaluationRow,
} from "../../src/reuse/database";
import { defineCorpus, type Value } from "./suite";

type Database = Pick<DatabaseEvaluationInput, "properties" | "rows">;
type Case = {
  database: string;
  input?: string;
  row?: string;
  locale: DatabaseEvaluationInput["locale"];
  plugin: boolean;
  visible: string[];
  expected: {
    rows: { id: string; values: Record<string, Value> }[];
    rollupTargets: Record<string, Value>;
  };
};

const databases = golden.databases as unknown as Record<string, Database>;
const cases = golden.cases as unknown as Record<string, Case>;

function equalGolden(result: DatabaseEvaluationResult, test: Case): Value {
  // A mismatch names the row, column and both values without printing the entire matrix.
  const differences: Value[] = [];
  if (JSON.stringify([...result.rows.keys()]) !== JSON.stringify(test.expected.rows.map(({ id }) => id))) {
    differences.push({ rowOrder: [...result.rows.keys()] });
  }
  for (const { id, values } of test.expected.rows) {
    for (const [property, actual] of Object.entries(result.rows.get(id)?.values ?? {})) {
      if (JSON.stringify(actual) !== JSON.stringify(values[property])) {
        differences.push({ row: id, property, actual: actual as Value, expected: values[property] ?? null });
      }
    }
  }
  const computed = databases[test.input ?? test.database]!.properties.filter((p) => p.type === "formula" || p.type === "rollup");
  for (const [id, row] of result.rows) {
    if (Object.keys(row.values).length !== computed.length)
      differences.push({ row: id, missing: computed.filter((p) => !(p.id in row.values)).map((p) => p.id) });
  }
  if (JSON.stringify(result.rollupTargets) !== JSON.stringify(test.expected.rollupTargets)) {
    differences.push({ rollupTargets: "property definitions or ordering differ" });
  }
  return differences;
}

const preferences = {
  locale: "en",
  contextRevision: 0,
  timeZone: golden.timeZone,
  now: () => Date.parse(golden.clock),
  functions: () => undefined,
  personName: () => "",
} satisfies Omit<IncrementalDatabaseEvaluationInput, "properties" | "rows" | "databaseId" | "relatedDatabase">;

const property = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  name: id,
  type,
  config,
  position: 0,
});

export const databaseEvaluationCorpus = defineCorpus("database-evaluation", (test) => {
  for (const fixture of dateGolden.cases) {
    test(
      `legacy formula dates in ${fixture.timeZone}`,
      () => compareFormulaDates(dateGolden, fixture) as Value,
      { count: dateGolden.inputs.length + dateGolden.expressions.length, differences: [] },
    );
  }
  for (const { timeZone, starts, results } of calendar.cases) {
    test(
      `server calendar in ${timeZone}`,
      () => {
        const result = evaluateDatabaseRows({
          ...preferences,
          databaseId: "calendar",
          locale: calendar.locale as DatabaseEvaluationInput["locale"],
          now: () => Date.parse(calendar.clock),
          timeZone,
          properties: calendar.properties as DatabaseProperty[],
          rows: starts.map((start, i) => ({ id: String(i), title: start, values: { "zone.date": { start } } })),
          relatedDatabase: () => ({ kind: "empty" }),
        });
        const differences: Value[] = [];
        for (const [i, expected] of results.entries()) {
          const actual = result.rows.get(String(i))!.values;
          for (const [id, value] of Object.entries(expected)) {
            if (JSON.stringify(value) !== JSON.stringify(actual[id])) {
              differences.push({ start: starts[i]!, id, expected: value, actual: actual[id] as Value });
            }
          }
        }
        return differences;
      },
      [],
    );
  }

  test(
    "an explicit zone stays fixed when the ambient Date clock changes",
    () => {
      const timestamp = 1767268800000;
      const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
      const instant = new Date(timestamp);
      const before = instant.getHours();
      const expected = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", hour: "2-digit" })
        .formatToParts(instant)
        .find(({ type }) => type === "hour")!.value;
      const input: DatabaseEvaluationInput = {
        ...preferences,
        timeZone,
        databaseId: "calendar",
        properties: [property("hour", "formula", { expression: `hour(fromTimestamp(${timestamp}))` })],
        rows: [{ id: "row", title: "", values: {} }],
        relatedDatabase: () => ({ kind: "empty" }),
      };
      const hour = () => evaluateDatabaseRows(input).rows.get("row")?.values.hour;
      const fixed = hour();
      const original = Date.prototype.getHours;
      // Hermes has no process TZ. Simulate the changed ambient hour after the evaluator has loaded the zone.
      Date.prototype.getHours = () => (before + 5) % 24;
      try {
        return {
          matchesBefore: fixed?.kind === "number" && fixed.value === Number(expected) % 24,
          ambientMoved: new Date(timestamp).getHours() !== before,
          explicitStayed: JSON.stringify(hour()) === JSON.stringify(fixed),
        };
      } finally {
        Date.prototype.getHours = original;
      }
    },
    { matchesBefore: true, ambientMoved: true, explicitStayed: true },
  );

  for (const [name, fixture] of Object.entries(cases)) {
    test(name, () => {
      const database = databases[fixture.input ?? fixture.database]!;
      const result = evaluateDatabaseRows({
        ...preferences,
        databaseId: fixture.database,
        properties: database.properties,
        rows: fixture.row ? database.rows.filter((row) => row.id === fixture.row) : database.rows,
        locale: fixture.locale,
        personName: (id) => (golden.people as Record<string, string>)[id] ?? "",
        functions: (name) =>
          fixture.plugin && name.toLowerCase() === "goldeneval"
            ? {
                name: "goldeneval",
                spec: { min: 1, max: 1, run: ([value]) => (typeof value === "number" ? value * 2 : null) },
              }
            : undefined,
        relatedDatabase: (id) => {
          if (!fixture.visible.includes(id)) return { kind: "redacted" };
          const related = databases[id]!;
          const rows = new Map(related.rows.map((row) => [row.id, row]));
          return {
            kind: "available",
            value: {
              properties: related.properties,
              row: (id) => {
                const row = rows.get(id);
                return row ? { kind: "available", value: { label: row.title, raw: { kind: "available", value: row } } } : { kind: "empty" };
              },
            },
          };
        },
      });
      return equalGolden(result, fixture);
    }, []);
  }

  test(
    "redaction, unloaded raw values, empty relations and plugin fallback",
    () => {
      const properties = [
        property("link", "relation", { databaseId: "target" }),
        property("sum", "rollup", { relationPropertyId: "link", targetPropertyId: "n", rollupFunction: "sum" }),
        property("title", "formula", { expression: 'prop("link")' }),
        property("amount", "formula", { expression: 'prop("link").prop("n")' }),
        property("from rollup", "formula", { expression: 'prop("sum") + 1' }),
        property("plugin", "formula", { expression: "MissingPlugin()" }),
        property("plugin consumer", "formula", { expression: 'prop("plugin")' }),
        property("ignored", "formula", { expression: 'if(false, prop("plugin"), 2)' }),
      ];
      const rows = ["empty", "redacted", "unavailable", "label", "value"].map((id) => ({ id, title: id, values: { link: [id] } }));
      const result = evaluateDatabaseRows({
        ...preferences,
        databaseId: "root",
        properties,
        rows,
        relatedDatabase: () => ({
          kind: "available",
          value: {
            properties: [property("n", "number")],
            row: (id) => {
              if (id === "empty" || id === "redacted" || id === "unavailable") return { kind: id };
              return {
                kind: "available",
                value: {
                  label: id,
                  raw: id === "label" ? { kind: "unavailable" } : { kind: "available", value: { id, title: id, values: { n: 5 } } },
                },
              };
            },
          },
        }),
      });
      return {
        revision: DATABASE_EVALUATOR_REVISION,
        rows: [...result.rows.values()].map(({ values, incomplete }) => [
          values.sum as Value,
          values.title as Value,
          values.amount as Value,
          values["from rollup"] as Value,
          incomplete?.["from rollup"]?.kind ?? null,
        ]),
        unknown: result.rows.get("value")?.incomplete?.["plugin consumer"] as Value,
        lazy: result.rows.get("value")?.incomplete?.ignored ?? null,
      };
    },
    {
      revision: 4,
      rows: [
        [{ kind: "number", value: 0 }, null, null, { kind: "number", value: 1 }, null],
        [{ kind: "number", value: 0 }, null, null, { kind: "number", value: 1 }, null],
        [null, null, null, null, "unavailable"],
        [null, { kind: "list", value: ["label"] }, null, null, "unavailable"],
        [{ kind: "number", value: 5 }, { kind: "list", value: ["value"] }, { kind: "list", value: ["5"] }, { kind: "number", value: 6 }, null],
      ],
      unknown: { kind: "unknown-function", name: "MissingPlugin" },
      lazy: null,
    },
  );

  test(
    "inserting and removing a row invalidates labels visible through shallow relations",
    () => {
      const properties = [
        property("link", "relation", { databaseId: "target" }),
        property("peer", "relation", { databaseId: "root" }),
        property("summary", "formula", { expression: 'join(prop("link").prop("back").flat(), ", ")' }),
      ];
      const linked: EvaluationRow = { id: "linked", title: "", values: { back: ["visible"] } };
      const visible: EvaluationRow = { id: "visible", title: "Now visible", values: {} };
      const reader: EvaluationRow = { id: "reader", title: "", values: { link: [linked.id] } };
      const witness: EvaluationRow = { id: "witness", title: "", values: { peer: [visible.id] } };
      const input = (rows: EvaluationRow[]): IncrementalDatabaseEvaluationInput => ({
        ...preferences,
        databaseId: "root",
        properties,
        rows,
        relatedDatabase: (db) => ({
          kind: "available",
          value: {
            properties: db === "target" ? [property("back", "relation", { databaseId: "root" })] : properties,
            row: (id) => {
              const row = db === "target" && id === linked.id ? linked : db === "root" && id === visible.id ? visible : null;
              return row ? { kind: "available", value: { label: row.title, raw: { kind: "available", value: row } } } : { kind: "empty" };
            },
          },
        }),
      });
      const first = snapshotDatabaseEvaluation(input([reader, visible]));
      const change = [{ databaseId: "root", rowId: witness.id }];
      const inserted = updateDatabaseEvaluation(input([reader, visible, witness]), first, change);
      const removed = updateDatabaseEvaluation(input([reader, visible]), inserted, change);
      const partial = { ...witness, cellAccess: { peer: "unavailable" } as const };
      const unavailable = updateDatabaseEvaluation(input([reader, visible, partial]), removed, change);
      return {
        values: [first, inserted, removed, unavailable].map((snapshot) => snapshot.rows.get(reader.id)?.values.summary as Value),
        incomplete: unavailable.rows.get(reader.id)?.incomplete?.summary as Value,
      };
    },
    { values: [null, { kind: "text", value: "Now visible" }, null, null], incomplete: { kind: "unavailable" } },
  );

  test(
    "incremental evaluation preserves cycle order and reuses independent cells",
    () => {
      const properties = [
        property("switch", "checkbox"),
        property("n", "number"),
        property("control", "formula", { expression: 'if(prop("switch"), prop("B"), 0)' }),
        property("A", "formula", { expression: 'prop("B")' }),
        property("B", "formula", { expression: 'prop("A")' }),
        property("constant", "formula", { expression: "tracked()" }),
        property("dependent", "formula", { expression: 'tracked() + prop("n")' }),
      ];
      let runs = 0;
      const functions = () => ({
        name: "tracked",
        spec: {
          min: 0,
          max: 0,
          run: () => {
            runs++;
            return 0;
          },
        },
      });
      const input = (flag: boolean, n: number): IncrementalDatabaseEvaluationInput => ({
        ...preferences,
        databaseId: "root",
        properties,
        rows: [{ id: "row", title: "", values: { switch: flag, n } }],
        relatedDatabase: () => ({ kind: "empty" }),
        functions,
      });
      const initial = snapshotDatabaseEvaluation(input(false, 0));
      const delta = updateDatabaseEvaluation(input(true, 1), initial, [
        { databaseId: "root", rowId: "row", propertyId: "switch" },
        { databaseId: "root", rowId: "row", propertyId: "n" },
      ]);
      const incrementalCalls = runs - 2;
      const full = evaluateDatabaseRows(input(true, 1)).rows.get("row")!;
      const updated = delta.rows.get("row")!;
      return {
        incrementalCalls,
        same: Object.entries(full.values).every(([id, value]) => JSON.stringify(updated.values[id]) === JSON.stringify(value)),
        attributionChanged: JSON.stringify(delta.rows.get("row")?.values.A) !== JSON.stringify(initial.rows.get("row")?.values.A),
      };
    },
    { incrementalCalls: 1, same: true, attributionChanged: true },
  );

  test(
    "incremental edits match full evaluation across reciprocal relations",
    (): Value => {
      const allRows = new Map<string, EvaluationRow[]>();
      const allProperties = new Map<string, DatabaseProperty[]>();
      for (const [id, other] of [
        ["a", "b"],
        ["b", "a"],
      ] as const) {
        allRows.set(
          id,
          Array.from({ length: 12 }, (_, i) => ({
            id: `${id}${i}`,
            title: `Row ${i}`,
            values: { n: i, link: i < 10 ? [`${other}${i}`] : null },
          })),
        );
        allProperties.set(id, [
          property("title", "title"),
          property("n", "number"),
          property("link", "relation", { databaseId: other, twinPropertyId: "link" }),
          property("from formula", "rollup", { relationPropertyId: "link", targetPropertyId: "twice", rollupFunction: "sum" }),
          property("summary", "formula", { expression: 'prop("from formula") + prop("twice")' }),
          property("twice", "formula", { expression: 'prop("n") * 2' }),
          property("other data", "formula", { expression: 'if(prop("n") > 0, prop("link").prop("n"), 0)' }),
          property("labels", "formula", { expression: 'join(prop("link"), ", ")' }),
          property("constant", "formula", { expression: "1 + 1" }),
        ]);
      }
      const input = (databaseId: string): IncrementalDatabaseEvaluationInput => ({
        ...preferences,
        databaseId,
        properties: allProperties.get(databaseId)!,
        rows: allRows.get(databaseId)!,
        relatedDatabase: (id) => ({
          kind: "available",
          value: {
            properties: allProperties.get(id)!,
            row: (rowId) => {
              const row = allRows.get(id)!.find((candidate) => candidate.id === rowId);
              return row ? { kind: "available", value: { label: row.title, raw: { kind: "available", value: row } } } : { kind: "empty" };
            },
          },
        }),
      });
      const snapshots = new Map(["a", "b"].map((db) => [db, snapshotDatabaseEvaluation(input(db))]));
      let seed = 0x62a19;
      const random = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed >>> 8) % n;
      };
      let reused = 0;
      for (let i = 0; i < 120; i++) {
        const db = random(2) ? "a" : "b";
        const other = db === "a" ? "b" : "a";
        const changes: EvaluationChange[] = [];
        const rows = allRows.get(db)!;
        const at = random(10);
        const row = rows[at]!;
        if (i % 3 === 0) {
          const linked = allRows.get(other)!;
          const to = random(10);
          const target = linked[to]!;
          const withTarget = (value: unknown, id: string) => {
            const ids = (value as string[] | null) ?? [];
            return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id];
          };
          rows[at] = { ...row, values: { ...row.values, link: withTarget(row.values.link, target.id) } };
          linked[to] = { ...target, values: { ...target.values, link: withTarget(target.values.link, row.id) } };
          changes.push({ databaseId: db, rowId: row.id, propertyId: "link" }, { databaseId: other, rowId: target.id, propertyId: "link" });
        } else if (i % 7 === 0) {
          rows[at] = { ...row, title: `Edit ${i}` };
          changes.push({ databaseId: db, rowId: row.id });
        } else {
          rows[at] = { ...row, values: { ...row.values, n: random(20) - 5 } };
          changes.push({ databaseId: db, rowId: row.id, propertyId: "n" });
        }
        for (const [db, previous] of snapshots) {
          const args = input(db);
          const delta = updateDatabaseEvaluation(args, previous, changes);
          const full = evaluateDatabaseRows(args);
          const affected = affectedDatabaseCells(previous, changes);
          for (const [id, actual] of delta.rows) {
            const expect = full.rows.get(id)!;
            if (!affected.has(id) && actual === previous.rows.get(id)) reused++;
            for (const [field, value] of Object.entries(expect.values)) {
              if (JSON.stringify(actual.values[field]) !== JSON.stringify(value))
                return { edit: i, db, id, field, actual: actual.values[field] as Value, expected: value as Value };
            }
          }
          snapshots.set(db, delta);
        }
      }
      return { edits: 120, retainedUnaffectedRows: reused > 1200 };
    },
    { edits: 120, retainedUnaffectedRows: true },
  );
});
