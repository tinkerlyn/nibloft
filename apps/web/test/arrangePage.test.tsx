import type { DatabaseData, DatabaseProperty } from "@nibloft/shared";
import { arrangedSections } from "@nibloft/shared/arrange-page";
import { presentationDocumentSchema, type PresentationDocument, type PresentationState } from "@nibloft/shared/presentation";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { ArrangePage } from "../src/database/ArrangePage";
import { ApiError } from "../src/lib/api";
import { draw, forget, having } from "./hookedTree";
import { button, find, findAll, hasButton, must, text, type Item } from "./machineKeysTree";

const server = vi.hoisted(() => ({
  state: null as unknown,
  data: null as unknown,
  items: null as unknown,
  shown: null as unknown,
  databases: [] as unknown[],
  saved: [] as unknown[],
  save: (() => {}) as (body: any) => unknown,
  preview: (() => undefined) as (changed: any) => unknown,
}));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("../src/components/ui", () => ({
  Modal: ({ children, locked, closeRef, onClose }: { children: ReactNode; locked: boolean; closeRef: { current: () => void }; onClose: () => void }) => {
    closeRef.current = () => !locked && onClose();
    return <main data-locked={locked}>{children}</main>;
  },
  Button: "button",
  Select: "select",
  ErrorText: ({ error }: { error: unknown }) => (error ? <p>{(error as Error).message}</p> : null),
}));
vi.mock("../src/lib/api", () => ({
  ApiError: class extends Error {
    constructor(
      public status: number,
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
  api: async (path: string, { method, body }: { method: string; body: unknown }) => (server.saved.push([method, path, body]), server.save(body)),
}));
vi.mock("../src/lib/queries", () => ({ useUserDirectory: () => ({ data: [{ id: "ann", name: "Ann" }] }) }));
vi.mock("../src/database/Filters", () => ({
  rowName: (id: string, data: DatabaseData) => data.related[id]?.title ?? "An item you can’t see",
}));
vi.mock("../src/database/Cell", () => ({
  ReadOnlyCell: ({ prop, row }: { prop: { id: string }; row: { values: Record<string, unknown> } }) => String(row.values[prop.id] ?? ""),
}));
vi.mock("../src/database/icons", () => ({ PropertyIcon: () => null }));
vi.mock("../src/database/hooks", () => ({
  dbKey: (id: string) => ["database", id],
  useDatabase: (id: string, at?: { section?: string }) => ({
    data: at?.section ? server.shown : id === "db" ? server.data : id === "items" ? server.items : undefined,
  }),
  useDatabaseList: () => ({ data: server.databases }),
}));
vi.mock("../src/database/ViewBar", () => ({ viewTypeLabel: (type: string) => type }));
vi.mock("../src/database/presentation", () => ({
  presentationKey: (id: string) => ["presentation", id],
  wholePresentation: () => ({ queryKey: ["presentation"] }),
  keepPresentation: (_qc: unknown, _id: string, state: unknown) => void (server.state = state),
}));
vi.mock("../src/database/PropertySections", () => ({ sectionName: ({ title }: { title: string }) => title || "Properties" }));
vi.mock("../src/database/ReadState", () => ({ ReadState: () => null }));
vi.mock("../src/database/RowFilter", () => ({
  RowsPicker: ({ filter, fixed, onChange }: { filter: { rowIds: string[] }; fixed: (id: string) => boolean; onChange: (filter: object) => void }) => (
    <menu
      data-rows={filter.rowIds.join()}
      data-fixed={filter.rowIds.filter(fixed).join()}
      onClick={(add: any) => onChange({ rowIds: [...filter.rowIds, add] })}
    />
  ),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey, enabled }: { queryKey: [string, string, unknown]; enabled?: boolean }) => ({
    data: queryKey[0] !== "arrange-preview" ? server.state : enabled ? server.preview(queryKey[2]) : undefined,
  }),
  useQueryClient: () => ({ getQueryData: () => server.data, invalidateQueries: () => {}, refetchQueries: async () => {} }),
}));

const options = ["Bug", "Task"].map((name) => ({ id: name.toLowerCase(), name, color: "gray" }));
const properties = [
  { id: "title", name: "Name", type: "title", config: {} },
  { id: "project", name: "Project", type: "relation", config: { databaseId: "projects" } },
  { id: "type", name: "Type", type: "select", config: { options } },
  { id: "browser", name: "Browser", type: "text", config: {} },
  { id: "done", name: "Done", type: "checkbox", config: {} },
  { id: "who", name: "Who", type: "person", config: {} },
] as unknown as DatabaseProperty[];
const kept = (state: Partial<PresentationState>) => (server.state = { version: 0, document: null, ...state });
const closed = vi.fn();
let items: Item[];
let from: string | undefined;
const redraw = () => (items = draw(<ArrangePage databaseId="db" rowId={from} onClose={closed} />));
const act = async (el: { props: Record<string, any> }, handler: string, event: unknown = {}) => {
  await el.props[handler](event);
  await new Promise((resolve) => setTimeout(resolve));
  redraw();
};
const focused = (name: string) => must(items, having("data-focus", name), name);
const press = (name: string, key: "ArrowUp" | "ArrowDown") => act(focused(`grip-${name}`), "onKeyDown", { key, preventDefault() {} });
const choose = (el: { props: Record<string, any> }, value: string) => act(el, "onChange", { target: { value } });
const click = (label: string) =>
  act(
    must(items, (el) => el === button(items, label), label),
    "onClick",
  );
