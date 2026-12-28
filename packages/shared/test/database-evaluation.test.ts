import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  DATABASE_EVALUATOR_REVISION,
  computeCalc,
  evaluateDatabaseRows,
  snapshotDatabaseEvaluation,
  updateDatabaseEvaluation,
  type DatabaseProperty,
  type EvaluationRow,
  type IncrementalDatabaseEvaluationInput,
} from "../src/index.js";

const property = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({
  id,
  name: id,
  type,
  config,
  position: 0,
});

const environment = {
  locale: "en",
  timeZone: "UTC",
  now: () => 0,
  functions: () => undefined,
  personName: () => "",
  contextRevision: 0,
} as const;

// Append a record for the next evaluator revision after re-capturing server output.
const goldens = [
  { revision: 1, files: { "database-evaluation.json": "effc719396ee5b6550db9de5354dc838646bd1b76e2091f15d13d296a7efd7ad" } },
  {
    revision: 2,
    files: {
      "database-evaluation.json": "effc719396ee5b6550db9de5354dc838646bd1b76e2091f15d13d296a7efd7ad",
      "database-calendar.json": "7ae4c05a59bb254812a2d41fd04c7d0c0923ba3be2126cd61ff9e755ece3bd3c",
    },
  },
  {
    revision: 3,
    files: {
      "database-evaluation.json": "effc719396ee5b6550db9de5354dc838646bd1b76e2091f15d13d296a7efd7ad",
      "database-calendar.json": "7ae4c05a59bb254812a2d41fd04c7d0c0923ba3be2126cd61ff9e755ece3bd3c",
      "formula-dates.json": "cde03a08037115267e3741bf0141f48306a3725f662bf0696b9d77a3c005c841",
    },
  },
  {
    revision: 4,
    files: {
      "database-evaluation.json": "effc719396ee5b6550db9de5354dc838646bd1b76e2091f15d13d296a7efd7ad",
      "database-calendar.json": "7ae4c05a59bb254812a2d41fd04c7d0c0923ba3be2126cd61ff9e755ece3bd3c",
      "formula-dates.json": "cde03a08037115267e3741bf0141f48306a3725f662bf0696b9d77a3c005c841",
    },
  },
  {
    revision: 5,
    files: {
      "database-evaluation.json": "effc719396ee5b6550db9de5354dc838646bd1b76e2091f15d13d296a7efd7ad",
      "database-calendar.json": "7ae4c05a59bb254812a2d41fd04c7d0c0923ba3be2126cd61ff9e755ece3bd3c",
      "formula-dates.json": "cde03a08037115267e3741bf0141f48306a3725f662bf0696b9d77a3c005c841",
    },
  },
  {
    revision: 6,
    files: {
      "database-evaluation.json": "effc719396ee5b6550db9de5354dc838646bd1b76e2091f15d13d296a7efd7ad",
      "database-calendar.json": "7ae4c05a59bb254812a2d41fd04c7d0c0923ba3be2126cd61ff9e755ece3bd3c",
      "formula-dates.json": "cde03a08037115267e3741bf0141f48306a3725f662bf0696b9d77a3c005c841",
    },
  },
] as const;

