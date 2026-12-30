import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addLayout,
  addSection,
  addSingle,
  addTab,
  addView,
  arrangedHeader,
  arrangedSections,
  arrangedTabs,
  completeDocument,
  controllingColumns,
  controlsSomething,
  deleteLayout,
  deleteSection,
  deleteTab,
  foldSection,
  inLayout,
  layoutAlone,
  limitLayout,
  limitProperty,
  limitSection,
  listedAt,
  missingKinds,
  moveLayout,
  moveProperty,
  moveSection,
  moveTab,
  pinnedColumns,
  pinProperty,
  placedColumns,
  placeOf,
  placeSection,
  renameLayout,
  renameSection,
  renameTab,
  ruleCanHold,
  ruledLayouts,
  ruleIsTaken,
  sectionsIn,
  sectionsAt,
  setHeader,
  setWithin,
  showProperty,
  startDocument,
  stepPinned,
  stepInPlaces,
  stepLayout,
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
/** One of a newer version, which the editor doesn't show. */
const newer = { id: "newer", kind: "newer", title: "", folded: false };
type Sections = (ReturnType<typeof list> | ReturnType<typeof plain> | typeof newer)[];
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
  let document = tabbed(["one", [list("a"), plain("comments")], [plain("links")]], ["two", [newer, list("b"), plain("text")]]);
  const way = (id: string, by: -1 | 1, times: number) => Array.from({ length: times }, () => places((document = stepInPlaces(document, id, by))).join(" "));
  assert.deepEqual(way("comments", 1, 7), [
    "one: a|comments,links two: newer,b,text|",
    "one: a|links,comments two: newer,b,text|",
    "one: a|links two: newer,comments,b,text|",
    "one: a|links two: newer,b,comments,text|",
    "one: a|links two: newer,b,text,comments|",
    "one: a|links two: newer,b,text|comments",
    "one: a|links two: newer,b,text|comments",
  ]);
  assert.deepEqual(way("comments", -1, 7), [
    "one: a|links two: newer,b,text,comments|",
    "one: a|links two: newer,b,comments,text|",
    "one: a|links two: newer,comments,b,text|",
    "one: a|links,comments two: newer,b,text|",
    "one: a|comments,links two: newer,b,text|",
    "one: a,comments|links two: newer,b,text|",
    "one: comments,a|links two: newer,b,text|",
  ]);
  assert.equal(stepInPlaces(document, "comments", -1), document);
  // The text goes from main column to main column.
  assert.deepEqual(way("text", -1, 4), [
    "one: comments,a|links two: newer,text,b|",
    "one: comments,a,text|links two: newer,b|",
    "one: comments,text,a|links two: newer,b|",
    "one: text,comments,a|links two: newer,b|",
  ]);
  // Past one that the editor leaves out.
  assert.deepEqual(places(stepInPlaces(document, "text", 1, ({ id }) => id !== "comments")), ["one: comments,a,text|links", "two: newer,b|"]);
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
  assert.deepEqual(missingKinds(document), ["links", "files", "backlinks", "activity"]);
  // To the one before it; the first one's to the next.
  assert.deepEqual(places(deleteTab(document, "two")), ["one: a,text|comments", "three: |"]);
  assert.deepEqual(places(deleteTab(document, "one")), ["two: text,a|comments", "three: |"]);
});

