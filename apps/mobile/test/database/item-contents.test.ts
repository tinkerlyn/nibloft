import { describe, expect, it } from "vitest";
import { itemContents, itemLayout, openTab, sameTab, STANDARD_LAYOUT, tabNumber, tabParts, type DrawnKind, type ItemPart } from "../../src/database/page/contents";
import { rowSections } from "../../src/database/rowSections";
import { isPropertiesSection, layoutSections, presentationDocumentSchema, resolveLayout, sectionApplies, type PresentationLayout } from "../../src/reuse/presentation";
import { property } from "./fixture";

const plain = (kind: string, extra: object = {}) => ({ id: kind, kind, title: "", folded: false, ...extra });
const fields = (id: string, ids: string[], extra: object = {}) => ({
  ...plain("properties", { id, title: id }),
  items: ids.map((propertyId) => ({ propertyId, show: "always" })),
  ...extra,
});
const tab = (id: string, main: object[], side: object[] = []) => ({ id, name: id.toUpperCase(), main, side });
const options = ["bug", "idea"].map((id) => ({ id, name: id, color: "gray" as const }));
const columns = [property("kind", "select", "kind", { options }), ...["budget", "steps", "who"].map((id) => property(id, "text"))];

type Options = { values?: Record<string, string>; view?: "all" | "filled" | "hidden"; links?: boolean; draws?: DrawnKind[]; folds?: Record<string, boolean>; kept?: string; edited?: string };
/** The page of a row under these tabs (null: its database has no arrangement), as `DatabaseRowPage` puts it together. */
function page(tabs: object[] | null, { values = {}, view = "all", links = true, draws = ["text", "comments", "backlinks", "files"], folds = {}, kept, edited }: Options = {}) {
  const document = tabs && presentationDocumentSchema.parse({ format: 1, layouts: [{ id: "l", name: "", tabs }], properties: {} });
  const stored = document && resolveLayout(document, columns, values);
  const absent = stored ? layoutSections(stored).filter((section) => !isPropertiesSection(section) && !sectionApplies(section, columns, values)) : [];
  const layout = itemLayout(stored, absent.map(({ id }) => id));
  const { sections, hidden } = rowSections({ document, layout: stored, folds, properties: columns, values, view });
  return { layout, contents: itemContents({ layout, sections, hidden: hidden.length, links, draws: (kind, section) => draws.includes(kind) && section.title !== "not here", folds, kept, edited }) };
}
/** What a part is, in a word or two. */
const names = (parts: ItemPart[]) =>
  parts.flatMap((part) =>
    part.kind === "properties"
      ? [...part.sections.map(({ key, folded, properties }) => (folded ? `${key} (folded)` : `${key}: ${properties.map(({ id }) => id).join(" ")}`)), ...(part.rest ? ["hidden"] : [])]
      : [part.kind + ("folded" in part && part.folded ? " (folded)" : "")],
  );
const drawn = ({ layout, contents }: ReturnType<typeof page>, id: string, room = { fills: true, wide: true }) => {
  const at = layout.tabs.find((tab) => tab.id === id)!;
  const { above, below, side } = tabParts(at, openTab({ layout, contents, writing: true }).home.id === id, contents, room);
  return [names(above), names(below), names(side)];
};
const offered = ({ layout, contents }: ReturnType<typeof page>) => openTab({ layout, contents, writing: false }).tabs.map(({ id }) => id);

