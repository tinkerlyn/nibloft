import assert from "node:assert/strict";
import { test } from "node:test";
import { PROPERTY_TYPES, type PropertyType } from "../src/databases.js";
import { arrangePage, completeLayout, headerOf, resolveLayout, sectionApplies, shownTabs, textTab, type ArrangeInput } from "../src/page-arrangement.js";
import { presentationDocumentSchema, type PresentationDocument, type PresentationSection, type PropertyShow, type ShowWhen } from "../src/presentation.js";
import golden from "./fixtures/page-arrangement.json" with { type: "json" };

/** What the web's row page and the iPad's are tested with too, so that the same document and row give the same page on both. */
const properties = golden.columns as { id: string; type: PropertyType }[];
const column = (id: string, type: PropertyType = "text") => ({ id, type });
const on = (propertyId: string, ...isAnyOf: string[]): ShowWhen => ({ propertyId, isAnyOf });
const section = (id: string, items: (string | [string, PropertyShow])[], extra: object = {}) => ({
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

test("the pages that the web and the iPad are tested with", () => {
  for (const { name, document, values, shows, hidden } of golden.pages) {
    const page = arrangePage({ document: document as PresentationDocument | null, properties, values });
    const lines = page.sections.flatMap(({ id, title, headed, folded, propertyIds }) => [
      ...(headed ? [`# ${title || (id === null ? "More" : "Properties")}`] : []),
      ...(folded ? [] : propertyIds),
    ]);
    assert.deepEqual([lines, page.hidden.map(({ propertyId }) => propertyId)], [shows, hidden], name);
  }
});

test("without a document every column but the title shows, in one list without a heading", () => {
  for (const document of [null, undefined, doc([])])
    assert.deepEqual(arrangePage({ document, properties, values: {} }), {
      sections: [{ id: null, title: "", folded: false, headed: false, propertyIds: ["kind", "steps", "budget", "done"] }],
      pinned: [],
      hidden: [],
    });
  assert.deepEqual(arrangePage({ document: null, properties: [column("name", "title")], values: {} }), { sections: [], pinned: [], hidden: [] });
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
  for (const { type, id, met, others } of golden.controlling) {
    const input = { document: doc([], { steps: on("by", id) }), properties: [column("by", type as PropertyType), column("steps")] };
    assert.deepEqual(shown({ ...input, values: met }), { sections: [[null, "by", "steps"]], hidden: {} }, `${type} ${id}`);
    for (const value of others)
      assert.deepEqual(shown({ ...input, values: value }), { sections: [[null, "by"]], hidden: { steps: "condition" } }, `${type} ${JSON.stringify(value)}`);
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
  // Of two whose conditions both hold, the first.
  const both = [layout("one", [section("1", ["steps"])], on("kind", "bug")), layout("two", [section("2", ["steps"])], on("kind", "idea", "bug"))];
  assert.equal(used({ kind: "bug" }, doc(both)), "1");
  assert.equal(used({ kind: "bug" }, doc(both.toReversed())), "2");
});

test("a layout whose column is gone, or can't control anything, is used for no row", () => {
  const rules = [on("gone", "bug"), on("steps", "bug"), on("kind", "deleted")];
  const document = doc([...rules.map((when, at) => layout(`l${at}`, [section(`s${at}`, ["steps"])], when)), layout("rest", [section("r", ["steps"])])]);
  for (const gone of [true, false]) assert.equal(arrangePage({ document, properties, values: { kind: "bug", steps: "bug" }, gone }).sections[0]!.id, "r");
});

test("'when filled' knows every type of column", () => {
  const filled: Record<string, unknown> = golden.filled;
  const empty: Record<string, unknown[]> = golden.empty;
  assert.deepEqual(
    Object.keys(filled),
    PROPERTY_TYPES.filter((type) => type !== "title"),
  );
  for (const type of PROPERTY_TYPES) {
    if (type === "title") continue;
    const input = { document: doc([layout("l", [section("s", [["it", "filled"]])])]), properties: [column("it", type)] };
    assert.deepEqual(shown({ ...input, values: { it: filled[type] } }), { sections: [["s", "it"]], hidden: {} }, type);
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
  assert.deepEqual(shown({ document, properties, elsewhere, values: { kind: "bug" } }), {
    sections: [
      ["s", "steps"],
      [null, "done"],
    ],
    hidden: {},
  });
  assert.deepEqual(shown({ document, properties, elsewhere, values: {} }), { sections: [["s", "steps"]], hidden: { done: "condition" } });
});

const pinning = (from: ReturnType<typeof layout>, ...pinned: string[]) => ({ ...from, header: { icon: "beside" as const, cover: false, pinned } });

test("pinned columns show in their order, and in their section too, but not among those without one", () => {
  const document = doc([pinning(layout("l", [section("s", ["steps", "kind"])], undefined, [section("side", ["done"])]), "done", "budget", "kind")]);
  const page = arrangePage({ document, properties, values: {} });
  assert.deepEqual(page.pinned, ["done", "budget", "kind"]);
  assert.deepEqual(
    page.sections.map(({ propertyIds }) => propertyIds),
    [["steps", "kind"], ["done"]],
  );
  // What hides one is still counted.
  const limited = arrangePage({ document: { ...document, properties: { budget: on("kind", "bug") } }, properties, values: {} });
  assert.deepEqual([limited.pinned, limited.hidden.map(({ propertyId }) => propertyId)], [["done", "kind"], ["budget"]]);
  // Gone, the title, or with a place of its own.
  const odd = doc([pinning(layout("l", []), "gone", "name", "kind", "steps")]);
  assert.deepEqual(arrangePage({ document: odd, properties, elsewhere: (id) => id === "kind", values: {} }).pinned, ["steps"]);
});

test("what hides a column hides it under the title as well, and it is counted once", () => {
  const items: Parameters<typeof section>[1] = [["steps", "filled"], ["budget", "never"], "kind"];
  const document = doc([pinning(layout("l", [section("s", items), section("bug", ["done"], { when: on("kind", "bug") })]), "steps", "budget", "done", "kind")]);
  const page = (values: object, keep?: string) => arrangePage({ document, properties, values: { ...values }, keep });
  assert.deepEqual([page({}).pinned, page({}).hidden.map(({ propertyId }) => propertyId)], [["kind"], ["steps", "budget", "done"]]);
  assert.deepEqual(page({ kind: "bug", steps: "x" }).pinned, ["steps", "done", "kind"]);
  // One being emptied stays until that is done.
  assert.deepEqual(page({}, "steps").pinned, ["steps", "kind"]);
  const limited = doc([pinning(layout("l", []), "steps")], { steps: on("kind", "bug") });
  assert.deepEqual(
    ["bug", "idea"].map((kind) => arrangePage({ document: limited, properties, values: { kind } }).pinned),
    [["steps"], []],
  );
});

test("each layout has its own header, and a page can keep the layout it has", () => {
  const document = doc([pinning(layout("bug", [section("b", ["steps"])], on("kind", "bug")), "steps"), layout("rest", [section("r", ["steps"])])]);
  const bug = resolveLayout(document, properties, { kind: "bug" });
  assert.deepEqual([bug?.id, headerOf(bug).icon], ["bug", "beside"]);
  const rest = resolveLayout(document, properties, { kind: "idea" });
  assert.deepEqual([rest?.id, headerOf(rest)], ["rest", { icon: "above", cover: true, pinned: [] }]);
  assert.equal(resolveLayout(null, properties, {}), null);
  const kept = arrangePage({ document, layout: bug, properties, values: { kind: "idea" } });
  assert.deepEqual([kept.pinned, kept.sections[0]!.id], [["steps"], "b"]);
  assert.equal(arrangePage({ document, layout: null, properties, values: { kind: "bug" } }).sections[0]!.id, null);
});

test("a layout made for the properties alone has the other sections at their usual place", () => {
  const plain = (kind: "text" | "links" | "comments" | "backlinks", id: string = kind) => ({ id, kind, title: "", folded: false });
  const kinds = (from: PresentationDocument["layouts"][number]) => {
    const complete = completeLayout(from);
    // It could be stored as it is, and nothing is added a second time.
    doc([complete]);
    assert.equal(completeLayout(complete), complete);
    return complete.tabs.map(({ main, side }) =>
      [main, side].map((sections) => sections.map(({ kind, id }) => (kind === "properties" ? id : `(${kind})`)).join()),
    );
  };
  const first = [section("a", ["kind"]), section("b", [])];
  assert.deepEqual(kinds(layout("l", first)), [["a,b,(links),(text),(backlinks),(activity)", ""]]);
  assert.deepEqual(kinds(layout("l", first, undefined, [plain("links")])), [["a,b,(text),(backlinks),(activity)", "(links)"]]);
  assert.deepEqual(kinds(layout("l", [])), [["properties,(links),(text),(backlinks),(activity)", ""]]);
  // An id that is taken gives way.
  assert.deepEqual(kinds(layout("l", [section("text", [])])), [["text,(links),(text),(backlinks),(activity)", ""]]);
  // One that names the text says what is on the page. Only what no section lists still needs a place: with the text.
  assert.deepEqual(kinds(layout("l", [section("a", []), plain("text")])), [["a,(text)", ""]]);
  const tabs = [
    { id: "one", name: "", main: [plain("comments")], side: [] },
    { id: "two", name: "", main: [plain("links"), plain("text")], side: [] },
  ];
  assert.deepEqual(kinds({ id: "l", name: "", tabs }), [
    ["(comments)", ""],
    ["properties,(links),(text)", ""],
  ]);
  assert.equal(textTab(completeLayout({ id: "l", name: "", tabs })).id, "two");
});

test("tabs with nothing to show for a row are not offered, but for the open one and that with the text", () => {
  const tab = (id: string, ...main: PresentationSection[]) => ({ id, name: id, main, side: [] });
  const web = section("web", ["steps"], { when: on("kind", "web") });
  const text = { id: "text", kind: "text" as const, title: "", folded: false };
  const own = { id: "l", name: "", tabs: [tab("a", web), tab("b", text), tab("c")] };
  const ids = (values: Record<string, unknown>, keep?: string) =>
    shownTabs(own, (each) => each.kind !== "text" && sectionApplies(each, properties, values), keep).map(({ id }) => id);
  assert.deepEqual(ids({ kind: "web" }), ["a", "b"]);
  assert.deepEqual(ids({ kind: "app" }), ["b"]);
  assert.deepEqual(ids({}, "a"), ["a", "b"]);
  // The condition's column is gone, or somebody gave the text one.
  assert.equal(sectionApplies(web, [], {}), true);
  assert.equal(sectionApplies({ ...text, when: on("kind", "web") } as PresentationSection, properties, {}), true);
});