test("server golden bytes are pinned to the evaluator revision", () => {
  const { revision, files } = goldens.at(-1)!;
  assert.equal(DATABASE_EVALUATOR_REVISION, revision);
  for (const [file, hash] of Object.entries(files)) {
    const bytes = readFileSync(new URL(`./fixtures/${file}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), hash, `${file} changed. Add its checksum under a new evaluator revision.`);
  }
});

test("aggregations retain the original value on ties", () => {
  const values = ["2026-03-21T00:00:00Z", { start: "2026-03-21" }];
  assert.deepEqual(computeCalc("earliest", values, "date"), { kind: "date", value: values[0] });
  assert.deepEqual(computeCalc("latest", [...values].reverse(), "date"), { kind: "date", value: "2026-03-21" });
  assert.deepEqual(computeCalc("min", [-0, 0], "number"), { kind: "number", value: -0 });
  assert.deepEqual(computeCalc("max", [0, -0], "number"), { kind: "number", value: -0 });
});

test("nested label snapshots use linear dependency storage and resolver calls", () => {
  const properties = [
    property("title", "title"),
    property("link", "relation", { databaseId: "self" }),
    property("labels", "formula", { expression: 'join(prop("link").prop("link").flat(), ",")' }),
  ];
  function measure(count: number) {
    const rows: EvaluationRow[] = Array.from({ length: count }, (_, i) => ({
      id: String(i),
      title: `Row ${i}`,
      values: { link: [String((i + 1) % count)] },
    }));
    let lookups = 0;
    const input: IncrementalDatabaseEvaluationInput = {
      ...environment,
      databaseId: "self",
      properties,
      rows,
      relatedDatabase: () => ({
        kind: "available",
        value: {
          properties,
          row: (id) => {
            lookups++;
            const row = rows[Number(id)]!;
            return { kind: "available", value: { label: row.title, raw: { kind: "available", value: row } } };
          },
        },
      }),
    };
    const snapshot = snapshotDatabaseEvaluation(input);
    assert.equal(snapshot.traces.size, count);
    assert.deepEqual(snapshot.rows.get("0")?.values.labels, { kind: "text", value: "Row 2" });
    return { reads: [...snapshot.traces.values()].reduce((sum, trace) => sum + trace.reads.size, 0), lookups };
  }
  const small = measure(1_000);
  const large = measure(4_000);
  assert.ok(large.reads <= small.reads * 4.1, JSON.stringify({ small, large }));
  assert.ok(large.lookups <= small.lookups * 4.1, JSON.stringify({ small, large }));
});

test("incremental evaluation refreshes on schema, locale, time zone and clock changes", () => {
  const properties = [
    property("n", "number"),
    property("unused", "text"),
    property("amount", "formula", { expression: 'prop("n") * 2' }),
    property("day", "formula", { expression: "today()" }),
    property("instant", "formula", { expression: "now()" }),
    property("month", "formula", { expression: 'formatDate(parseDate("2026-01-31"), "MMMM")' }),
  ];
  let timestamp = Date.parse("2026-03-08T23:30:00Z");
  const input: IncrementalDatabaseEvaluationInput = {
    ...environment,
    now: () => timestamp,
    databaseId: "source",
    properties,
    rows: [
      { id: "edited", title: "", values: { n: 1 } },
      { id: "unchanged", title: "", values: { n: 2 } },
    ],
    relatedDatabase: () => ({ kind: "empty" }),
  };
  const initial = snapshotDatabaseEvaluation(input);
  const edit = [{ databaseId: "source", rowId: "edited", propertyId: "unused" }];
  function check(args: IncrementalDatabaseEvaluationInput, field: string, expected: unknown) {
    const delta = updateDatabaseEvaluation(args, initial, edit);
    assert.deepEqual(delta.rows, evaluateDatabaseRows(args).rows, field);
    assert.deepEqual(delta.rows.get("unchanged")!.values[field], expected);
  }
  check({ ...input, properties: properties.map((p) => (p.id === "amount" ? { ...p, config: { expression: 'prop("n") * 3' } } : p)) }, "amount", {
    kind: "number",
    value: 6,
  });
  const renamed = { ...input, properties: properties.map((p) => (p.id === "n" ? { ...p, name: "renamed" } : p)) };
  assert.equal(updateDatabaseEvaluation(renamed, initial, edit).rows.get("unchanged")?.values.amount?.kind, "error");
  assert.deepEqual(updateDatabaseEvaluation(renamed, initial, edit).rows, evaluateDatabaseRows(renamed).rows);
  check({ ...input, properties: [...properties, property("new", "formula", { expression: "4" })] }, "new", { kind: "number", value: 4 });
  check({ ...input, locale: "fr" }, "month", { kind: "text", value: "janvier" });
  check({ ...input, timeZone: "Asia/Kolkata" }, "day", { kind: "date", value: "2026-03-09" });
  timestamp += 1000;
  check(input, "instant", { kind: "date", value: "2026-03-08T23:30:01.000Z" });
  timestamp += 3_600_000;
  check(input, "day", { kind: "date", value: "2026-03-09" });
});

test("incremental evaluation refreshes on function registry identity or projection revision changes", () => {
  let label = "old";
  const input: IncrementalDatabaseEvaluationInput = {
    ...environment,
    personName: () => label,
    databaseId: "source",
    properties: [
      property("person", "person"),
      property("label", "formula", { expression: 'join(prop("person"))' }),
      property("plugin", "formula", { expression: "testFn()" }),
    ],
    rows: [{ id: "row", title: "", values: { person: ["person-id"] } }],
    relatedDatabase: () => ({ kind: "empty" }),
  };
  const previous = snapshotDatabaseEvaluation(input);
  assert.strictEqual(updateDatabaseEvaluation(input, previous, []).rows.get("row"), previous.rows.get("row"));
  const installed: IncrementalDatabaseEvaluationInput = {
    ...input,
    functions: () => ({ name: "testFn", spec: { min: 0, max: 0, run: () => 42 } }),
  };
  assert.deepEqual(updateDatabaseEvaluation(installed, previous, []).rows.get("row")?.values.plugin, { kind: "number", value: 42 });
  label = "new";
  assert.deepEqual(updateDatabaseEvaluation({ ...input, contextRevision: 1 }, previous, []).rows.get("row")?.values.label, { kind: "text", value: "new" });
});
