import assert from "node:assert/strict";
import { test } from "node:test";
import { PROPERTY_TYPES, type PropertyType } from "../src/databases.js";
import { arrangePage, type ArrangeInput } from "../src/page-arrangement.js";
import { presentationDocumentSchema, type PresentationDocument, type PresentationSection, type ShowWhen } from "../src/presentation.js";

const column = (id: string, type: PropertyType = "text") => ({ id, type });
const on = (propertyId: string, ...isAnyOf: string[]): ShowWhen => ({ propertyId, isAnyOf });
const section = (id: string, items: (string | [string, "always" | "filled" | "never"])[], extra: object = {}) => ({
  id,
  kind: "properties" as const,
  title: id,
  folded: false,
  items: items.map((item) => (typeof item === "string" ? { propertyId: item, show: "always" as const } : { propertyId: item[0], show: item[1] })),
  ...extra,
});
const layout = (id: string, main: PresentationSection[], when?: ShowWhen, side: PresentationSection[] = []) => ({
  id,
  name: "",
  ...(when && { when }),
  tabs: [{ id: "t", name: "", main, side }],
});
const doc = (layouts: PresentationDocument["layouts"], properties: Record<string, ShowWhen> = {}) =>
  presentationDocumentSchema.parse({ format: 1, layouts, properties });

/** Section ids ("More" is null) with their columns, and the hidden ones with their reasons. */
function shown(input: ArrangeInput) {
  const { sections, hidden } = arrangePage(input);
  return {
    sections: sections.map(({ id, propertyIds }) => [id, ...propertyIds]),
    hidden: Object.fromEntries(hidden.map(({ propertyId, reason }) => [propertyId, reason])),
  };
}

const properties = [column("name", "title"), column("kind", "select"), column("steps"), column("budget", "number"), column("done", "checkbox")];

test("without a document every column but the title shows, in one list without a heading", () => {
  for (const document of [null, undefined, doc([])])
    assert.deepEqual(arrangePage({ document, properties, values: {} }), {
      sections: [{ id: null, title: "", folded: false, headed: false, propertyIds: ["kind", "steps", "budget", "done"] }],
      hidden: [],
    });
  assert.deepEqual(arrangePage({ document: null, properties: [column("name", "title")], values: {} }), { sections: [], hidden: [] });
});

test("sections come in their order, main before side, and what stands in none under More, in the database's order", () => {
  const document = doc([layout("l", [section("b", ["done"]), { id: "text", kind: "text", title: "", folded: false }], undefined, [section("a", ["kind"])])]);
  assert.deepEqual(shown({ document, properties, values: {} }), {
    sections: [
      ["b", "done"],
      ["a", "kind"],
      [null, "steps", "budget"],
    ],
    hidden: {},
  });
  const added = [...properties, column("new")];
  assert.deepEqual(shown({ document, properties: added, values: {} }).sections.at(-1), [null, "steps", "budget", "new"]);
});

test("a section has a heading once it isn't the only one, has a title or is folded", () => {
  const headed = (...sections: PresentationSection[]) =>
    arrangePage({ document: doc([layout("l", sections)]), properties: [column("kind", "select"), column("steps")], values: {} }).sections.map(
      (entry) => entry.headed,
    );
  const all: Parameters<typeof section>[1] = ["kind", "steps"];
  assert.deepEqual(headed(section("s", all, { title: "" })), [false]);
  assert.deepEqual(headed(section("s", all)), [true]);
  assert.deepEqual(headed(section("s", all, { title: "", folded: true })), [true]);
  assert.deepEqual(headed(section("s", ["kind"], { title: "" })), [true, true]);
});

test("every type of controlling column decides", () => {
  const cases: [PropertyType, string, unknown, unknown[]][] = [
    ["select", "bug", "bug", ["idea", null, undefined]],
    ["status", "open", "open", ["closed", null]],
    ["multi_select", "web", ["ios", "web"], [["ios"], [], null, undefined]],
    ["relation", "row-1", ["row-2", "row-1"], [["row-2"], [], undefined]],
    ["person", "ann", ["ann"], [["ben"], [], null]],
    ["checkbox", "true", true, [false, null, undefined]],
    ["checkbox", "false", false, [true]],
    ["checkbox", "false", undefined, [true]],
  ];
  for (const [type, id, met, others] of cases) {
    const input = { document: doc([], { steps: on("by", id) }), properties: [column("by", type), column("steps")] };
    assert.deepEqual(shown({ ...input, values: { by: met } }), { sections: [[null, "by", "steps"]], hidden: {} }, `${type} ${id}`);
    for (const value of others)
      assert.deepEqual(shown({ ...input, values: { by: value } }), { sections: [[null, "by"]], hidden: { steps: "condition" } }, `${type} ${String(value)}`);
  }
});

test("any of several values is enough, and an unknown one harms nothing", () => {
  const document = doc([], { steps: on("kind", "gone", "bug", "incident") });
  assert.deepEqual(shown({ document, properties, values: { kind: "incident" } }).hidden, {});
  assert.deepEqual(shown({ document, properties, values: { kind: "idea" } }).hidden, { steps: "condition" });
});

test("a link the reader can't see counts as none", () => {
  const document = doc([], { steps: on("project", "secret") });
  // The cells they get hold readable ids only.
  assert.deepEqual(shown({ document, properties: [column("project", "relation"), column("steps")], values: { project: [] } }).hidden, { steps: "condition" });
});

test("a condition whose column is gone holds in the app, and doesn't on a public page", () => {
  const document = doc([layout("l", [section("s", ["budget"], { when: on("gone", "x") })])], { steps: on("gone", "x"), done: on("budget", "x") });
  assert.deepEqual(shown({ document, properties, values: {} }).hidden, {});
  assert.deepEqual(shown({ document, properties, values: {}, gone: false }).hidden, { steps: "condition", budget: "section", done: "condition" });
});

