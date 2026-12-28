import assert from "node:assert/strict";
import { test } from "node:test";
import { uniqueIdText } from "../src/databases.js";
import { projectKeySchema, rowKeySchema, rowKeysSchema, rowKeyText } from "../src/row-keys.js";

test("a project's key is typed in any case and kept in capitals", () => {
  assert.equal(projectKeySchema.parse(" web "), "WEB");
  assert.equal(projectKeySchema.parse("a1b2c3d4e5"), "A1B2C3D4E5");
  for (const key of ["", "1A", "A-B", "A B", "É", "ABCDEFGHIJK", "A\nB"]) assert(!projectKeySchema.safeParse(key).success, key);
});

test("a row's key is a project key and a number", () => {
  for (const key of ["WEB-1", "A-9007199254740991"]) assert.equal(rowKeySchema.parse(key), key);
  for (const key of ["WEB", "WEB-", "WEB-0", "WEB-01", "WEB--1", "web-1", "12", "WEB-1 ", "WEB-1.5", "A-9007199254740992"])
    assert(!rowKeySchema.safeParse(key).success, key);
});

test("keys are held by column, and come back as they were", () => {
  assert.deepEqual(rowKeysSchema.parse(JSON.parse('{"id":"WEB-12"}')), { id: "WEB-12" });
  for (const keys of [{ id: 12 }, { "": "WEB-1" }, { id: null }]) assert(!rowKeysSchema.safeParse(keys).success);
});

test("a column numbered by project shows the key, or the bare number", () => {
  const config = { prefix: "OLD", numberBy: { relationPropertyId: "project", keyPropertyId: "key" } };
  assert.equal(rowKeyText(config, 12, "WEB-12"), "WEB-12");
  assert.equal(rowKeyText(config, 12), "12");
  assert.equal(rowKeyText(config, undefined), "");
});

test("a key is shown without the settings too, as on public pages", () => {
  assert.equal(rowKeyText({}, 12, "WEB-12"), "WEB-12");
  assert.equal(rowKeyText({ prefix: "OLD" }, 12, "WEB-12"), "WEB-12");
});

test("a finished text stays as it is, as in the list of a rollup", () => {
  assert.equal(rowKeyText({ prefix: "OLD" }, "WEB-12"), "WEB-12");
});

test("without a key, any other column shows what it shows today", () => {
  for (const config of [{}, { prefix: "" }, { prefix: "TASK" }, { prefix: "Tâche" }])
    for (const value of [12, 0, null, undefined])
      assert.equal(rowKeyText(config, value), uniqueIdText({ config } as Parameters<typeof uniqueIdText>[0], value));
});