const openLine = (id: string) =>
  act(
    must(items, (el) => el.tag === "button" && el.props["aria-controls"] === `details-${id}`, id),
    "onClick",
  );
/** Sections with their columns, as the dialog lists them. */
const outline = () =>
  findAll(items, having("data-section")).map((section) => [
    find([section], having("aria-label", "Name of the section"))?.props.placeholder ?? "More",
    ...findAll([section], having("data-property")).map((line) => line.props["data-property"] as string),
  ]);
const applyButton = () => must(items, (el) => el.tag === "button" && text(el).startsWith("Apply to"), "apply");
const conditionColumn = () => must(items, (el) => el.tag === "select" && text(el).includes("No condition"), "condition");
const lastSaved = () => (server.saved.at(-1) as [string, string, { baseVersion: number; document: PresentationDocument | null }])[2];

beforeEach(() => {
  forget();
  from = undefined;
  closed.mockClear();
  server.saved = [];
  server.preview = () => undefined;
  let version = 0;
  server.save = ({ document }) => ({ version: ++version, document });
  server.data = {
    id: "db",
    title: "Issues",
    properties,
    rows: Array.from({ length: 240 }, (_, id) => ({ id: String(id), title: `Item ${id}`, values: {} })),
    people: {},
    related: { web: { title: "Web", databaseId: "projects" } },
  };
  kept({});
  redraw();
});

it("starts with the page as it is, and says how many items a change is for", async () => {
  expect(outline()).toEqual([["Properties", "project", "type", "browser", "done", "who"], ["More"]]);
  expect(text(applyButton())).toBe("Apply to all 240 items");
  expect(applyButton().props.disabled).toBe(true);
  expect(text(items)).not.toContain("Back to standard");
});

it("orders properties and sections by keyboard, over their borders, and says where they are", async () => {
  await press("browser", "ArrowUp");
  expect(outline()[0]).toEqual(["Properties", "project", "browser", "type", "done", "who"]);
  expect(text(must(items, having("aria-live", "polite"), "live"))).toBe("Browser: Properties, 2 of 5");
  await click("Add section");
  const added = arrangedSectionIds().at(-1)!;
  await choose(focused(`title-${added}`), "Details");
  await press("who", "ArrowDown");
  expect(outline()).toEqual([["Properties", "project", "browser", "type", "done"], ["Details", "who"], ["More"]]);
  await press("who", "ArrowDown");
  expect(outline().at(-1)).toEqual(["More", "who"]);
  await press("who", "ArrowUp");
  await press(added, "ArrowUp");
  expect(outline()).toEqual([["Details", "who"], ["Properties", "project", "browser", "type", "done"], ["More"]]);
  await act(applyButton(), "onClick");
  expect(server.saved[0]).toMatchObject(["PUT", "/databases/db/presentation", { baseVersion: 0 }]);
  expect(presentationDocumentSchema.safeParse(lastSaved().document).success).toBe(true);
  expect(closed).toHaveBeenCalledTimes(1);
});
const arrangedSectionIds = () =>
  findAll(items, having("data-section"))
    .map((el) => el.props["data-section"] as string)
    .filter((id) => id !== "more");

it("moves without a mouse or keys, and by dragging", async () => {
  await click("Add section");
  const added = arrangedSectionIds().at(-1)!;
  await openLine("done");
  await choose(focused("section-done"), added);
  await act(focused("up-done"), "onClick");
  expect(outline()).toEqual([["Properties", "project", "type", "browser", "who", "done"], ["Properties"], ["More"]]);
  expect(focused("down-done")).toBeDefined();

  const drag = async (moved: string, over: { props: Record<string, any> }, y: number) => {
    const event = {
      dataTransfer: { setData() {} },
      preventDefault() {},
      stopPropagation() {},
      clientY: y,
      currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 20 }) },
    };
    await act(focused(`grip-${moved}`), "onDragStart", event);
    const id = over.props["data-property"] ?? over.props["data-section"];
    const target = () => must(items, (el) => el.props["data-property"] === id || el.props["data-section"] === id, id);
    await act(target(), "onDragOver", event);
    await act(target(), "onDrop", event);
  };
  await drag("who", must(items, having("data-property", "project"), "project"), 2);
  expect(outline()[0]).toEqual(["Properties", "who", "project", "type", "browser", "done"]);
  await drag("who", must(items, having("data-property", "type"), "type"), 18);
  expect(outline()[0]).toEqual(["Properties", "project", "type", "who", "browser", "done"]);
  await drag(added, must(items, having("data-section"), "section"), 2);
  expect(arrangedSectionIds()[0]).toBe(added);
});

