import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import golden from "../../../../packages/shared/test/fixtures/page-arrangement.json";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import { purgeDatabasePage } from "../../src/database/model/purge";
import { rowSections } from "../../src/database/rowSections";
import type { CellValue, DatabaseProperty, MobileDatabaseFrame, PropertyType } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { presentationDocumentSchema, type PresentationDocument } from "../../src/reuse/presentation";
import { purgeReplicaDerivedData } from "../../src/storage";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow, property, row, selection } from "./fixture";
import { nativeRoot, type Element } from "./native-tree";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const ui = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  return {
    Alert: { alert: vi.fn() },
    ActivityIndicator: native("ActivityIndicator"),
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5, absoluteFill: {} },
    Text: native("Text"),
    useWindowDimensions: () => ({ width: 1194, fontScale: 1 }),
    View: native("View"),
    AppState: { addEventListener: () => ({ remove() {} }) },
    Platform: { select: () => "Menlo" },
  };
});
vi.mock("../../modules/shell", async () => {
  const { native } = await import("./native-tree");
  return { NativeShellSymbol: native("Symbol"), NativeDiscussionViewport: native("Viewport") };
});
vi.mock("../../modules/popover", async () => ({ NativeMenuButton: (await import("./native-tree")).native("Menu") }));
vi.mock("../../src/discussion/DiscussionPanel", async () => ({ DiscussionPanel: (await import("./native-tree")).native("Discussion") }));
vi.mock("../../src/database/page/BacklinksSection", async () => ({ BacklinksSection: (await import("./native-tree")).native("Backlinks") }));
vi.mock("../../src/database/page/ViewSection", async () => ({ ViewSection: (await import("./native-tree")).native("ShownView") }));
vi.mock("../../src/database/page/FilesSection", async () => ({ FilesSection: (await import("./native-tree")).native("Files") }));
vi.mock("../../src/database/files/useFileCells", () => ({ usePageFilesSupported: () => false }));
vi.mock("../../src/database/page/ItemCover", async () => ({ ItemCover: (await import("./native-tree")).native("Cover") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: null };
  return { useAccountPreferences: () => ({}), useAccountPresentation: () => presentation };
});
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: ui.open, nativePageId: vi.fn() }));
vi.mock("../../src/connection/runtime", () => ({ connection: {} }));
vi.mock("../../src/downloads/ReaderActions", () => ({ usePageReader: () => undefined }));
vi.mock("../../src/document/read/DocumentReader", async () => ({
  DocumentReader: (await import("./native-tree")).native("Reader"),
  useDocumentEditable: () => false, rowFrame: () => undefined,
}));
vi.mock("../../src/plugins/fallback/PluginPage", () => ({}));
vi.mock("../../src/database/ProjectionAction", () => ({
  ProjectionAction: () => null,
  ProjectionStatus: () => null,
  useProjection: () => ({ message: "common.loading" }),
}));
// A cell is its column and value here: what is tested is which stand where.
vi.mock("../../src/database/cells", async () => {
  const { native } = await import("./native-tree");
  return { Cell: native("Cell"), CellEditor: native("Editor") };
});

const on = (propertyId: string, ...isAnyOf: string[]) => ({ propertyId, isAnyOf });
const section = (title: string, ids: string[], extra: object = {}, show = "always") => ({
  id: title,
  kind: "properties",
  title,
  folded: false,
  items: ids.map((propertyId) => ({ propertyId, show })),
  ...extra,
});
const doc = (main: object[], properties: PresentationDocument["properties"] = {}) =>
  presentationDocumentSchema.parse({
    format: 1,
    layouts: main.length ? [{ id: "l", name: "", tabs: [{ id: "t", name: "", main, side: [] }] }] : [],
    properties,
  });

const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

const options = ["bug", "idea"].map((id) => ({ id, name: id, color: "gray" as const }));
const columns = golden.columns.map(({ id, type }) => property(id, type as PropertyType, id, type === "select" ? { options } : {}));
const shown = (document: PresentationDocument | null, version = 1): MobileDatabaseFrame => ({
  type: "presentation",
  databaseId: selection.databaseId,
  version,
  document,
});

