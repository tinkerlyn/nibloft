import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseEvaluationInput } from "../src/index.js";

test("the explicit calendar still uses its zone after the process zone changes", async () => {
  const old = process.env.TZ;
  try {
    process.env.TZ = "Europe/Amsterdam";
    const { evaluateDatabaseRows } = await import("../src/index.js");
    const input: DatabaseEvaluationInput = {
      databaseId: "dates",
      locale: "en",
      timeZone: "Europe/Amsterdam",
      personName: () => "",
      functions: () => undefined,
      now: () => 0,
      relatedDatabase: () => ({ kind: "empty" }),
      rows: [{ id: "row", title: "", values: {} }],
      properties: [{ id: "hour", name: "Hour", type: "formula", position: 0, config: { expression: "hour(fromTimestamp(1767268800000))" } }],
    };
    const hour = () => evaluateDatabaseRows(input).rows.get("row")?.values.hour;
    assert.deepEqual(hour(), { kind: "number", value: 13 });
    process.env.TZ = "America/New_York";
    assert.equal(new Date(1767268800000).getHours(), 7);
    assert.deepEqual(hour(), { kind: "number", value: 13 });
    assert.deepEqual(evaluateDatabaseRows({ ...input, timeZone: "America/New_York" }).rows.get("row")?.values.hour, { kind: "number", value: 7 });
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});