it("gives a section or property one condition, and saves only once it has a value", async () => {
  await openLine("browser");
  expect(text(items)).toContain("Different by type?");
  await choose(conditionColumn(), "type");
  expect(applyButton().props.disabled).toBe(true);
  expect(text(items)).toContain("Choose at least one value.");
  const box = (name: string) => must(must(items, (el) => el.tag === "label" && text(el) === name, name).children, having("type", "checkbox"), name);
  await act(box("Bug"), "onChange");
  expect(text(items)).toContain("when Type is Bug");
  expect(applyButton().props.disabled).toBe(false);

  // What a condition asks about can't have one: said, not refused by the server.
  await openLine("type");
  expect(text(items)).toContain("Other conditions ask about “Type”");
  expect(find(items, having("data-condition"))).toBeUndefined();

  const section = arrangedSectionIds()[0]!;
  await act(
    must(items, (el) => el.tag === "button" && el.props["aria-controls"] === `details-${section}`, "section"),
    "onClick",
  );
  const offered = findAll([conditionColumn()], (el) => el.tag === "option").map(text);
  expect(offered).toEqual(["No condition", "Project", "Type", "Done", "Who"]);
  await choose(conditionColumn(), "project");
  await act(must(items, having("data-rows"), "rows"), "onClick", "web");
  await act(applyButton(), "onClick");
  const document = lastSaved().document!;
  expect(document.properties).toEqual({ browser: { propertyId: "type", isAnyOf: ["bug"] } });
  expect(arrangedSections(document)[0]!.when).toEqual({ propertyId: "project", isAnyOf: ["web"] });
  expect(presentationDocumentSchema.safeParse(document).success).toBe(true);
});

const stored = (title: string, more: object = {}): PresentationDocument =>
  ({
    format: 1,
    layouts: [
      {
        id: "l",
        name: "",
        tabs: [
          {
            id: "t",
            name: "",
            main: [{ id: "s", kind: "properties", title, folded: false, items: [{ propertyId: "type", show: "always" }], ...more }],
            side: [],
          },
        ],
      },
    ],
    properties: {},
  }) as unknown as PresentationDocument;

it("says before saving in how many views a property goes away, and in how many it stays", async () => {
  const asked: unknown[] = [];
  server.preview = (changed) => {
    asked.push(changed);
    return { columns: [{ propertyId: "browser", hidden: 3, kept: 1 }] };
  };
  const effects = () => text(must(items, having("data-view-effects"), "effects"));
  await openLine("browser");
  await choose(conditionColumn(), "type");
  // No value yet: nothing to tell.
  expect(effects()).toBe("");
  const value = (label: string) =>
    must(
      findAll(items, (el) => el.tag === "label" && text(el).includes(label)),
      (el) => el.tag === "input",
      label,
    );
  await act(value("Bug"), "onChange");
  expect(asked.at(-1)).toEqual([["browser", { propertyId: "type", isAnyOf: ["bug"] }]]);
  expect(effects()).toBe("Browser: hidden in 3 views · stays visible in 1 view filtered to Bug");
  server.preview = () => ({ columns: [{ propertyId: "browser", hidden: 1, kept: 0 }] });
  await act(value("Task"), "onChange");
  expect(effects()).toBe("Browser: hidden in 1 view");
  server.preview = () => ({ columns: [{ propertyId: "browser", hidden: 0, kept: 0 }] });
  redraw();
  expect(effects()).toBe("");
});

it("names a row that can't be read as such, and keeps it", async () => {
  forget();
  kept({ version: 3, document: stored("Web", { when: { propertyId: "project", isAnyOf: ["secret", "web"] } }) });
  redraw();
  expect(text(items)).toContain("when Project is An item you can’t see or Web");
  await act(
    must(items, (el) => el.tag === "button" && el.props["aria-controls"] === "details-s", "section"),
    "onClick",
  );
  expect(must(items, having("data-rows"), "rows").props["data-fixed"]).toBe("secret");
  await choose(focused("title-s"), "Web things");
  await act(applyButton(), "onClick");
  expect(arrangedSections(lastSaved().document!)[0]!.when!.isAnyOf).toEqual(["secret", "web"]);
});

it("lets a person choose when somebody else saved first, and shows theirs until then", async () => {
  forget();
  kept({ version: 3, document: stored("Mine") });
  redraw();
  // Nothing changed here: simply the newer one.
  kept({ version: 4, document: stored("Theirs") });
  redraw();
  expect(outline()[0]![0]).toBe("Theirs");
  expect(find(items, having("data-arrange-changed"))).toBeUndefined();

  await choose(focused("title-s"), "Changed");
  expect(items[0]).toMatchObject({ props: { "data-locked": true } });
  server.save = () => {
    kept({ version: 5, document: stored("Newer") });
    throw new ApiError(409, "presentation_changed", "changed");
  };
  await act(applyButton(), "onClick");
  expect(lastSaved().baseVersion).toBe(4);
  expect(find(items, having("data-arrange-changed"))).toBeDefined();
  expect(outline()[0]![0]).toBe("Changed");
  expect(applyButton().props.disabled).toBe(true);
  expect(closed).not.toHaveBeenCalled();
  // Two steps, and both are said: keeping isn't saving yet.
  expect(text(find(items, having("data-arrange-changed"))!)).toContain("choose “Keep mine”, then apply");

  server.save = ({ document }) => ({ version: 6, document });
  const saves = server.saved.length;
  await click("Keep mine");
  expect(server.saved).toHaveLength(saves);
  await act(applyButton(), "onClick");
  expect(lastSaved()).toMatchObject({ baseVersion: 5 });
  expect(arrangedSections(lastSaved().document!)[0]!.title).toBe("Changed");
  expect(closed).toHaveBeenCalledTimes(1);

  // The other way: theirs is loaded, and nothing is left to save.
  forget();
  kept({ version: 6, document: stored("Mine") });
  redraw();
  await choose(focused("title-s"), "Changed");
  kept({ version: 7, document: stored("Theirs") });
  redraw();
  await click("Load theirs");
  expect(outline()[0]![0]).toBe("Theirs");
  expect(applyButton().props.disabled).toBe(true);
});

