import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addSection,
  addSingle,
  addTab,
  arrangedHeader,
  arrangedSections,
  arrangedTabs,
  completeDocument,
  controllingColumns,
  controlsSomething,
  deleteSection,
  deleteTab,
  foldSection,
  limitProperty,
  limitSection,
  missingKinds,
  moveProperty,
  moveSection,
  moveTab,
  pinnedColumns,
  pinProperty,
  placedColumns,
  placeOf,
  placeSection,
  renameSection,
  renameTab,
  sectionsIn,
  setHeader,
  showProperty,
  startDocument,
  stepPinned,
  stepInPlaces,
  stepProperty,
  stepSection,
  stepTab,
  unpinProperty,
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
  // Only the one that is moved changes its column or tab.
  assert.deepEqual(kinds(moved), [
    [["text", "c", "a", "later"], ["b"]],
    [[], []],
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

/** The ids in the main and the side column. */
const columnsOf = (document: PresentationDocument) => {
  presentationDocumentSchema.parse(document);
  return (["main", "side"] as const).map((column) => sectionsIn(document, column).map(({ id }) => id));
};
const beside = (main: string[], side: string[], more: object = {}) =>
  presentationDocumentSchema.parse({
    format: 1,
    layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: main.map((id) => list(id)), side: side.map((id) => list(id)) }], ...more }],
    properties: {},
  });

const plain = (kind: "text" | "links" | "comments" | "backlinks" | "files") => ({ id: kind, kind, title: "", folded: false });
type Sections = (ReturnType<typeof list> | ReturnType<typeof plain>)[];
/** Each tab as "main|side". */
const tabbed = (...tabs: [string, Sections, Sections?][]) =>
  presentationDocumentSchema.parse({
    format: 1,
    layouts: [{ id: "l", name: "", tabs: tabs.map(([id, main, side = []]) => ({ id, name: id, main, side })) }],
    properties: {},
  });
const places = (document: PresentationDocument) => {
  presentationDocumentSchema.parse(document);
  return arrangedTabs(document).map(({ id, main, side }) => `${id}: ${[main, side].map((sections) => sections.map((section) => section.id).join()).join("|")}`);
};

test("a section goes into another column or tab, whatever its kind, and the others stay in theirs", () => {
  const document = tabbed(["one", [list("a"), plain("text"), plain("links")]], ["two", [list("b")], [plain("comments")]]);
  const placed = (id: string, tab: string, column: "main" | "side", before: string | null = null) =>
    places(placeSection(document, id, { tab, column }, before));
  assert.deepEqual(placed("text", "two", "main"), ["one: a,links|", "two: b,text|comments"]);
  // A side column is too narrow for the text.
  assert.equal(placeSection(document, "text", { tab: "one", column: "side" }), document);
  assert.deepEqual(placed("a", "two", "side", "comments"), ["one: text,links|", "two: b|a,comments"]);
  assert.deepEqual(placed("links", "one", "main", "a"), ["one: links,a,text|", "two: b|comments"]);
  // What it shall stand before is elsewhere: then last.
  assert.deepEqual(placed("a", "two", "main", "links"), ["one: text,links|", "two: b,a|comments"]);
  for (const same of [placeSection(document, "a", { tab: "gone", column: "main" }), placeSection(document, "gone", { tab: "one", column: "main" })])
    assert.equal(same, document);
  assert.deepEqual(placeOf(document, "comments"), { tab: "two", column: "side" });
  assert.deepEqual(places(addSection(document, () => "n", "", { tab: "one", column: "side" })), ["one: a,text,links|n", "two: b|comments"]);
  assert.deepEqual(places(addSection(document, () => "n", "", { tab: "one", column: "main" })), ["one: a,n,text,links|", "two: b|comments"]);
  // A column takes no more than can be stored.
  const full = tabbed(["one", Array.from({ length: 50 }, (_, at) => list(`s${at}`))], ["two", [plain("text")]]);
  assert.equal(placeSection(full, "text", { tab: "one", column: "main" }), full);
  assert.equal(deleteTab(full, "two"), full);
});