type Rows = Record<string, { values?: Record<string, unknown>; computed?: object }>;
async function mount(document: PresentationDocument | null | undefined, rows: Rows, properties: DatabaseProperty[] = columns) {
  const list = Object.entries(rows).map(([id, { values = {}, computed = {} }], i, all) =>
    row(id, all[i - 1]?.[0] ?? null, values as Record<string, CellValue>, computed as never),
  );
  const projection = fakeProjection([
    { type: "schema", ...selection, role: "full", properties },
    ...(document === undefined ? [] : [shown(document)]),
    ...list,
  ]);
  const catalog = [
    { ...page(selection.databaseId), kind: "database" as const, role: "editor" as const },
    ...Object.keys(rows).map((id) => ({ ...page(id), kind: "row" as const, parentId: selection.databaseId, pageType: "document" })),
  ];
  const d = await device(projection.transport, undefined, { catalog });
  cleanup.push(d.close);
  expect(await follow(d.model)).toBe("current");
  ui.open.mockResolvedValue(d.model);
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const send = vi.fn();
  const open = async (rowId: string, Page = DatabaseRowPage, more: object = {}) => {
    await tree.render(
      <Page
        key={rowId}
        {...{ identity, ...selection, rowId, held: [], online: false, weekStartsOn: 1, canEdit: true, send }}
        {...{ offline: true, pages: new Map(), renderSurface: () => null, ...more }}
      />,
    );
    await vi.waitFor(() => act(async () => expect(tree.container.all().some(({ kind }) => kind === "Cell" || kind === "Pressable")).toBe(true)));
  };
  const all = () => tree.container.all();
  /** Until the page shows what `wanted` says. */
  const until = (check: () => void) => vi.waitFor(async () => act(async () => check()), { interval: 5, timeout: 5000 });
  const heading = (title: string) =>
    all().find(({ kind, props }) => kind === "Pressable" && props.accessibilityRole === "header" && props.accessibilityLabel === title);
  const hiddenLine = () => all().find(({ kind, text }) => kind === "Pressable" && /hidden propert/.test(text));
  return {
    ...d,
    projection,
    send,
    open,
    all,
    until,
    tree,
    heading,
    hiddenLine,
    press: (element: Element | undefined) => act(async () => element!.props.onPress()),
    line: (id: string) => all().find(({ kind, props }) => (kind === "Cell" || kind === "Editor") && props.prop.id === id),
    /** The headings and columns, in order. An editor draws its own cell. */
    outline: () =>
      all().flatMap((element) =>
        element === heading(element.props.accessibilityLabel)
          ? [`# ${element.props.accessibilityLabel}`]
          : element === hiddenLine()
            ? [element.text]
            : element.kind === "Cell" || element.kind === "Editor"
              ? [element.props.prop.id as string]
              : [],
      ),
    set: (rowId: string, values: Record<string, CellValue>) => act(async () => d.model.setCells(selection, rowId, values)),
    arrange: async (document: PresentationDocument | null, version: number) => {
      projection.nextFrames([shown(document, version)]);
      await act(async () => expect(await d.model.refresh(selection)).toBe("current"));
    },
  };
}
const line = (count: number, open = false) => `${tIn("en", "arrange.hiddenCount", { count })} · ${open ? "hide" : "show"}`;

it.each(golden.pages)("shows what the web shows: $name", async ({ document, values, shows, hidden }) => {
  const f = await mount(document as PresentationDocument | null, { item: { values } });
  await f.open("item");
  const wanted = hidden.length ? [...shows, line(hidden.length)] : shows;
  await f.until(() => expect(f.outline()).toEqual(wanted));
  if (!hidden.length) return expect(f.hiddenLine()).toBeUndefined();
  await f.press(f.hiddenLine());
  expect(f.outline()).toEqual([...shows, line(hidden.length, true), ...hidden]);
});

it("knows every type of controlling column", async () => {
  // A column for each, and one that asks about it.
  const { controlling } = golden;
  const properties = [
    property("name", "title"),
    ...controlling.flatMap(({ type }, i) => [property(`by${i}`, type as PropertyType), property(`asks${i}`, "text")]),
  ];
  const document = doc([], Object.fromEntries(controlling.map(({ id }, i) => [`asks${i}`, on(`by${i}`, id)])));
  /** One cell of each entry, by its column. */
  const row = (cells: { by?: unknown }[]) => Object.fromEntries(cells.flatMap((cell, i) => ("by" in cell ? [[`by${i}`, cell.by]] : [])));
  const longest = Math.max(...controlling.map(({ others }) => others.length));
  const others = Array.from({ length: longest }, (_, n) => row(controlling.map(({ others }) => others[Math.min(n, others.length - 1)]!)));
  const f = await mount(
    document,
    { met: { values: row(controlling.map(({ met }) => met)) }, ...Object.fromEntries(others.map((cells, n) => [`other${n}`, { values: cells }])) },
    properties,
  );
  await f.open("met");
  await f.until(() => expect(f.outline()).toEqual(properties.slice(1).map(({ id }) => id)));
  for (const n of others.keys()) {
    await f.open(`other${n}`);
    await f.until(() => expect(f.outline()).toEqual([...controlling.map((_, i) => `by${i}`), line(controlling.length)]));
  }
});