it("goes back to the standard page after a second question, and deletes a section without its properties", async () => {
  forget();
  kept({ version: 2, document: stored("Web") });
  redraw();
  await act(
    must(items, (el) => el.tag === "button" && el.props["aria-controls"] === "details-s", "section"),
    "onClick",
  );
  // The last one stays: what no section lists stands in it.
  expect(hasButton(items, "Delete section")).toBe(false);
  expect(text(items)).toContain("The last section with properties always stays");
  await click("Add section");
  // Its settings are still open.
  await click("Delete section");
  expect(outline()).toEqual([["Properties"], ["More", "project", "type", "browser", "done", "who"]]);
  await click("Back to standard");
  expect(server.saved).toEqual([]);
  expect(text(items)).toContain("Values are kept.");
  await click("Back to standard");
  expect(lastSaved()).toEqual({ baseVersion: 2, document: null });
});

it("says that an arrangement is too large before it is sent", async () => {
  forget();
  kept({
    version: 1,
    document: stored("Web", { when: { propertyId: "project", isAnyOf: Array.from({ length: 499 }, (_, at) => `row-${at}`.padEnd(64, "x")) } }),
  });
  (server.state as PresentationState).document!.properties = Object.fromEntries(
    Array.from({ length: 6 }, (_, at) => [`gone-${at}`, { propertyId: "project", isAnyOf: Array.from({ length: 480 }, (_, n) => `row-${n}`.padEnd(64, "x")) }]),
  );
  redraw();
  expect(text(items)).not.toContain("too large");
  await choose(focused("title-s"), "x");
  expect(text(items)).toContain("too large to save");
  expect(applyButton().props.disabled).toBe(true);
});

it("leaves the columns of links out, and says where they stand", async () => {
  const link = (id: string, role: string) => ({ id, name: `Column ${id}`, type: "relation", config: { databaseId: "db", role } });
  const data = server.data as { properties: unknown[] };
  data.properties = [...properties, link("waits", "blockedBy"), link("holds", "blocks")];
  forget();
  redraw();
  expect(outline()).toEqual([["Properties", "project", "type", "browser", "done", "who"], ["More"]]);
  expect(text(must(items, having("data-links-place"), "links"))).toContain("Column waits and Column holds: these stand in the section “Links”");
  expect(applyButton().props.disabled).toBe(true);

  // One that was arranged before it became a link leaves with the next change.
  const listed = ["waits", "browser"].map((propertyId) => ({ propertyId, show: "always" }));
  const section = { id: "s", kind: "properties", title: "Plan", folded: false, items: listed };
  const document = {
    format: 1,
    layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [section], side: [] }] }],
    properties: { waits: { propertyId: "type", isAnyOf: ["bug"] } },
  };
  kept({ version: 1, document: document as unknown as PresentationDocument });
  forget();
  redraw();
  expect(outline()).toEqual([
    ["Plan", "browser"],
    ["More", "project", "type", "done", "who"],
  ]);
  await press("browser", "ArrowDown");
  await act(applyButton(), "onClick");
  expect(JSON.stringify(lastSaved().document)).not.toContain("waits");
  data.properties = properties;
  forget();
  redraw();
  expect(text(items)).not.toContain("these stand in the section");
});

const layoutOf = () => lastSaved().document!.layouts[0]!;
/** The sections of each column of the page, by name. */
const inColumns = () =>
  ["main", "side"].map((column) =>
    findAll([must(items, having("data-column", column), column)], having("data-section")).map(
      (section) => must([section], having("aria-label", "Name of the section"), "name").props.value || "Properties",
    ),
  );
const pins = () => findAll(items, having("data-pinned")).map((line) => line.props["data-pinned"] as string);

