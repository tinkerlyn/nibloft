import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addSection,
  arrangedSections,
  controllingColumns,
  controlsSomething,
  deleteSection,
  foldSection,
  limitProperty,
  limitSection,
  moveProperty,
  moveSection,
  renameSection,
  showProperty,
  stepProperty,
  stepSection,
  startDocument,
  unplaced,
  withoutColumns,
} from "../src/arrange-page.js";
import { arrangePage } from "../src/page-arrangement.js";
import { presentationDocumentSchema, type PresentationDocument } from "../src/presentation.js";

const properties = [
  { id: "name", type: "title" as const },
  { id: "kind", type: "select" as const },
  { id: "steps", type: "text" as const },
  { id: "budget", type: "number" as const },
];
const ids = () => {
  let next = 0;
  return () => `n${++next}`;
};
const when = { propertyId: "kind", isAnyOf: ["bug"] };
const outline = (document: PresentationDocument) => {
  presentationDocumentSchema.parse(document);
  return arrangedSections(document).map(({ id, items }) => [id, ...items.map(({ propertyId }) => propertyId)]);
};
const list = (id: string, ...items: string[]) => ({
  id,
  kind: "properties" as const,
  title: id,
  folded: false,
  items: items.map((propertyId) => ({ propertyId, show: "always" as const })),
});

test("it starts with the page as it is", () => {
  const start = startDocument(properties, ids());
  assert.deepEqual(
    outline(start).map(([, ...items]) => items),
    [["kind", "steps", "budget"]],
  );
  const arranged = arrangePage({ document: start, properties, values: {} });
  assert.deepEqual(
    arranged.sections.map(({ headed, propertyIds }) => [headed, propertyIds]),
    [[false, ["kind", "steps", "budget"]]],
  );
  // A column made afterwards.
  assert.deepEqual(
    unplaced(start, [...properties, { id: "new", type: "text" }]).map(({ id }) => id),
    ["new"],
  );
});

test("properties move within a section, to another one, and to More and back", () => {
  let document = addSection(startDocument(properties, ids()), () => "b", "B");
  const first = arrangedSections(document)[0]!.id;
  document = moveProperty(document, "budget", first, "kind");
  assert.deepEqual(outline(document), [[first, "budget", "kind", "steps"], ["b"]]);
  document = moveProperty(document, "kind", "b");
  document = showProperty(document, "budget", "filled");
  document = moveProperty(document, "budget", "b", "kind");
  assert.deepEqual(outline(document), [
    [first, "steps"],
    ["b", "budget", "kind"],
  ]);
  // It keeps how it is shown.
  assert.equal(arrangedSections(document)[1]!.items[0]!.show, "filled");
  document = moveProperty(document, "budget", null);
  assert.deepEqual(
    unplaced(document, properties).map(({ id }) => id),
    ["budget"],
  );
  assert.deepEqual(outline(moveProperty(document, "budget", first, "gone")), [
    [first, "steps", "budget"],
    ["b", "kind"],
  ]);
  assert.equal(moveProperty(document, "kind", "b", "kind"), document);
});

test("step by step a property goes through all sections to More and back", () => {
  let document = presentationDocumentSchema.parse({
    format: 1,
    layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [list("a", "kind", "gone", "steps"), list("b"), list("c", "budget")], side: [] }] }],
    properties: {},
  });
  const step = (by: -1 | 1) => {
    document = stepProperty(document, properties, "kind", by);
    return outline(document)
      .map(([id, ...items]) => `${id}:${items.join()}`)
      .join(" ");
  };
  const way = [
    "a:kind,gone,steps b: c:budget",
    "a:gone,steps,kind b: c:budget",
    "a:gone,steps b:kind c:budget",
    "a:gone,steps b: c:kind,budget",
    "a:gone,steps b: c:budget,kind",
    "a:gone,steps b: c:budget",
  ];
  assert.deepEqual(
    [1, 1, 1, 1, 1].map(() => step(1)),
    way.slice(1),
  );
  assert.equal(step(1), way[5]);
  assert.deepEqual(
    [1, 2, 3].map(() => step(-1)),
    [way[4], way[3], way[2]],
  );
  assert.equal(step(-1), "a:gone,steps,kind b: c:budget");
  // Past a column that was deleted, whose place is kept.
  assert.equal(step(-1), "a:gone,kind,steps b: c:budget");
  assert.equal(stepProperty(document, properties, "kind", -1), document);
  assert.deepEqual(
    outline(stepSection(document, "c", -1)).map(([id]) => id),
    ["a", "c", "b"],
  );
  assert.deepEqual(
    outline(stepSection(document, "a", 1)).map(([id]) => id),
    ["b", "a", "c"],
  );
  assert.equal(stepSection(document, "c", 1), document);
});