it("knows for every type of column when it is filled", async () => {
  const filled: Record<string, unknown> = golden.filled;
  const empty: Record<string, unknown[]> = golden.empty;
  const types = Object.keys(filled) as PropertyType[];
  const properties = [property("name", "title"), ...types.map((type) => property(type, type))];
  const made = (cell: (type: PropertyType) => unknown) => {
    const values: Record<string, unknown> = {};
    const computed: Record<string, object> = {};
    for (const type of types) {
      const value = cell(type);
      if (value === undefined) continue;
      // Taken from the server, not calculated here.
      if (type === "formula" || type === "rollup") computed[type] = { value, partial: "revision" };
      else values[type] = value;
    }
    return { values, computed };
  };
  const document = doc([section("Filled", types, {}, "filled")]);
  const f = await mount(document, { full: made((type) => filled[type]), none: made(() => undefined), blank: made((type) => empty[type]?.[0]) }, properties);
  await f.open("full");
  await f.until(() => expect(f.outline()).toEqual(["# Filled", ...types]));
  // A button is an action, never empty.
  for (const id of ["none", "blank"]) {
    await f.open(id);
    await f.until(() => expect(f.outline()).toEqual(["# Filled", "button", line(types.length - 1)]));
  }
});

const byKind = doc([section("Plan", ["kind", "budget"]), section("Bug", ["steps", "done"], { when: on("kind", "bug") })]);

it("applies a changed value at once, without a connection, and says nothing about folds to the server", async () => {
  const f = await mount(byKind, { item: { values: { kind: "idea" } } });
  await f.open("item");
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "budget", line(2)]));
  await f.set("item", { kind: "bug" });
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", "done"]));
  await f.press(f.heading("Bug"));
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug"]));
  expect(await f.replica.read("SELECT json_extract(command, '$.type') AS type FROM sync_outbox")).toEqual([{ type: "row.setCells" }]);
});

it("remembers what is folded on this iPad for all rows of the database, and says it to VoiceOver and the keyboard", async () => {
  const document = doc([section("Plan", ["kind"]), section("Later", ["steps"], { folded: true })]);
  const f = await mount(document, { one: {}, two: {} });
  await f.open("one");
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "# Later", "# More", "budget", "done"]));
  const plan = f.heading("Plan")!;
  expect(plan.props).toMatchObject({ accessibilityState: { expanded: true }, accessibilityHint: "Collapse", focusable: true });
  expect(plan.props.accessibilityValue).toBeUndefined();
  expect(f.heading("Later")!.props).toMatchObject({
    accessibilityState: { expanded: false },
    accessibilityValue: { text: "Collapsed" },
    accessibilityHint: "Expand",
  });
  await f.press(plan);
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "# Later", "# More", "budget", "done"]));
  // The same heading, so that the focus and VoiceOver stay on it.
  expect(f.heading("Plan")).toBe(plan);
  await f.press(f.heading("Later"));
  await f.press(f.heading("More"));
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "# Later", "steps", "# More"]));
  await f.open("two");
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "# Later", "steps", "# More"]));

  const folds = () => f.replica.read("SELECT section, folded FROM database_section_folds ORDER BY section");
  expect(await folds()).toEqual([
    { section: "Later", folded: 0 },
    { section: "Plan", folded: 1 },
    { section: "more", folded: 1 },
  ]);
  await f.replica.write((tx) => purgeDatabasePage(tx, "another"));
  expect(await folds()).toHaveLength(3);
  await f.replica.write((tx) => purgeDatabasePage(tx, selection.databaseId));
  expect(await folds()).toEqual([]);
});

it("forgets what is folded with everything else it knows of the account", async () => {
  const f = await mount(byKind, { item: {} });
  await f.model.foldSection(selection, "Plan", true);
  await f.replica.write(purgeReplicaDerivedData);
  expect(await f.replica.read("SELECT * FROM database_section_folds")).toEqual([]);
  await expect(f.model.foldSection(selection, "Plan", true)).rejects.toThrow();
});