it("chooses the icon, the cover and the properties under the title, in their order", async () => {
  await choose(focused("icon"), "beside");
  const cover = () => must(must(items, (el) => el.tag === "label" && text(el) === "Show the cover", "cover").children, having("type", "checkbox"), "box");
  expect(cover().props.checked).toBe(true);
  await act(cover(), "onChange", { target: { checked: false } });
  // Everything but the title can be pinned, and stays in its section.
  expect(findAll([focused("pin")], (el) => el.tag === "option").map(text)).toEqual(["Add a property…", "Project", "Type", "Browser", "Done", "Who"]);
  for (const id of ["type", "who", "browser"]) await choose(focused("pin"), id);
  expect(text(must(items, having("aria-live", "polite"), "live"))).toBe("Browser: Under the title, 3 of 3");
  expect(findAll([focused("pin")], (el) => el.tag === "option").map(text)).toEqual(["Add a property…", "Project", "Done"]);
  expect(outline()[0]).toEqual(["Properties", "project", "type", "browser", "done", "who"]);
  // By keyboard, by its buttons, by dragging, and out again.
  await press("pinned-browser", "ArrowUp");
  expect(pins()).toEqual(["type", "browser", "who"]);
  await act(focused("up-pinned-browser"), "onClick");
  expect(pins()).toEqual(["browser", "type", "who"]);
  expect(focused("up-pinned-browser").props["aria-disabled"]).toBe(true);
  const event = {
    dataTransfer: { setData() {} },
    preventDefault() {},
    stopPropagation() {},
    clientY: 18,
    currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 20 }) },
  };
  await act(focused("grip-pinned-browser"), "onDragStart", event);
  const last = () => must(items, having("data-pinned", "who"), "who");
  await act(last(), "onDragOver", event);
  await act(last(), "onDrop", event);
  expect(pins()).toEqual(["type", "who", "browser"]);
  await act(must(items, having("aria-label", "Remove “Who” from under the title"), "remove"), "onClick");
  await act(applyButton(), "onClick");
  expect(layoutOf().header).toEqual({ icon: "beside", cover: false, pinned: ["type", "browser"] });
  expect(presentationDocumentSchema.safeParse(lastSaved().document).success).toBe(true);
});

it("takes fifteen properties under the title and no more, and doesn't count those deleted since", async () => {
  const many = Array.from({ length: 17 }, (_, at) => ({ id: `p${at}`, name: `P${at}`, type: "text", config: {} }));
  (server.data as { properties: unknown[] }).properties = [...properties, ...many];
  const document = stored("Plan");
  document.layouts[0]!.header = { icon: "above", cover: true, pinned: ["deleted", ...many.slice(0, 14).map(({ id }) => id)] };
  forget();
  kept({ version: 1, document });
  redraw();
  expect(pins()).toHaveLength(14);
  expect(focused("pin").props.disabled).toBe(false);
  await choose(focused("pin"), "p14");
  expect(focused("pin").props.disabled).toBe(true);
  await act(applyButton(), "onClick");
  expect(layoutOf().header!.pinned).toEqual(many.slice(0, 15).map(({ id }) => id));
});

it("moves sections and the links into the side column and back", async () => {
  const data = server.data as { properties: unknown[] };
  data.properties = [...properties, { id: "waits", name: "Blocked by", type: "relation", config: { databaseId: "db", role: "blockedBy" } }];
  forget();
  kept({ version: 1, document: stored("Plan") });
  redraw();
  const settings = (id: string) =>
    act(
      must(items, (el) => el.tag === "button" && el.props["aria-controls"] === `details-${id}`, id),
      "onClick",
    );
  expect(inColumns()).toEqual([["Plan"], []]);
  expect(text(items)).not.toContain("stand in the page details");
  // A new one in the side column.
  await act(focused("add-side t"), "onClick");
  const added = arrangedSectionIds().at(-1)!;
  await choose(focused(`title-${added}`), "People");
  await act(focused("add-main t"), "onClick");
  const second = arrangedSectionIds()[1]!;
  await choose(focused(`title-${second}`), "Details");
  expect(inColumns()).toEqual([["Plan", "Details"], ["People"]]);
  // Where that isn't obvious it is said: where "More" goes, and what other pages do.
  expect(text(items)).toContain("The side column has the last section, so “More” stands there.");
  expect(text(items)).toContain("stand in the page details");

  // By its settings, by keyboard over the border, and by dragging into the column.
  await settings("s");
  await choose(focused("column-s"), "side");
  expect(inColumns()).toEqual([["Details"], ["People", "Plan"]]);
  expect(text(must(items, having("aria-live", "polite"), "live"))).toBe("Plan: Side column, 2 of 2");
  await press("s", "ArrowUp");
  await press("s", "ArrowUp");
  expect(inColumns()).toEqual([["Details", "Plan"], ["People"]]);
  await press("s", "ArrowDown");
  expect(inColumns()).toEqual([["Details"], ["Plan", "People"]]);
  const event = {
    dataTransfer: { setData() {} },
    preventDefault() {},
    stopPropagation() {},
    clientY: 0,
    currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 20 }) },
  };
  await act(focused("grip-s"), "onDragStart", event);
  await act(must(items, having("data-column", "main"), "main"), "onDragOver", event);
  await act(must(items, having("data-column", "main"), "main"), "onDrop", event);
  expect(inColumns()).toEqual([["Details", "Plan"], ["People"]]);

  const links = () => ["main", "side"].map((column) => !!find([must(items, having("data-column", column), column)], having("data-links-place")));
  expect(links()).toEqual([true, false]);
  await choose(focused("column-links"), "side");
  expect(links()).toEqual([false, true]);
  await act(applyButton(), "onClick");
  const [tab] = layoutOf().tabs;
  expect([tab!.main, tab!.side].map((sections) => sections.map(({ kind, title }) => title || kind))).toEqual([
    ["Details", "text", "backlinks", "activity", "Plan"],
    ["People", "links"],
  ]);
  expect(layoutOf().header).toBeUndefined();
  expect(presentationDocumentSchema.safeParse(lastSaved().document).success).toBe(true);
});