describe("the tabs of an item's page", () => {
  it("are all those that have something this app shows, in their order", () => {
    const tabs = [
      tab("a", [fields("Plan", ["kind", "budget", "steps", "who"]), plain("text")]),
      tab("new", [plain("something-new")]),
      tab("files", [plain("files"), plain("something-else")]),
      tab("talk", [plain("comments"), plain("activity")]),
      tab("links", [plain("links")]),
    ];
    expect(offered(page(tabs))).toEqual(["a", "files", "talk", "links"]);
    expect(offered(page(tabs, { links: false }))).toEqual(["a", "files", "talk"]);
    // A server without comments, or without lists of files for devices, has none to show.
    expect(offered(page(tabs, { draws: ["text"], links: false }))).toEqual(["a"]);
  });

  it("skip a section of a kind this app can't draw without a trace", () => {
    const f = page([tab("a", [plain("something-new"), fields("Plan", ["kind", "budget", "steps", "who"]), plain("text"), plain("view", { databaseId: "x", viewId: "y" }), plain("comments")], [plain("activity")])]);
    expect(drawn(f, "a", { fills: false, wide: true })).toEqual([["Plan: kind budget steps who", "hidden"], ["comments"], []]);
  });

  it("have one for a section of a feature or a plugin alone, where somebody draws it or says who does", () => {
    const section = { pluginId: "product_management", name: "progress", fallback: "" };
    const tabs = (title: string) => [tab("a", [plain("text")]), tab("b", [plain("plugin", { ...section, title, folded: true })])];
    const f = page(tabs(""), { draws: ["text", "plugin"] });
    expect(offered(f)).toEqual(["a", "b"]);
    expect(f.contents.parts(f.layout.tabs[1]!.main)).toEqual([{ kind: "plugin", key: "plugin", section: expect.objectContaining(section), folded: true }]);
    expect(offered(page(tabs("not here"), { draws: ["text", "plugin"] }))).toEqual(["a"]);
  });

  it("don't have one for the hidden properties alone, which stand on another then", () => {
    const only = { propertyId: "kind", isAnyOf: ["bug"] };
    const tabs = [tab("a", [fields("Plan", ["kind", "budget", "steps"]), plain("text")]), tab("b", [fields("People", ["who"], { when: only })])];
    const f = page(tabs);
    // "who" stands in a section that isn't there for this row, and nothing else is on that tab.
    expect(offered(f)).toEqual(["a"]);
    expect(names(f.contents.parts(f.layout.tabs[0]!.main))).toEqual(["Plan: kind budget steps", "hidden"]);
  });

  it("have the one with the text also in a layout that never named it", () => {
    const f = page([tab("a", [fields("Plan", ["kind", "budget", "steps", "who"])]), tab("b", [plain("comments")])]);
    const { home } = openTab({ layout: f.layout, contents: f.contents, writing: true });
    expect(layoutSections(f.layout).filter(({ kind }) => kind === "text")).toHaveLength(1);
    expect(offered(f)).toContain(home.id);
  });
});

describe("the open tab", () => {
  const f = page([tab("a", [plain("text"), fields("Plan", ["kind", "budget", "steps", "who"])]), tab("b", [plain("comments")]), tab("c", [plain("something-new")])]);
  const at = (more: Partial<Parameters<typeof openTab>[0]>) => openTab({ ...f, writing: false, ...more });

  it("is the first, or the one last chosen in the database if it is offered here", () => {
    expect(at({}).tab.id).toBe("a");
    expect(at({ lastTab: { id: "b", name: "B" } }).tab.id).toBe("b");
    // From another layout: the tab of that name.
    expect(at({ lastTab: { id: "other", name: "B" } }).tab.id).toBe("b");
    expect(at({ lastTab: { id: "c", name: "C" } }).tab.id).toBe("a");
    expect(at({ lastTab: { id: "gone", name: "" } }).tab.id).toBe("a");
  });

  it("stays, though it has nothing left to show, and is the text's while somebody writes", () => {
    const chosen = { id: "c", name: "C" };
    expect(at({ chosen })).toMatchObject({ tab: { id: "c" }, tabs: [{ id: "a" }, { id: "b" }, { id: "c" }] });
    expect(at({ chosen, writing: true }).tab.id).toBe("a");
    expect(at({ chosen: { id: "gone", name: "Gone" } }).tab.id).toBe("a");
  });

  it("is the one of its name in another layout if that has something to show, else the one with the text", () => {
    expect(at({ chosen: { id: "other", name: "B" } }).tab.id).toBe("b");
    expect(at({ chosen: { id: "other", name: "C" } })).toMatchObject({ tab: { id: "a" }, tabs: [{ id: "a" }, { id: "b" }] });
  });

  it("is named by its place where it has no name", () => {
    expect(tabNumber(f.layout, { id: "b", name: "" })).toBe(2);
    expect(sameTab(f.layout.tabs, { id: "gone", name: "" })).toBeUndefined();
  });
});