it("keeps a field that is being edited where it is, whatever hides it, until it is left", async () => {
  const f = await mount(byKind, { item: { values: { kind: "bug" } } });
  await f.open("item");
  await f.until(() => expect(f.line("steps")).toBeDefined());
  await act(async () => f.line("steps")!.props.onEdit());
  const editor = f.line("steps")!;
  expect(editor.kind).toBe("Editor");
  await f.set("item", { kind: "idea" });
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", line(1)]));
  expect(f.line("steps")).toBe(editor);
  // A new arrangement waits for the end of the edit too.
  const other = doc([section("New", ["steps", "kind"])]);
  await f.arrange(other, 2);
  await act(async () => new Promise((done) => setTimeout(done, 50)));
  expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", line(1)]);
  expect(f.line("steps")).toBe(editor);
  await act(async () => editor.props.cancel());
  await f.until(() => expect(f.outline()).toEqual(["# New", "steps", "kind", "# More", "budget", "done"]));
});

it("keeps a field edited among the hidden ones there, though it shows above by now", async () => {
  const f = await mount(byKind, { item: { values: { kind: "idea" } } });
  await f.open("item");
  await f.until(() => expect(f.hiddenLine()).toBeDefined());
  await f.press(f.hiddenLine());
  await act(async () => f.line("steps")!.props.onEdit());
  const editor = f.line("steps")!;
  await f.set("item", { kind: "bug" });
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "done", line(1, true), "steps"]));
  expect(f.line("steps")).toBe(editor);
  await act(async () => editor.props.cancel());
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", "done"]));
});

it("leaves a box that was ticked where it is until something else is touched", async () => {
  const document = doc([section("Open", ["done", "steps"], { when: on("done", "false") })]);
  const f = await mount(document, { item: {} });
  await f.open("item");
  const before = ["# Open", "done", "steps", "# More", "kind", "budget"];
  await f.until(() => expect(f.outline()).toEqual(before));
  const page = f.all().find(({ kind }) => kind === "ScrollView")!;
  /** A tap on a line, as React Native reports it: from the inside out. */
  const touch = (id?: string) =>
    act(async () => {
      for (let at = id && f.line(id); at; at = at.parentNode!) at.props.onTouchEnd?.();
      if (!id) page.props.onTouchEnd();
    });
  const box = f.line("done")!;
  await act(async () => box.props.onEdit());
  await touch("done");
  await f.until(() => expect(f.outline()).toEqual(["# Open", "done", "# More", "kind", "budget", line(1)]));
  expect(f.line("done")).toBe(box);
  await touch();
  expect(f.outline()).toEqual(["kind", "budget", line(2)]);
});

it("shows an arrangement made on the web on the page that is open, and the standard one when it is gone", async () => {
  const f = await mount(null, { item: { values: { kind: "bug" } } });
  await f.open("item");
  await f.until(() => expect(f.outline()).toEqual(["kind", "steps", "budget", "done"]));
  await f.arrange(byKind, 2);
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "budget", "# Bug", "steps", "done"]));
  await f.arrange(null, 3);
  await f.until(() => expect(f.outline()).toEqual(["kind", "steps", "budget", "done"]));
});

it("shows only what is filled, or none, of what the arrangement leaves", async () => {
  const f = await mount(byKind, { item: { values: { kind: "idea", budget: 3 } } });
  const choose = (view: "all" | "filled" | "hidden") => act(async () => f.model.setRowPropertiesView(selection, "item", "w", view));
  await f.set("item", { budget: null });
  await f.open("item");
  await choose("filled");
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", line(2)]));
  await f.press(f.all().find(({ kind, text }) => kind === "Pressable" && text === tIn("en", "mobileDatabase.showAllHere")));
  expect(f.outline()).toEqual(["# Plan", "kind", "budget", line(2)]);
  await choose("hidden");
  await f.until(() => expect(f.outline()).toEqual([]));
});

it("leaves out what has another place on the page, for the parts that take link columns out", () => {
  const input = { document: byKind, folds: {}, properties: columns.slice(1), values: { kind: "idea" }, view: "all" as const };
  const { sections, hidden, leftOut } = rowSections({ ...input, elsewhere: (id) => id === "budget" || id === "steps" });
  expect([sections.map(({ key, properties }) => [key, ...properties.map(({ id }) => id)]), hidden.map(({ id }) => id), leftOut]).toEqual([
    [["Plan", "kind"]],
    ["done"],
    0,
  ]);
});

it("leaves link columns to the section “Links”, wherever an arrangement has them", async () => {
  const links = (["blockedBy", "blocks"] as const).map((role) =>
    property(role, "relation", role, { databaseId: selection.databaseId, role, twinPropertyId: role === "blocks" ? "blockedBy" : "blocks" }),
  );
  const placed = section("Plan", ["blockedBy", "kind", "steps", "budget", "done"]);
  const before = doc([placed, section("Old", ["blocks"], {}, "never")], { blockedBy: on("kind", "bug") });
  const saved = doc([section("Plan", ["kind", "steps", "budget", "done"])]);
  const f = await mount(before, { item: { values: { kind: "idea" } } }, [...columns, ...links]);
  await f.open("item");
  // Neither listed nor counted as hidden.
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "steps", "budget", "done"]));
  await f.arrange(saved, 2);
  await f.until(() => expect(f.outline()).toEqual(["# Plan", "kind", "steps", "budget", "done"]));
});