/** The tabs with their two columns, as the dialog lists them. */
const inTabs = () =>
  findAll(items, having("data-tab")).map((tab) => [
    must([tab], having("aria-label", "Name of the tab"), "name").props.value || must([tab], having("aria-label", "Name of the tab"), "name").props.placeholder,
    ...["main", "side"].map((column) =>
      findAll([must([tab], having("data-column", column), column)], (el) => "data-section" in el.props || "data-single" in el.props)
        .map((el) => el.props["data-single"] ?? must([el], having("aria-label", "Name of the section"), "name").props.value)
        .join(),
    ),
  ]);
const said = () => text(must(items, having("aria-live", "polite"), "live"));

it("calls the section of a feature by its name, and that of a plugin by the plugin", () => {
  const document = stored("Plan");
  const filled = (id: string, pluginId: string) => ({ id, kind: "plugin", title: "", folded: false, pluginId, name: "progress", fallback: "" });
  document.layouts[0]!.tabs[0]!.main.push(filled("ours", "product_management") as never, filled("theirs", "weather") as never);
  forget();
  kept({ version: 1, document });
  redraw();
  const names = findAll(items, having("aria-label", "Name of the section")).map(({ props }) => props.placeholder);
  expect(names.slice(-2)).toEqual(["Progress", "weather"]);
  expect(text(items)).toContain("Filled by the plugin “weather”.");
  expect(text(items)).not.toContain("product_management");
});

it("gives the page tabs, names and orders them, and moves sections between them and their columns", async () => {
  forget();
  kept({ version: 1, document: stored("Plan") });
  redraw();
  // One tab is the page as it is: nothing says "tab" but the button for a second one.
  expect(inTabs()).toEqual([]);
  await act(focused("add-tab"), "onClick");
  expect(inTabs()).toEqual([
    ["Tab 1", "Plan,text,backlinks,activity", ""],
    ["Tab 2", "", ""],
  ]);
  await click("Take “Activity” off the page");
  const second = findAll(items, having("data-tab"))[1]!.props["data-tab"] as string;
  await choose(focused("name-t"), "Report");
  await choose(focused(`name-${second}`), "Work");
  // By its settings, by keyboard over the borders, by dragging into a column.
  await choose(focused("tab-text"), second);
  expect(said()).toBe("Text of the page: Work · Main column, 1 of 1");
  await press("backlinks", "ArrowDown");
  await press("backlinks", "ArrowDown");
  expect(inTabs()).toEqual([
    ["Report", "Plan", ""],
    ["Work", "backlinks,text", ""],
  ]);
  const event = {
    dataTransfer: { setData() {} },
    preventDefault() {},
    stopPropagation() {},
    clientY: 0,
    currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 20 }) },
  };
  const sideOf = (tab: string) => must([must(items, having("data-tab", tab), tab)], having("data-column", "side"), "side");
  await act(focused("grip-backlinks"), "onDragStart", event);
  await act(sideOf(second), "onDragOver", event);
  await act(sideOf(second), "onDrop", event);
  // The comments are on no page until somebody puts them there.
  await choose(focused(`kind-side t`), "comments");
  expect(inTabs()).toEqual([
    ["Report", "Plan", "comments"],
    ["Work", "text", "backlinks"],
  ]);
  // What is on the page isn't offered again, but for what a page can have several of.
  expect(text(focused("kind-side t"))).toBe("Add something else…View of a database…FilesActivity");
  // The text always stays, in a main column.
  expect(hasButton(items, "Take “Text of the page” off the page")).toBe(false);
  expect(find(items, having("data-focus", "column-text"))).toBeUndefined();
  expect(text(must(items, having("data-single", "text"), "text"))).toContain("It is always there");
  await press("t", "ArrowDown");
  expect([said(), inTabs().map(([name]) => name)]).toEqual(["Report: Tabs of the page, 2 of 2", ["Work", "Report"]]);
  expect(text(must(items, having("data-section", "more"), "more"))).toContain("is on “Report”, so “More” stands there");

  await act(applyButton(), "onClick");
  const { document } = lastSaved();
  expect(presentationDocumentSchema.safeParse(document).success).toBe(true);
  expect(document!.layouts[0]!.tabs.map(({ name, main, side }) => [name, ...[main, side].map((list) => list.map(({ kind }) => kind).join())])).toEqual([
    ["Work", "text", "backlinks"],
    // The links stay, though the database has no column for them now.
    ["Report", "properties,links", "comments"],
  ]);

  // A tab that is deleted leaves its sections to its neighbour; with one left, the page has no tabs.
  await click("Delete the tab “Report”");
  expect(said()).toBe("Its sections move to “Work”.");
  expect(inTabs()).toEqual([]);
  expect(findAll(items, having("data-single")).map((el) => el.props["data-single"])).toEqual(["text", "backlinks", "comments"]);
});

/* Several layouts */

const tick = (name: string) =>
  act(
    must(
      findAll(items, (el) => el.tag === "label" && text(el) === name),
      (el) => el.tag === "input",
      name,
    ),
    "onChange",
  );