test("the text can't be deleted, everything else can", () => {
  const document = tabbed(["one", [list("a"), plain("text"), plain("links"), plain("files"), newer]]);
  const left = ["a", "text", "links", "files", "newer"].reduce(deleteSection, document);
  assert.deepEqual(places(left), ["one: text,newer|"]);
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

const names = (document: PresentationDocument) => {
  presentationDocumentSchema.parse(document);
  return document.layouts.map(({ name, when }) => name || (when ? when.isAnyOf.join() : "rest"));
};

test("a new layout is a copy with ids of its own, asked before the one without a rule", () => {
  const newId = ids();
  const start = addSection(startDocument(properties, newId), newId, "Details");
  const from = start.layouts[0]!.id;
  const two = addLayout(start, from, when, "Bugs", newId);
  assert.deepEqual(names(two), ["Bugs", "rest"]);
  const [bugs, rest] = two.layouts;
  assert.deepEqual(rest, start.layouts[0]);
  const idsOf = (layout: typeof bugs) => [
    layout!.id,
    ...layout!.tabs.flatMap(({ id, main, side }) => [id, ...[...main, ...side].map((section) => section.id)]),
  ];
  assert.equal(new Set([...idsOf(bugs), ...idsOf(rest)]).size, idsOf(rest).length * 2);
  assert.deepEqual(
    bugs!.tabs.flatMap(({ main }) => main.map(({ kind, title }) => [kind, title])),
    rest!.tabs.flatMap(({ main }) => main.map(({ kind, title }) => [kind, title])),
  );
  // A copy of one with a rule stands after it.
  const three = addLayout(addLayout(two, from, { propertyId: "kind", isAnyOf: ["idea"] }, "Ideas", newId), bugs!.id, when, "More bugs", newId);
  assert.deepEqual(names(three), ["Bugs", "More bugs", "Ideas", "rest"]);
  assert.equal(addLayout(two, "gone", when, "", newId), two);
  let full = two;
  for (let count = 0; count < 30; count++) full = addLayout(full, from, when, "", newId);
  assert.equal(full.layouts.length, 20);
});

test("the steps change one layout, and leave the others and all rules as they are", () => {
  const newId = ids();
  const start = startDocument(properties, newId);
  const both = addLayout(start, start.layouts[0]!.id, when, "Bugs", newId);
  const [bugs, rest] = both.layouts;
  assert.equal(layoutAlone(both, bugs!.id).layouts[0]!.when, undefined);
  const next = inLayout(both, bugs!.id, (alone) => limitProperty(addTab(alone, newId, "Report"), "steps", when));
  assert.deepEqual(
    next.layouts[0]!.tabs.map(({ name }) => name),
    ["", "Report"],
  );
  assert.deepEqual(next.layouts[0]!.when, when);
  assert.deepEqual(next.layouts[1], rest);
  assert.deepEqual(next.properties, { steps: when });
  // The one without a rule, as before there were several.
  const other = addTab(next, newId, "Work");
  assert.deepEqual(other.layouts[0], next.layouts[0]);
  assert.equal(other.layouts[1]!.tabs.length, 2);
});

test("layouts with a rule are ordered, named, limited and deleted; the one without stays, and stays last", () => {
  const rest = { id: "rest", name: "", tabs: [{ id: "t", name: "", main: [], side: [] }] };
  const ruled = (value: string) => ({ ...rest, id: value, when: { propertyId: "kind", isAnyOf: [value] } });
  const document: PresentationDocument = { format: 1, layouts: [rest, ruled("a"), ruled("b"), ruled("c")], properties: {} };
  assert.deepEqual(names(moveLayout(document, "c", "a")), ["c", "a", "b", "rest"]);
  assert.deepEqual(names(moveLayout(document, "a", null)), ["b", "c", "a", "rest"]);
  assert.deepEqual(names(stepLayout(document, "b", -1)), ["b", "a", "c", "rest"]);
  assert.deepEqual(names(stepLayout(document, "b", 1)), ["a", "c", "b", "rest"]);
  assert.equal(stepLayout(document, "c", 1), document);
  assert.equal(moveLayout(document, "rest", "a"), document);
  assert.equal(stepLayout(document, "rest", -1), document);
  assert.deepEqual(names(renameLayout(document, "a", "Bugs")), ["rest", "Bugs", "b", "c"]);
  assert.deepEqual(names(limitLayout(document, "a", when)), ["rest", "bug", "b", "c"]);
  assert.deepEqual(limitLayout(document, "rest", when), document);
  assert.deepEqual(names(deleteLayout(document, "a")), ["rest", "b", "c"]);
  assert.deepEqual(deleteLayout(document, "rest"), document);
  assert.deepEqual(
    ruledLayouts(document).map(({ id }) => id),
    ["a", "b", "c"],
  );
});

test("a rule that can't hold is known, also one whose values are taken by the layouts above", () => {
  const columns = [
    { id: "kind", type: "select", config: { options: [{ id: "bug" }] } },
    { id: "done", type: "checkbox", config: {} },
    { id: "steps", type: "text", config: {} },
  ];
  const can = (propertyId: string, ...isAnyOf: string[]) => ruleCanHold({ propertyId, isAnyOf }, columns);
  assert.ok(can("kind", "gone", "bug") && can("kind") && can("done", "true"));
  assert.ok(!can("kind", "gone") && !can("gone", "bug") && !can("steps", "x"));
  const layout = (id: string, propertyId: string, ...isAnyOf: string[]) => ({ id, name: "", when: { propertyId, isAnyOf }, tabs: [] });
  const document = {
    format: 1,
    properties: {},
    layouts: [
      layout("a", "kind", "bug"),
      layout("b", "kind", "idea"),
      layout("c", "kind", "idea", "bug"),
      layout("d", "other", "bug"),
      layout("e", "kind", "bug", "x"),
    ],
  } as unknown as PresentationDocument;
  assert.deepEqual(
    document.layouts.filter(({ id }) => ruleIsTaken(document, id)).map(({ id }) => id),
    ["c"],
  );
});

test("views and what plugins show are placed, named, limited and taken off like other sections, and a copied layout shows the same view", () => {
  let count = 0;
  const newId = () => `id${count++}`;
  const start = startDocument([{ id: "budget", type: "number" }], newId);
  const place = { tab: arrangedTabs(start)[0]!.id, column: "main" as const };
  const plugin = { id: "calls", kind: "plugin" as const, title: "", folded: false, pluginId: "calls", name: "calls", fallback: "" };
  const layout = start.layouts[0]!;
  const withPlugin = { ...start, layouts: [{ ...layout, tabs: [{ ...layout.tabs[0]!, side: [plugin] }] }] };
  let next = addView(withPlugin, place, { id: "items", databaseId: "d", viewId: "v", within: "project" });
  const shown = (document: PresentationDocument) => listedAt(document, place).at(-1);
  assert.deepEqual(shown(next), { id: "items", kind: "view", title: "", folded: false, databaseId: "d", viewId: "v", within: "project" });
  // The iPad lists neither.
  assert.ok(sectionsAt(next, place).every(({ kind }) => kind !== "view"));
  const when = { propertyId: "kind", isAnyOf: ["bug"] };
  next = limitSection(renameSection(next, "items", "Work"), "items", when);
  assert.deepEqual(shown(setWithin(next, "items", null)), { id: "items", kind: "view", title: "Work", folded: false, databaseId: "d", viewId: "v", when });
  assert.deepEqual(setWithin(setWithin(next, "items", null), "items", "project"), next);
  const beside = stepInPlaces(next, "items", 1);
  assert.deepEqual(
    listedAt(beside, { ...place, column: "side" }).map(({ id }) => id),
    ["items", "calls"],
  );
  const twice = addLayout(next, layout.id, when, "", newId);
  const views = twice.layouts.flatMap(({ tabs }) => tabs.flatMap(({ main }) => main.filter(({ kind }) => kind === "view")));
  assert.equal(new Set(views.map(({ id }) => id)).size, 2);
  assert.deepEqual(views[0], { ...views[1], id: views[0]!.id });
  assert.deepEqual(deleteSection(next, "items"), withPlugin);
  assert.equal(listedAt(deleteSection(next, "calls"), { ...place, column: "side" }).length, 0);
  presentationDocumentSchema.parse(twice);
});
