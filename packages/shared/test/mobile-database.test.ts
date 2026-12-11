import assert from "node:assert/strict";
import { test } from "node:test";
import { mobileDatabaseRows, type MobileDatabaseFrame } from "../src/mobile-database.js";

function row(id: string, after: string | null): MobileDatabaseFrame {
  return {
    type: "row",
    after,
    computed: {},
    row: {
      id,
      pageType: "document",
      title: id,
      icon: null,
      values: {},
      cover: null,
      coverPosition: 0,
      createdAt: "2026-03-08T06:30:01Z",
      updatedAt: "2026-03-08T06:30:01Z",
      createdBy: null,
    },
  };
}

test("rejects two rows with the same predecessor", () => {
  assert.throws(() => mobileDatabaseRows([row("first", null), row("second", "first"), row("third", "first")]), /Invalid database row order/);
});

test("rejects rows unreachable from the start of the order", () => {
  assert.throws(() => mobileDatabaseRows([row("first", null), row("orphan", "missing")]), /Invalid database row order/);
});