const layoutLines = () => findAll(items, having("data-layout-line")).map((line) => text(must([line], having("aria-pressed"), "line")));
const openLayoutLine = (at: number) => act(findAll(items, having("aria-pressed"))[at]!, "onClick");
const openedLayout = () => findAll(items, having("aria-pressed", true)).map((el) => text(el));
const preview = () => text(must(items, having("data-layout-preview"), "preview"));
const bugs = { propertyId: "type", isAnyOf: ["bug"] };
const layout = (id: string, more: object = {}) => ({
  id,
  name: "",
  tabs: [{ id: `t-${id}`, name: "", main: [{ id: `s-${id}`, kind: "properties", title: `Of ${id}`, folded: false, items: [] }], side: [] }],
  ...more,
});
const several = (...layouts: object[]) => ({ format: 1, layouts, properties: {} }) as unknown as PresentationDocument;

it("adds a layout for a type, as a copy that is changed on its own, and saves both", async () => {
  expect(find(items, having("data-layout-line"))).toBeUndefined();
  await click("Add tab");
  const names = () => findAll(items, having("data-tab")).map((el) => el.props["aria-label"] as string);
  await choose(focused("new-layout"), "type");
  expect(layoutLines()).toEqual(["Type", "All other itemswhen no other layout fits"]);
  expect(applyButton().props.disabled).toBe(true);
  expect(names()).toEqual(["Tab 1", "Tab 2"]);
  // The values stand in the rule first, not in a list of tabs.
  await tick("Bug");
  expect(openedLayout()).toEqual(["Bugwhen Type is Bug"]);
  expect(text(must(items, having("data-layout-heading"), "heading"))).toBe("Page of: Bug");
  const second = findAll(items, having("data-tab"))[1]!.props["data-tab"] as string;
  await choose(focused(`name-${second}`), "Report");
  expect(names()).toEqual(["Tab 1", "Report"]);
  await openLayoutLine(1);
  expect(names()).toEqual(["Tab 1", "Tab 2"]);

  await act(applyButton(), "onClick");
  const { document } = lastSaved();
  presentationDocumentSchema.parse(document);
  expect(document!.layouts.map(({ when, tabs }) => [when?.isAnyOf ?? null, tabs.map(({ name }) => name)])).toEqual([
    [["bug"], ["", "Report"]],
    [null, ["", ""]],
  ]);
});

it("opens with the layout of the item it was opened from, and shows that item in it", async () => {
  forget();
  from = "7";
  (server.data as DatabaseData).rows[7]!.values = { type: "bug", browser: "Safari" };
  kept({ version: 2, document: several(layout("bug", { when: bugs, name: "Bugs" }), layout("rest")) });
  redraw();
  expect(openedLayout()).toEqual(["Bugswhen Type is Bug"]);
  expect(arrangedSectionIds()).toEqual(["s-bug"]);
  expect(preview()).toContain("With “Item 7” as an example.");
  expect(preview()).toContain("Safari");
  await openLayoutLine(1);
  expect(preview()).toContain("With “Item 0” as an example.");
  expect(preview()).not.toContain("Safari");
  // Nothing was changed by looking.
  expect(applyButton().props.disabled).toBe(true);
  // Without such an item: what one would show.
  await openLayoutLine(0);
  await tick("Bug");
  await tick("Task");
  expect(preview()).toContain("No item fits yet.");
});

it("orders layouts, duplicates and deletes them, but not the one for all other items", async () => {
  forget();
  const tasks = { propertyId: "type", isAnyOf: ["task"] };
  kept({ version: 2, document: several(layout("rest"), layout("bug", { when: bugs }), layout("task", { when: tasks })) });
  redraw();
  const names = () => layoutLines().map((line) => line.split("when")[0]);
  // The one without a rule is asked last, wherever it is stored.
  expect(names()).toEqual(["Bug", "Task", "All other items"]);
  expect(find(items, having("data-focus", "grip-rest"))).toBeUndefined();
  await press("task", "ArrowUp");
  expect(names()).toEqual(["Task", "Bug", "All other items"]);
  expect(text(must(items, having("aria-live", "polite"), "live"))).toBe("Task: Layouts, 1 of 2");
  expect(hasButton(items, "Delete layout")).toBe(false);

  await openLayoutLine(0);
  await click("Duplicate");
  expect(names()).toEqual(["Task", "Type", "Bug", "All other items"]);
  await openLayoutLine(2);
  // The value is missing in another layout than the open one: said where.
  expect(text(items)).toContain("Choose at least one value for the layout “Type”.");
  await openLayoutLine(1);
  await tick("Task");
  expect(text(must(items, having("data-layout-unused"), "unused"))).toContain("the layouts above it are for the same values");
  await click("Delete layout");
  expect(openedLayout()[0]).toContain("All other items");
  await act(applyButton(), "onClick");
  expect(lastSaved().document!.layouts.map(({ id }) => id)).toEqual(["task", "bug", "rest"]);
});

