import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  CHANGE_SOURCES,
  type RecordedChange,
  RECORD_MAX_TEXT,
  recordedChangeSchema,
  ROW_CHANGE_KINDS,
  type RowEvent,
  rowEventSchema,
  textLength,
} from "../src/row-events.js";

const change: RecordedChange = {
  id: 12,
  operationId: "0199b0a0-0000-7000-8000-000000000001",
  at: 1798363800000,
  kind: "row.changed",
  source: "automation",
  depth: 1,
  causeId: 11,
  actorId: "u1",
  executor: { type: "automation", id: "a1" },
  databaseId: "db",
  rowId: "r1",
  cells: {
    status: [null, "o2", { column: "Status", names: { o2: "Done" } }],
    due: [{ start: "2026-12-27" }, { start: "2026-12-31" }],
    project: [["p1"], ["p2"], { column: "Project", databaseId: "projects" }],
    note: ["short", { length: 20_000 }],
  },
};
const { id, ...shared } = change;
const event: RowEvent = { ...shared, id: 3, changeId: id, cells: { note: ["short", "x".repeat(20_000)] }, snapshot: { status: "o2" } };

const records = (extra: object) => recordedChangeSchema.safeParse({ ...change, ...extra }).success;
const sends = (extra: object) => rowEventSchema.safeParse({ ...event, ...extra }).success;
const long = "x".repeat(RECORD_MAX_TEXT + 1);

test("a line of the record and an event come back from JSON and parsing as they were", () => {
  assert.deepEqual(recordedChangeSchema.parse(JSON.parse(JSON.stringify(change))), change);
  assert.deepEqual(rowEventSchema.parse(JSON.parse(JSON.stringify(event))), event);
  const byNobody: RecordedChange = { ...change, kind: "row.created", source: "unknown", depth: 0, causeId: null, actorId: null, executor: null, cells: null };
  assert.deepEqual(recordedChangeSchema.parse(JSON.parse(JSON.stringify(byNobody))), byNobody);
});

test("the stored numbers of kinds and sources stay what they are", () => {
  assert.deepEqual(ROW_CHANGE_KINDS, ["row.created", "row.changed", "row.moved", "row.trashed", "row.restored", "comment.deleted"]);
  assert.equal(
    CHANGE_SOURCES.join(" "),
    "unknown web ipad api agent automation button form recurrence import plugin github other_side date_shift column copy repair",
  );
});

test("every field is there, and none is unknown", () => {
  for (const [schema, value] of [
    [recordedChangeSchema, change],
    [rowEventSchema, event],
  ] as const)
    for (const key of Object.keys(value)) {
      assert(!schema.safeParse({ ...value, [key]: undefined }).success, key);
      assert(!schema.safeParse({ ...value, extra: 1 }).success);
    }
  assert(!records({ source: "elsewhere" }));
  assert(!records({ kind: "row.deleted" }));
  assert(!records({ cells: { project: [[], ["p2"], { column: "Project", databaseId: "projects", titles: { p2: "Secret" } }] } }));
  assert(!records({ executor: { type: "automation", id: "a1", name: "Close the parent" } }));
});

test("a new row has no cells, and a changed one has some", () => {
  assert(records({ kind: "row.created", cells: null }));
  assert(!records({ kind: "row.created" }));
  assert(!records({ cells: null }));
  for (const kind of ["row.moved", "row.trashed", "row.restored"]) {
    assert(records({ kind }));
    assert(records({ kind, cells: null }));
    assert(!records({ kind, cells: {} }));
  }
  assert(!records({ cells: { status: ["o1", "o1"] } }));
});

test("two lists are the ids removed and added", () => {
  const list = (before: unknown, after: unknown) => records({ cells: { list: [before, after] } });
  assert(list([], ["a"]));
  assert(list(["a", "b"], []));
  for (const [before, after] of [
    [[], []],
    [["a"], ["a", "b"]],
    [["a", "a"], []],
    [[{ id: "a" }], []],
  ])
    assert(!list(before, after));
  // The column got another type.
  assert(list("a", ["a"]));
});

test("a line of the net is accepted as its SQL writes it", () => {
  const net = { source: "unknown", actorId: null, executor: null, depth: 0, causeId: null };
  // Every cell of the row, whole, those that stayed the same too.
  assert(records({ ...net, cells: { a: [["x"], ["x", "y"]], b: [["x"], ["x"]], c: [1, 1], d: [null, null], e: ["o1", "o1"], f: [[{ id: "x" }], []] } }));
  assert(!records({ cells: { c: [1, 1] } }));
  // 16 random bytes.
  for (let i = 0; i < 200; i++) {
    const operationId = randomBytes(16)
      .toString("hex")
      .replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
    assert(records({ ...net, operationId }), operationId);
  }
});

test("a text's length is that of SQLite", () => {
  const db = new DatabaseSync(":memory:");
  const sqlite = (text: string) => db.prepare("SELECT length(?) AS n").get(text)!.n;
  for (const text of ["", "abc", "é", "日本", "👍", "👩‍👩‍👧", "a👍b👍", "👍".repeat(1000)]) assert.equal(textLength(text), sqlite(text), text);
  assert(records({ cells: { note: ["👍".repeat(1000), null] } }));
  assert(!records({ cells: { note: ["👍".repeat(1001), null] } }));
});

test("the record keeps the length of a long text, an event the text", () => {
  assert(records({ cells: { note: [long.slice(1), null] } }));
  assert(!records({ cells: { note: [long, null] } }));
  // Another text of the same length is a change.
  assert(records({ cells: { note: [{ length: 5000 }, { length: 5000 }] } }));
  assert(sends({ cells: { note: [long, null] } }));
  assert(!sends({ cells: { note: [{ length: 5000 }, null] } }));
});

test("only the row changed directly has a snapshot", () => {
  assert(!sends({ source: "other_side" }));
  assert(sends({ source: "other_side", snapshot: null }));
});

test("the numbers are checked", () => {
  for (const extra of [{ depth: -1 }, { depth: 1.5 }, { depth: 101 }, { at: "2026-12-27" }, { id: 0 }, { causeId: "11" }, { operationId: "edit-12345678" }])
    assert(!records(extra), JSON.stringify(extra));
});
