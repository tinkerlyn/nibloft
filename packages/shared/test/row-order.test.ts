import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyView,
  mobileCommandSchema,
  nestRows,
  ORDER_STEPS,
  placeAfterStep,
  placeAt,
  placeRowInput,
  updateRowInput,
  withRowPlaced,
  type DatabaseProperty,
  type DatabaseRow,
  type ViewContext,
} from "../src/index.ts";

const rows = [..."ABCD"].map((id) => ({ id }));
const text = (list: { id: string }[]) => list.map(({ id }) => id).join("");

describe("the order by hand", () => {
  it("names a place by the row above it, or by the first one", () => {
    assert.deepEqual(
      [0, 1, 4].map((index) => placeAt(rows, index)),
      [{ before: "A" }, { after: "A" }, { after: "D" }],
    );
    assert.equal(placeAt([], 0), undefined);
  });

  it("puts a row in a place, and leaves the list as it is for one that isn't there", () => {
    assert.equal(text(withRowPlaced(rows, "D", { after: "A" })), "ADBC");
    assert.equal(text(withRowPlaced(rows, "A", { before: "D" })), "BCAD");
    assert.equal(text(withRowPlaced(rows, "C", { after: null })), "CABD");
    for (const [id, target] of [
      ["A", "X"],
      ["X", "A"],
      ["A", "A"],
    ] as const)
      assert.equal(withRowPlaced(rows, id, { after: target }), rows);
  });

  it("steps up and down, as far as there is somewhere to go", () => {
    const stepped = (id: string) =>
      ORDER_STEPS.map((step) => placeAfterStep(rows, id, step)).map((to) => to && [text(withRowPlaced(rows, id, to.place)), to.index]);
    assert.deepEqual(stepped("B"), [
      ["BACD", 0],
      ["BACD", 0],
      ["ACBD", 2],
      ["ACDB", 3],
    ]);
    assert.deepEqual(stepped("A"), [undefined, undefined, ["BACD", 1], ["BCDA", 3]]);
    assert.deepEqual(stepped("D").slice(2), [undefined, undefined]);
  });

  it("is between two rows in every view of them, whichever rows lie between those", () => {
    // Two groups that alternate; a drop at the top of the second is not before the first row of the other.
    const group = (list: { id: string }[]) => list.filter(({ id }) => "BDX".includes(id));
    const mixed = [...rows, { id: "X" }];
    const at = (index: number) => withRowPlaced(mixed, "X", placeAt([{ id: "B" }, { id: "D" }], index)!);
    assert.deepEqual(
      [0, 1, 2].map((index) => [text(at(index)), text(group(at(index)))]),
      [
        ["AXBCD", "XBD"],
        ["ABXCD", "BXD"],
        ["ABCDX", "BDX"],
      ],
    );
  });

  it("holds for a row with sub-items that come before it, too", () => {
    const row = (id: string, parent?: string) => ({ id, values: { parent: parent ? [parent] : [] } }) as unknown as DatabaseRow;
    const all = [row("a1", "A"), row("B"), row("A"), row("C")];
    const shown = (some: DatabaseRow[]) => nestRows(some, all, "parent").map(({ row, depth }) => `${depth}${row.id}`);
    assert.deepEqual(shown(all), ["0B", "0A", "1a1", "0C"]);
    // Only there for its sub-item: where that one is.
    assert.deepEqual(shown(all.filter(({ id }) => id !== "A")), ["0A", "1a1", "0B", "0C"]);
  });

  it("is that of the sort where there is one: of the parents among themselves, and of the sub-items within each", () => {
    const row = (id: string, rank: number, parent?: string) => ({ id, title: id, values: { rank, parent: parent ? [parent] : [] } }) as unknown as DatabaseRow;
    const all = [row("A", 3), row("a1", 9, "A"), row("a2", 1, "A"), row("a3", 5, "A"), row("B", 2), row("b1", 8, "B"), row("b2", 4, "B"), row("C", 7)];
    const properties = [
      { id: "rank", name: "Rank", type: "number", config: {} },
      { id: "parent", name: "Parent", type: "relation", config: {} },
    ] as unknown as DatabaseProperty[];
    const context = { properties, rows: all, related: {}, users: [], me: null } as unknown as ViewContext;
    const tree = (direction: "asc" | "desc") =>
      nestRows(applyView(context, { sorts: [{ propertyId: "rank", direction }] }), all, "parent").map(({ row, depth }) => `${depth}${row.id}`);
    // a2 comes first of all by itself, and doesn't take A along.
    assert.deepEqual(tree("asc"), ["0B", "1b2", "1b1", "0A", "1a2", "1a3", "1a1", "0C"]);
    assert.deepEqual(tree("desc"), ["0C", "0A", "1a1", "1a3", "1a2", "0B", "1b1", "1b2"]);
  });
});

it("a place is one of the two, on the web and in a device's command", () => {
  for (const place of [{ after: "A" }, { after: null }, { before: "A" }]) {
    assert.equal(placeRowInput.safeParse(place).success, true);
    assert.deepEqual(updateRowInput.parse(place), { values: {}, ...place });
  }
  for (const place of [{ after: "A", before: "B" }, { before: null }, { after: "" }]) {
    assert.equal(placeRowInput.safeParse(place).success, false);
    assert.equal(updateRowInput.safeParse(place).success, false);
  }
  assert.equal(placeRowInput.safeParse({}).success, false);
  const id = "018f0000-0000-7000-8000-000000000001";
  const command = (more: object) =>
    mobileCommandSchema.safeParse({ id, type: "row.setCells", payload: { id: "r", databaseId: "d", values: {}, ...more }, base: {}, dependsOn: [] }).success;
  assert.deepEqual([{ after: null }, { before: "x" }, { after: "x", before: "y" }, { after: "x", fileUploadId: id }].map(command), [true, true, false, false]);
});
