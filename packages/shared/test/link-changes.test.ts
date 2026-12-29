import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseProperty } from "../src/databases.js";
import { changeWithout, changedLinks, isLinkChange, joinedInput, linkChangeSchema, writtenCell, type CellInput } from "../src/link-changes.js";
import { moveInput } from "../src/views.js";

test("a change keeps the order of the others, and puts new entries last", () => {
  assert.deepEqual(changedLinks(["a", "b", "c"], { add: ["d", "a", "d"], remove: ["b", "x"] }), ["a", "c", "d"]);
  assert.deepEqual(changedLinks(["a", "b"], { add: ["a"], remove: ["a"] }), ["b", "a"]);
  assert.equal(writtenCell(["a"], { remove: ["a"] }), null);
  assert.deepEqual(writtenCell(undefined, { add: ["a"] }), ["a"]);
  assert.deepEqual(writtenCell(["a"], ["b"]), ["b"]);
});

test("a change is told from a value, and its form is checked", () => {
  for (const value of [null, "a", ["a"], {}, { start: "2026-12-29", end: null }]) assert.equal(isLinkChange(value), false);
  assert.ok(isLinkChange({ remove: ["a"] }));
  assert.ok(linkChangeSchema.safeParse({ add: ["a"] }).success);
  for (const value of [{ add: "a" }, { add: [""] }, { add: ["a"], more: 1 }, { add: Array(501).fill("a") }]) assert.ok(!linkChangeSchema.safeParse(value).success);
});

test("two joined inputs do what they do one after the other, whatever the cell has by then", () => {
  let seed = 7;
  const random = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >>> 8) % n;
  const some = () => ["a", "b", "c", "d", "e"].filter(() => random(3) === 0);
  const input = (): CellInput => (random(4) ? { add: some(), remove: some() } : some());
  const set = (value: unknown) => [...((value as string[] | null) ?? [])].sort();
  for (let i = 0; i < 5000; i++) {
    const [cell, first, second] = [some(), input(), input()];
    assert.deepEqual(set(writtenCell(cell, joinedInput(first, second))), set(writtenCell(writtenCell(cell, first), second)));
    // What a later write that the server has taken already leaves of an earlier one never undoes the later one.
    if (!isLinkChange(first)) continue;
    const rest = changeWithout(first, second);
    const both = writtenCell(writtenCell(cell, first), second);
    assert.deepEqual(set(rest ? writtenCell(both, rest) : both), set(both));
  }
});

test("a card moved between groups of a relation writes the two links that change", () => {
  const relation = (config = {}) => ({ id: "r", name: "R", type: "relation", position: 0, config: { databaseId: "db", ...config } }) as DatabaseProperty;
  assert.deepEqual(moveInput(relation(), ["a", "b"], "a", "c"), { add: ["c"], remove: ["a"] });
  assert.deepEqual(moveInput(relation(), ["a"], "a", ""), { remove: ["a"] });
  assert.deepEqual(moveInput(relation(), null, "", "c"), { add: ["c"] });
  // One entry only: the new one takes the place of whatever is there.
  assert.deepEqual(moveInput(relation({ single: true }), ["a"], "a", "c"), ["c"]);
  assert.deepEqual(moveInput(relation({ single: true }), ["a"], "a", ""), { remove: ["a"] });
});