describe("where the parts of a tab stand", () => {
  const tabs = [
    tab(
      "a",
      [fields("Plan", ["kind"]), plain("text"), fields("Below", ["budget"]), plain("comments")],
      [fields("Beside", ["steps", "who"]), plain("backlinks")],
    ),
  ];
  const all = { kind: "a", budget: "b", steps: "c", who: "d" };

  it("is their place in the layout where the text is as long as it is", () => {
    const f = page(tabs, { values: all });
    const [above, below, side] = drawn(f, "a", { fills: false, wide: true });
    expect(above).toEqual(["Plan: kind"]);
    expect(below).toEqual(["Below: budget", "comments"]);
    expect(side).toEqual(["Beside: steps who", "hidden", "backlinks"]);
    // Without room beside the main column the side one follows it.
    expect(drawn(f, "a", { fills: false, wide: false })).toEqual([above, [...below!, ...side!], []]);
  });

  it("is above the text that scrolls by itself, and what comes after it starts folded", () => {
    const f = page(tabs, { values: all });
    expect(drawn(f, "a")).toEqual([
      ["Plan: kind", "Below (folded)", "comments (folded)"],
      [],
      ["Beside: steps who", "hidden", "backlinks"],
    ]);
    expect(drawn(f, "a", { fills: true, wide: false })).toEqual([
      ["Plan: kind", "Below (folded)", "comments (folded)", "Beside (folded)", "hidden", "backlinks (folded)"],
      [],
      [],
    ]);
  });

  it("follows what somebody folded or unfolded, and folds nothing over the property they are at", () => {
    const below = (options: Options) => drawn(page(tabs, { values: all, ...options }), "a")[0]!.slice(0, 3);
    expect(below({ folds: { Below: false, comments: false, Plan: true } })).toEqual(["Plan (folded)", "Below: budget", "comments"]);
    expect(below({ edited: "budget" })).toEqual(["Plan: kind", "Below: budget", "comments (folded)"]);
  });

  it("keeps the hidden ones where they were while somebody edits", () => {
    const f = page(tabs, { values: all, kept: "Plan" });
    expect(f.contents.rest).toBe("Plan");
    expect(drawn(f, "a")[0]!.slice(0, 2)).toEqual(["Plan: kind", "hidden"]);
    expect(page(tabs, { values: all, kept: "gone" }).contents.rest).toBe("Beside");
  });
});

it("shows a page without an arrangement as before: the properties, the links, then the text, on one tab", () => {
  const f = page(null);
  expect(f.layout).toBe(STANDARD_LAYOUT);
  expect(offered(f)).toEqual(["standard"]);
  const [above, below, side] = drawn(f, "standard", { fills: false, wide: true });
  expect(above![0]).toContain("kind budget steps who");
  expect([...above!, ...below!]).toEqual(expect.arrayContaining(["links", "backlinks"]));
  expect(side).toEqual([]);
});

it("leaves the stored layout alone", () => {
  const stored = presentationDocumentSchema.parse({ format: 1, layouts: [{ id: "l", name: "", tabs: [tab("a", [plain("comments")])] }], properties: {} }).layouts[0] as PresentationLayout;
  const before = structuredClone(stored);
  itemLayout(stored, ["comments"]);
  expect(stored).toEqual(before);
});