test("step by step a section goes through all columns and tabs, past what the editor doesn't show", () => {
  let document = tabbed(["one", [list("a"), plain("comments")], [plain("links")]], ["two", [plain("files"), list("b"), plain("text")]]);
  const way = (id: string, by: -1 | 1, times: number) => Array.from({ length: times }, () => places((document = stepInPlaces(document, id, by))).join(" "));
  assert.deepEqual(way("comments", 1, 7), [
    "one: a|comments,links two: files,b,text|",
    "one: a|links,comments two: files,b,text|",
    "one: a|links two: files,comments,b,text|",
    "one: a|links two: files,b,comments,text|",
    "one: a|links two: files,b,text,comments|",
    "one: a|links two: files,b,text|comments",
    "one: a|links two: files,b,text|comments",
  ]);
  assert.deepEqual(way("comments", -1, 7), [
    "one: a|links two: files,b,text,comments|",
    "one: a|links two: files,b,comments,text|",
    "one: a|links two: files,comments,b,text|",
    "one: a|links,comments two: files,b,text|",
    "one: a|comments,links two: files,b,text|",
    "one: a,comments|links two: files,b,text|",
    "one: comments,a|links two: files,b,text|",
  ]);
  assert.equal(stepInPlaces(document, "comments", -1), document);
  // The text goes from main column to main column.
  assert.deepEqual(way("text", -1, 4), [
    "one: comments,a|links two: files,text,b|",
    "one: comments,a,text|links two: files,b|",
    "one: comments,text,a|links two: files,b|",
    "one: text,comments,a|links two: files,b|",
  ]);
  // Past one that the editor leaves out.
  assert.deepEqual(places(stepInPlaces(document, "text", 1, ({ id }) => id !== "comments")), ["one: comments,a,text|links", "two: files,b|"]);
});

test("tabs are added, named, ordered and deleted, and nothing leaves the page with one", () => {
  let document = tabbed(["one", [list("a"), plain("text")]]);
  assert.equal(deleteTab(document, "one"), document);
  document = renameTab(
    addTab(
      addTab(document, () => "two"),
      () => "three",
    ),
    "two",
    "Work",
  );
  assert.deepEqual(
    arrangedTabs(document).map(({ id, name }) => [id, name]),
    [
      ["one", "one"],
      ["two", "Work"],
      ["three", ""],
    ],
  );
  const order = (from: PresentationDocument) => arrangedTabs(from).map(({ id }) => id);
  assert.deepEqual(order(moveTab(document, "three", "one")), ["three", "one", "two"]);
  assert.deepEqual(order(moveTab(document, "one", null)), ["two", "three", "one"]);
  assert.deepEqual(order(stepTab(document, "one", 1)), ["two", "one", "three"]);
  assert.deepEqual(order(stepTab(document, "three", -1)), ["one", "three", "two"]);
  assert.equal(stepTab(document, "one", -1), document);
  document = placeSection(document, "text", { tab: "two", column: "main" });
  document = addSingle(document, () => "comments", "comments", { tab: "two", column: "side" });
  assert.equal(
    addSingle(document, () => "x", "text", { tab: "one", column: "main" }),
    document,
  );
  assert.deepEqual(missingKinds(document), ["links", "backlinks", "activity"]);
  // To the one before it; the first one's to the next.
  assert.deepEqual(places(deleteTab(document, "two")), ["one: a,text|comments", "three: |"]);
  assert.deepEqual(places(deleteTab(document, "one")), ["two: text,a|comments", "three: |"]);
});

test("the text can't be deleted, everything else can", () => {
  const document = tabbed(["one", [list("a"), plain("text"), plain("links"), plain("files")]]);
  const left = ["a", "text", "links", "files"].reduce(deleteSection, document);
  assert.deepEqual(places(left), ["one: text,files|"]);
});

test("the editor of the whole page starts with every section of it", () => {
  // The standard page, and one that was arranged before the other sections had a place.
  const kinds = (document: PresentationDocument) =>
    completeDocument(document, ids()).layouts.map(({ tabs }) =>
      tabs.map(({ main, side }) => [main, side].map((sections) => sections.map(({ kind }) => kind).join())),
    );
  const standard = [[["properties,links,text,backlinks,activity", ""]]];
  assert.deepEqual(kinds(startDocument(properties, ids())), standard);
  assert.deepEqual(kinds({ format: 1, layouts: [], properties: {} }), standard);
  assert.deepEqual(kinds(beside(["a"], ["b"])), [[["properties,links,text,backlinks,activity", "properties"]]]);
  // One that names the text is as somebody wanted it.
  const own = tabbed(["one", [plain("text")]], ["two", [list("a")]]);
  assert.deepEqual(completeDocument(own, ids()), own);
});