it("flags a layout whose column or options are gone, and keeps it", async () => {
  forget();
  kept({
    version: 2,
    document: several(
      layout("column", { when: { propertyId: "deleted", isAnyOf: ["x"] }, name: "Old" }),
      layout("option", { when: { propertyId: "type", isAnyOf: ["deleted"] } }),
      layout("bug", { when: { propertyId: "type", isAnyOf: ["deleted", "bug"] } }),
      layout("rest"),
    ),
  });
  redraw();
  const [column, option, bug] = layoutLines();
  expect(column).toContain("Never used: its column no longer fits");
  expect(option).toContain("Never used: its column no longer fits, or its options were deleted.");
  expect(bug).not.toContain("Never used");
  await openLayoutLine(3);
  await choose(focused("title-s-rest"), "Rest");
  await act(applyButton(), "onClick");
  expect(lastSaved().document!.layouts.map(({ id, when }) => [id, when?.isAnyOf])).toEqual([
    ["column", ["x"]],
    ["option", ["deleted"]],
    ["bug", ["deleted", "bug"]],
    ["rest", undefined],
  ]);
});

it("lets no column be limited that decides something in another layout", async () => {
  forget();
  kept({ version: 2, document: several(layout("bug", { when: bugs }), layout("rest")) });
  redraw();
  await openLine("type");
  expect(text(items)).toContain("Other conditions ask about “Type”");
  await openLine("browser");
  await choose(conditionColumn(), "done");
  await tick("checked");
  expect(text(items)).toContain("The condition holds in every layout.");
  await act(applyButton(), "onClick");
  expect(lastSaved().document!.properties).toEqual({ browser: { propertyId: "done", isAnyOf: ["true"] } });
});

it("adds a view of a database: a new one that belongs to the section, or one that is there, for the items of the page or all", async () => {
  server.databases = [
    { id: "notes", title: "Notes" },
    { id: "items", title: "Items" },
  ];
  server.data = {
    ...(server.data as DatabaseData),
    properties: [...properties, { id: "work", name: "Work", type: "relation", config: { databaseId: "items" } }],
  };
  const relation = { id: "in", name: "Part of", type: "relation", config: { databaseId: "db" } };
  server.items = {
    id: "items",
    title: "Items",
    properties: [{ id: "t", name: "Name", type: "title", config: {} }, relation],
    views: [{ id: "open", name: "Open work" }],
  };
  const asked = server.save;
  redraw();
  const adding = () => findAll(items, having("data-add-view"));
  const selectWith = (label: string) => must(adding(), (el) => el.tag === "select" && text(el).includes(label), label);
  const start = async (view?: string) => {
    await choose(must(items, having("aria-label", "Add something else…"), "add"), "view");
    // Those linked with this database come first.
    expect(text(selectWith("Choose a database"))).toMatch(/Items.*Notes/);
    await choose(selectWith("Choose a database"), "items");
    if (view) await choose(selectWith("Open work"), view);
  };
  await start();
  server.save = () => ({ view: { id: "own" } });
  await act(
    must(adding(), (el) => el.tag === "button" && text(el) === "Add", "Add"),
    "onClick",
  );
  const [method, path, body] = server.saved.at(-1) as [string, string, { type: string; owner: { pageId: string; blockId: string } }];
  expect([method, path, body.type, body.owner.pageId]).toEqual(["POST", "/databases/items/views", "table", "db"]);
  expect(adding()).toEqual([]);

  await start("open");
  await choose(selectWith("All items of the view"), "");
  await act(
    must(adding(), (el) => el.tag === "button" && text(el) === "Add", "Add"),
    "onClick",
  );
  const cards = () => findAll(items, having("data-view-card"));
  expect(cards().map((card) => card.props["aria-label"])).toEqual(["Items", "Items"]);
  expect(text(cards()[0]!)).toContain("of its own");
  expect(text(cards()[1]!)).toContain("“Open work”");

  server.save = asked;
  await act(applyButton(), "onClick");
  const { document } = lastSaved();
  presentationDocumentSchema.parse(document);
  expect(document!.layouts[0]!.tabs[0]!.main.filter(({ kind }) => kind === "view")).toEqual([
    { id: body.owner.blockId, kind: "view", title: "", folded: false, databaseId: "items", viewId: "own", within: "in" },
    { id: expect.any(String), kind: "view", title: "", folded: false, databaseId: "items", viewId: "open" },
  ]);
});

it("says of a section whose view was deleted what the page says, and what to do", async () => {
  server.items = { id: "items", title: "Items", properties: [], views: [{ id: "open", name: "Open work" }] };
  const section = (id: string, viewId: string) => ({ id, kind: "view", title: "", folded: false, databaseId: "items", viewId });
  const layouts = [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [section("a", "own"), section("b", "open")], side: [] }] }];
  const cards = (views: object[]) => {
    server.shown = { ...(server.items as object), views };
    kept({ version: 1, document: { format: 1, properties: {}, layouts } });
    redraw();
    return findAll(items, having("data-view-card")).map(text);
  };
  const [own, shared] = cards([{ id: "own", name: "Its own" }]);
  expect([own, shared]).toEqual([expect.stringContaining("of its own"), expect.stringContaining("“Open work”")]);
  const [gone, still] = cards([]);
  expect(gone).toContain("was deleted. Remove the section");
  expect(gone).not.toContain("of its own");
  expect(still).toBe(shared);
});
