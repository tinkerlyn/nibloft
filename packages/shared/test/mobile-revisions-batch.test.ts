import assert from "node:assert/strict";
import { test } from "node:test";
import { MOBILE_COMMAND_REVISIONS_BATCH_MAX, mobileCommandRevisionsBatchInput, mobileCommandRevisionsBatchSchema } from "../src/mobile-commands.js";
import { mobileOperationsSchema } from "../src/mobile.js";

const ids = (count: number) => Array.from({ length: count }, (_, index) => ({ id: "page-" + index }));

test("a batched revisions request names 1 to 100 distinct page or row selectors", () => {
  assert.ok(mobileCommandRevisionsBatchInput.safeParse({ items: ids(MOBILE_COMMAND_REVISIONS_BATCH_MAX) }).success);
  assert.ok(mobileCommandRevisionsBatchInput.safeParse({ items: [{ id: "a" }, { id: "a", field: "icon" }, { id: "a", field: "location" }] }).success);
  for (const items of [
    [],
    ids(MOBILE_COMMAND_REVISIONS_BATCH_MAX + 1),
    [{ id: "a" }, { id: "a" }],
    [
      { id: "a", field: "cover" },
      { id: "a", field: "cover" },
    ],
    [{ id: "a", field: "title" }],
    [{ id: "a", kind: "view", databaseId: "d" }],
    [{ id: "" }],
  ]) {
    assert.equal(mobileCommandRevisionsBatchInput.safeParse({ items }).success, false, JSON.stringify(items).slice(0, 80));
  }
  assert.equal(mobileCommandRevisionsBatchInput.safeParse({ items: [{ id: "a" }], extra: true }).success, false);
});

test("a batched answer carries a target or a client error per selector, nothing else", () => {
  const incarnation = "a".repeat(32);
  const target = { id: "a", revision: "0.1." + "a".repeat(64) + "." + "b".repeat(64), fields: {} };
  assert.ok(
    mobileCommandRevisionsBatchSchema.safeParse({ incarnation, results: [{ target }, { status: 404, error: "not_found", message: "Not found" }] }).success,
  );
  for (const result of [
    { status: 500, error: "internal", message: "x" },
    { status: 404, error: "Not Found", message: "x" },
    { status: 404, error: "not_found", message: "x", detail: {} },
    { target, status: 404 },
  ]) {
    assert.equal(mobileCommandRevisionsBatchSchema.safeParse({ incarnation, results: [result] }).success, false, JSON.stringify(result).slice(0, 80));
  }
  assert.equal(
    mobileCommandRevisionsBatchSchema.safeParse({ incarnation, results: Array(MOBILE_COMMAND_REVISIONS_BATCH_MAX + 1).fill({ target }) }).success,
    false,
  );
});

test("discovery declares the revisionsBatch flag", () => {
  assert.equal(mobileOperationsSchema.parse({ commands: { revisionsBatch: true } }).commands?.revisionsBatch, true);
});