test("an editor that shows one list moves only what it moves: the rest stays in its column", () => {
  // As the iPad's, which names no column.
  const document = beside(["a", "b"], ["c", "d"], { header: { icon: "beside", cover: false, pinned: ["kind"] } });
  const moved = (id: string, before: string | null) => {
    const next = moveSection(document, id, before);
    assert.deepEqual(next.layouts[0]!.header, document.layouts[0]!.header);
    return columnsOf(next);
  };
  assert.deepEqual(moved("a", "c"), [
    ["b", "a"],
    ["c", "d"],
  ]);
  assert.deepEqual(moved("a", "d"), [["b"], ["c", "a", "d"]]);
  assert.deepEqual(moved("a", null), [["b"], ["c", "d", "a"]]);
  assert.deepEqual(moved("d", "c"), [
    ["a", "b"],
    ["d", "c"],
  ]);
  assert.deepEqual(moved("d", "b"), [["a", "d", "b"], ["c"]]);
  assert.deepEqual(moved("d", "a"), [["d", "a", "b"], ["c"]]);
  assert.deepEqual(columnsOf(stepSection(document, "c", -1)), [["a", "c", "b"], ["d"]]);
  assert.deepEqual(columnsOf(addSection(document, () => "n")), [
    ["a", "b"],
    ["c", "d", "n"],
  ]);
  assert.deepEqual(columnsOf(deleteSection(document, "c")), [["a", "b"], ["d"]]);
});

test("the header is stored once it differs from the standard one", () => {
  const start = startDocument(properties, ids());
  assert.deepEqual(arrangedHeader(start), { icon: "above", cover: true, pinned: [] });
  let document = setHeader(start, { icon: "beside" }, ids());
  document = setHeader(document, { cover: false }, ids());
  assert.deepEqual(document.layouts[0]!.header, { icon: "beside", cover: false, pinned: [] });
  assert.deepEqual(setHeader(document, { icon: "above", cover: true }, ids()), start);
  // Also where no layout for all rows is there yet.
  const alone = setHeader({ format: 1, layouts: [], properties: {} }, { icon: "none" }, ids());
  presentationDocumentSchema.parse(alone);
  assert.deepEqual(arrangePage({ document: alone, properties, values: {} }).sections[0]!.propertyIds, ["kind", "steps", "budget"]);
});

test("properties are pinned in an order, up to a number of them, and stay in their section", () => {
  const start = startDocument(properties, ids());
  const how = { max: 2, newId: ids() };
  let document = pinProperty(start, properties, "steps", null, how);
  document = pinProperty(document, properties, "kind", "steps", how);
  assert.deepEqual(pinnedColumns(document, properties), ["kind", "steps"]);
  assert.equal(pinProperty(document, properties, "budget", null, how), document);
  assert.deepEqual(outline(document), outline(start));
  assert.deepEqual(pinnedColumns(stepPinned(document, properties, "kind", 1), properties), ["steps", "kind"]);
  assert.equal(stepPinned(document, properties, "kind", -1), document);
  assert.deepEqual(pinnedColumns(pinProperty(document, properties, "kind", null, how), properties), ["steps", "kind"]);
  // One deleted since takes no place from the others, and doesn't count.
  const later = properties.filter(({ id }) => id !== "kind");
  assert.deepEqual(pinnedColumns(document, later), ["steps"]);
  document = pinProperty(document, later, "budget", null, how);
  assert.deepEqual(arrangedHeader(document).pinned, ["steps", "budget"]);
  assert.deepEqual(new Set(placedColumns(document)), new Set(["kind", "steps", "budget"]));
  document = unpinProperty(unpinProperty(document, later, "budget"), later, "steps");
  assert.deepEqual(document, start);
  // A column that gets its own place, as links have, leaves the header too.
  const pinned = pinProperty(start, properties, "steps", null, how);
  assert.deepEqual(arrangedHeader(withoutColumns(pinned, (id) => id === "steps")), arrangedHeader(start));
});