test("a condition on an option that was deleted hides, like any other that isn't met", () => {
  assert.deepEqual(shown({ document: doc([], { steps: on("kind", "deleted") }), properties, values: { kind: "bug" } }).hidden, { steps: "condition" });
});

test("a column gone from the database, or not for this reader, leaves no trace", () => {
  const document = doc([layout("l", [section("s", ["gone", "kind"]), section("empty", ["gone-too"])])], { gone: on("kind", "bug") });
  assert.deepEqual(shown({ document, properties: [column("kind", "select")], values: {} }), { sections: [["s", "kind"]], hidden: {} });
});

test("unknown and other kinds of sections are skipped", () => {
  const later = { id: "later", kind: "chart", items: [{ propertyId: "kind", show: "never" }] };
  const document = doc([layout("l", [later, { id: "x", kind: "links", title: "", folded: false }, section("s", ["steps"])])]);
  assert.deepEqual(shown({ document, properties, values: {} }), {
    sections: [
      ["s", "steps"],
      [null, "kind", "budget", "done"],
    ],
    hidden: {},
  });
});

test("a section's condition takes its columns away, not to More", () => {
  const document = doc([layout("l", [section("bug", ["steps", "budget"], { when: on("kind", "bug") })])]);
  assert.deepEqual(shown({ document, properties, values: { kind: "bug" } }).sections, [
    ["bug", "steps", "budget"],
    [null, "kind", "done"],
  ]);
  assert.deepEqual(shown({ document, properties, values: { kind: "idea" } }), {
    sections: [[null, "kind", "done"]],
    hidden: { steps: "section", budget: "section" },
  });
});

test("the reason is the first of: its condition, its section, never, empty", () => {
  const items: Parameters<typeof section>[1] = [["steps", "never"], ["budget", "filled"], "done"];
  const arranged = (when: ShowWhen | undefined, own: Record<string, ShowWhen>) =>
    shown({ document: doc([layout("l", [section("s", items, when && { when })])], own), properties, values: { kind: "idea" } }).hidden;
  assert.deepEqual(arranged(undefined, {}), { steps: "never", budget: "empty" });
  assert.deepEqual(arranged(on("kind", "bug"), { steps: on("kind", "bug") }), { steps: "condition", budget: "section", done: "section" });
});

test("the first layout whose condition holds is used, else the one without, else none", () => {
  const document = doc([layout("rest", [section("r", ["steps"])]), layout("bug", [section("b", ["steps"])], on("kind", "bug"))]);
  const used = (values: object, from = document) => shown({ document: from, properties, values: { ...values } }).sections[0]![0];
  assert.equal(used({ kind: "bug" }), "b");
  assert.equal(used({ kind: "idea" }), "r");
  assert.equal(used({ kind: "idea" }, { ...document, layouts: document.layouts.slice(1) }), null);
});

test("'when filled' knows every type of column", () => {
  const list = { kind: "list", values: [] };
  const filled: Partial<Record<PropertyType, unknown>> = {
    number: 0,
    currency: 0,
    percent: 0,
    checkbox: true,
    multi_select: ["a"],
    relation: ["a"],
    person: ["a"],
    created_by: ["a"],
    last_edited_by: ["a"],
    file: [{ id: "a", name: "a" }],
    date: { start: "2026-12-28" },
    formula: { kind: "number", value: 0 },
    rollup: { kind: "list", values: ["a"] },
    unique_id: 0,
  };
  const empty: Partial<Record<PropertyType, unknown[]>> = { checkbox: [false], formula: [{ kind: "text", value: "" }], rollup: [list], text: [""] };
  for (const type of PROPERTY_TYPES) {
    if (type === "title") continue;
    const input = { document: doc([layout("l", [section("s", [["it", "filled"]])])]), properties: [column("it", type)] };
    assert.deepEqual(shown({ ...input, values: { it: filled[type] ?? "a" } }), { sections: [["s", "it"]], hidden: {} }, type);
    for (const value of [null, undefined, [], ...(empty[type] ?? [])])
      // A button is an action, never empty.
      assert.deepEqual(shown({ ...input, values: { it: value } }).hidden, type === "button" ? {} : { it: "empty" }, `${type} ${JSON.stringify(value)}`);
  }
});

test("a column being edited stays where it is, whatever hides it, and the others go", () => {
  const document = doc([layout("l", [section("bug", ["steps", ["budget", "never"]], { when: on("kind", "bug") })])], { done: on("kind", "bug") });
  const values = { kind: "idea" };
  assert.deepEqual(shown({ document, properties, values, keep: "steps" }), {
    sections: [
      ["bug", "steps"],
      [null, "kind"],
    ],
    hidden: { budget: "section", done: "condition" },
  });
  assert.deepEqual(shown({ document, properties, values, keep: "done" }).sections, [[null, "kind", "done"]]);
});

test("a column with a place elsewhere is neither shown nor counted, and still decides", () => {
  const document = doc([layout("l", [section("s", ["steps", "budget"])])], { budget: on("kind", "bug"), done: on("kind", "bug") });
  const elsewhere = (id: string) => id === "budget" || id === "kind";
  assert.deepEqual(shown({ document, properties, elsewhere, values: { kind: "bug" } }), { sections: [["s", "steps"], [null, "done"]], hidden: {} });
  assert.deepEqual(shown({ document, properties, elsewhere, values: {} }), { sections: [["s", "steps"]], hidden: { done: "condition" } });
});