it("says beside a value that the row's project doesn't offer it, at once when the project changes", async () => {
  const when = (...isAnyOf: string[]) => on("kind", ...isAnyOf);
  const stage = property("stage", "select", "Stage", { options: [{ ...options[0]!, id: "fix", name: "Fix", when: when("bug") }] });
  const kind = property("kind", "select", "Kind", { options });
  const f = await mount(undefined, { item: { values: { kind: "bug", stage: "fix" } } }, [property("name", "title"), kind, stage]);
  await f.open("item");
  const marks = () => f.all().filter(({ kind, text }) => kind === "Text" && /not offered/.test(text));
  await f.until(() => expect(f.line("stage")).toBeDefined());
  expect(marks()).toEqual([]);
  await f.set("item", { kind: "idea" });
  await f.until(() => expect(marks().map(({ text }) => text)).toEqual(["not offered for idea"]));
  expect(f.line("stage")!.props.value).toBe("fix");
});

it("shows the sections of all tabs one after the other, each tab under its name", () => {
  const columns = ["one", "two", "three", "four"].map((id) => property(id, "text"));
  const plain = (id: string, kind = id) => ({ id, kind, title: "", folded: false });
  const document = presentationDocumentSchema.parse({
    format: 1,
    layouts: [
      {
        id: "l",
        name: "",
        tabs: [
          { id: "a", name: "Report", main: [section("Steps", ["one"]), plain("text")], side: [] },
          { id: "b", name: "Discussion", main: [plain("comments")], side: [] },
          { id: "c", name: "", main: [section("Plan", ["two"])], side: [section("When", ["three"])] },
        ],
      },
    ],
    properties: {},
  });
  const shown = (from: PresentationDocument) =>
    rowSections({ document: from, folds: {}, properties: columns, values: {}, view: "all" }).sections.map(({ title, tab, properties }) => [
      tab ? tab.name || tab.number : null,
      title,
      properties.map(({ id }) => id).join(),
    ]);
  // Nothing is said of a tab without properties: this page has its comments and links elsewhere.
  expect(shown(document)).toEqual([
    ["Report", "Steps", "one"],
    [3, "Plan", "two"],
    [null, "When", "three"],
    [null, "", "four"],
  ]);
  const [first, , last] = document.layouts[0]!.tabs;
  const one = { ...document, layouts: [{ ...document.layouts[0]!, tabs: [{ ...first!, main: [...first!.main, ...last!.main] }] }] };
  expect(shown(one).map(([tab]) => tab)).toEqual([null, null, null]);
});

it("shows the layout of the item's type, and the other one at once when the type changes", () => {
  const columns = [property("kind", "select"), property("one", "text"), property("two", "text")];
  const layout = (id: string, main: object[], when?: object) => ({
    id,
    name: "",
    ...(when && { when }),
    tabs: [{ id: `${id}-tab`, name: "", main, side: [] }],
  });
  const view = { id: "v", kind: "view", title: "Items", folded: false, databaseId: "d", viewId: "v" };
  const plugin = { id: "p", kind: "plugin", title: "", folded: false, pluginId: "calls", name: "calls", fallback: "Calls" };
  const document = presentationDocumentSchema.parse({
    format: 1,
    layouts: [
      layout("rest", [section("Plan", ["two", "one"])]),
      layout("old", [section("Former", ["one"])], { propertyId: "gone", isAnyOf: ["bug"] }),
      layout("bug", [view, section("Report", ["one"]), plugin], { propertyId: "kind", isAnyOf: ["bug"] }),
    ],
    properties: {},
  });
  const shown = (kind: string | null) =>
    rowSections({ document, folds: {}, properties: columns, values: { kind }, view: "all" }).sections.map(({ title, properties }) => [
      title,
      properties.map(({ id }) => id).join(),
    ]);
  // The items of a view and what a plugin shows leave no trace here.
  expect(shown("bug")).toEqual([
    ["Report", "one"],
    ["", "kind,two"],
  ]);
  for (const other of ["idea", null])
    expect(shown(other)).toEqual([
      ["Plan", "two,one"],
      ["", "kind"],
    ]);
});