test("sections are added after the last, named, folded, moved and deleted", () => {
  const base = startDocument(properties, ids());
  const first = arrangedSections(base)[0]!.id;
  let document = addSection(
    addSection(base, () => "b", "B"),
    () => "c",
    "C",
  );
  assert.deepEqual(
    outline(document).map(([id]) => id),
    [first, "b", "c"],
  );
  document = moveSection(document, "c", first);
  assert.deepEqual(
    outline(document).map(([id]) => id),
    ["c", first, "b"],
  );
  document = moveSection(document, "c", null);
  assert.deepEqual(
    outline(document).map(([id]) => id),
    [first, "b", "c"],
  );
  document = foldSection(renameSection(document, "b", "Costs"), "b", true);
  assert.deepEqual([arrangedSections(document)[1]!.title, arrangedSections(document)[1]!.folded], ["Costs", true]);
  document = deleteSection(document, first);
  assert.deepEqual(outline(document), [["b"], ["c"]]);
  assert.deepEqual(
    unplaced(document, properties).map(({ id }) => id),
    ["kind", "steps", "budget"],
  );
});

test("a section can be added to a document without a layout for all rows", () => {
  const only = presentationDocumentSchema.parse({
    format: 1,
    layouts: [{ id: "x", name: "", when, tabs: [{ id: "t", name: "", main: [list("s", "kind")], side: [] }] }],
    properties: {},
  });
  assert.deepEqual(outline(only), []);
  const document = addSection(only, ids(), "Mine");
  assert.deepEqual(outline(document), [["n1"]]);
  assert.deepEqual(document.layouts[0], only.layouts[0]);
});

test("what the editor doesn't show stays as it was, at its place", () => {
  const later = { id: "later", kind: "chart", anything: [1] };
  const text = { id: "text", kind: "text" as const, title: "", folded: false };
  const other = { id: "x", name: "Bug", when, tabs: [{ id: "t", name: "", main: [list("s", "kind")], side: [] }] };
  const header = { icon: "none" as const, cover: false, pinned: ["kind"] };
  const document = presentationDocumentSchema.parse({
    format: 1,
    layouts: [
      other,
      {
        id: "l",
        name: "All",
        header,
        tabs: [
          { id: "one", name: "One", main: [text, list("a", "gone", "kind"), later], side: [list("b", "steps")] },
          { id: "two", name: "Two", main: [list("c")], side: [] },
        ],
      },
    ],
    properties: { gone: when },
  });
  const kinds = (from: PresentationDocument) => from.layouts[1]!.tabs.map(({ main, side }) => [main.map(({ id }) => id), side.map(({ id }) => id)]);
  const moved = moveSection(document, "c", "a");
  assert.deepEqual(kinds(moved), [
    [["text", "c", "later"], ["a"]],
    [["b"], []],
  ]);
  assert.deepEqual(kinds(deleteSection(document, "a")), [
    [["text", "later"], ["b"]],
    [["c"], []],
  ]);
  assert.deepEqual(kinds(addSection(document, () => "d")), [
    [["text", "a", "later"], ["b"]],
    [["c", "d"], []],
  ]);
  const changed = moveProperty(limitProperty(moved, "budget", when), "kind", "b", "steps");
  assert.deepEqual([changed.layouts[0], changed.layouts[1]!.header, changed.properties.gone], [other, header, when]);
  // The place of a column that was deleted is kept too.
  assert.deepEqual(outline(changed), [["c"], ["a", "gone"], ["b", "kind", "steps"]]);
});

test("a condition can be set and removed, for a property and for a section", () => {
  const base = startDocument(properties, ids());
  const [{ id }] = arrangedSections(base) as [{ id: string }];
  const document = limitSection(limitProperty(base, "budget", when), id, when);
  assert.deepEqual([document.properties, arrangedSections(document)[0]!.when], [{ budget: when }, when]);
  assert.deepEqual(limitSection(limitProperty(document, "budget", null), id, null), base);
});

test("what controls something can't be limited, and what is limited controls nothing", () => {
  const base = startDocument(properties, ids());
  assert.equal(controlsSomething(base, "kind"), false);
  assert.deepEqual(
    controllingColumns(base, properties).map(({ id }) => id),
    ["kind"],
  );
  assert.deepEqual(controllingColumns(base, properties, "kind"), []);
  assert.equal(controlsSomething(limitProperty(base, "budget", when), "kind"), true);
  assert.equal(controlsSomething(limitSection(base, arrangedSections(base)[0]!.id, when), "kind"), true);
  assert.deepEqual(controllingColumns(limitProperty(base, "kind", { propertyId: "other", isAnyOf: ["x"] }), properties), []);
});

test("columns with a place of their own leave the sections and the conditions, and nothing else changes", () => {
  const document = {
    format: 1,
    layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [list("a", "kind", "steps"), list("b", "budget")], side: [] }] }],
    properties: { steps: when, budget: when },
  } as PresentationDocument;
  const left = withoutColumns(document, (id) => id === "steps");
  assert.deepEqual(outline(left), [
    ["a", "kind"],
    ["b", "budget"],
  ]);
  assert.deepEqual(left.properties, { budget: when });
  assert.equal(
    withoutColumns(document, (id) => id === "other"),
    document,
  );
});
