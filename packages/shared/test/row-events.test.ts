import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENT_SOURCES, ROW_EVENT_KINDS, type RowEvent, rowEventSchema } from "../src/row-events.js";

const event: RowEvent = {
  id: "0199b0a0-0000-7000-8000-000000000001",
  kind: "row.changed",
  at: "2026-12-27T09:30:00.000Z",
  operationId: "edit-12345678",
  actorId: "u1",
  executor: { type: "automation", id: "a1" },
  source: "automation",
  depth: 1,
  causeId: "0199b0a0-0000-7000-8000-000000000000",
  spaceId: "s1",
  databaseId: "db",
  rowId: "r1",
  projectId: "p1",
  changes: [
    { kind: "value", propertyId: "status", before: null, after: "done" },
    { kind: "links", propertyId: "project", added: [{ rowId: "p1", databaseId: "projects" }], removed: [] },
  ],
  values: { status: "done", project: ["p1"], due: { start: "2026-12-31" } },
};
const accepts = (extra: object) => rowEventSchema.safeParse({ ...event, ...extra }).success;

test("an event comes back from JSON and parsing as it was", () => {
  assert.deepEqual(rowEventSchema.parse(JSON.parse(JSON.stringify(event))), event);
  const byNobody: RowEvent = {
    ...event,
    kind: "row.created",
    actorId: null,
    executor: null,
    source: "unknown",
    depth: 0,
    causeId: null,
    projectId: null,
    changes: [],
  };
  assert.deepEqual(rowEventSchema.parse(JSON.parse(JSON.stringify(byNobody))), byNobody);
});

test("every kind and source is accepted, and no other", () => {
  for (const kind of ROW_EVENT_KINDS) assert(accepts({ kind }));
  for (const source of EVENT_SOURCES) assert(accepts({ source }));
  assert(!accepts({ kind: "row.linked" }));
  assert(!accepts({ source: "elsewhere" }));
});

test("every field is there, and none is unknown", () => {
  for (const key of Object.keys(event)) {
    const { [key as keyof RowEvent]: _left, ...rest } = event;
    assert(!rowEventSchema.safeParse(rest).success, key);
  }
  assert(!accepts({ extra: 1 }));
  assert(!accepts({ executor: { type: "automation", id: "a1", name: "Close the parent" } }));
  assert(!accepts({ changes: [{ ...event.changes[1], added: [{ rowId: "p1", databaseId: "projects", title: "Secret" }] }] }));
});

test("only a change has to change something, each column once", () => {
  assert(!accepts({ changes: [] }));
  assert(accepts({ kind: "row.trashed", changes: [] }));
  assert(!accepts({ changes: [event.changes[0], event.changes[0]] }));
  assert(!accepts({ changes: [{ kind: "links", propertyId: "project", added: [], removed: [] }] }));
});

test("the numbers and times are checked", () => {
  assert(accepts({ depth: 0 }));
  for (const depth of [-1, 1.5, 101]) assert(!accepts({ depth }));
  assert(!accepts({ at: "yesterday" }));
  assert(!accepts({ id: "1" }));
});
