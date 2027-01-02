import { Children, isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { PageAction, PageMenu } from "../../src/design/PageAction";
import { HoldLive } from "../../src/database/HoldLive";
import { TableView } from "../../src/database/table/TableView";
import { ListView } from "../../src/database/list/ListView";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import { ItemPage } from "../../src/database/page/ItemPage";
import type { GridKey } from "../../src/database/table/keyboard";
import { databaseRowParent } from "../../src/shell/state";
import { tIn } from "../../src/reuse/i18n";
import { property, row } from "../database/fixture";

const { hooks, plugins, useDatabaseRow, setRowPropertiesView } = vi.hoisted(() => ({
  setRowPropertiesView: vi.fn(async () => {}),
  hooks: { values: [] as unknown[], refs: [] as { current: unknown }[], next: 0, nextRef: 0 },
  plugins: vi.fn(),
  useDatabaseRow: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useRef: (value: unknown) => (hooks.refs[hooks.nextRef++] ??= { current: value }),
  useState: (initial: unknown) => {
    const index = hooks.next++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === "function" ? initial() : initial;
    return [hooks.values[index], (next: unknown) => (hooks.values[index] = typeof next === "function" ? next(hooks.values[index]) : next)];
  },
  useMemo: (get: () => unknown) => get(),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useLayoutEffect: () => undefined,
  useContext: (context: { _currentValue: unknown }) => context._currentValue,
  useEffect: () => undefined,
}));
vi.mock("react-native", () => ({
  useWindowDimensions: () => ({ fontScale: 3.571 }),
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Animated: { Value: class {}, ScrollView: "AnimatedScrollView", View: "AnimatedView", event: vi.fn() },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  Keyboard: { addListener: () => ({ remove() {} }), dismiss() {} },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
}));
vi.mock("../../src/discussion/DiscussionPanel", () => ({ DiscussionPanel: "Discussion" }));
vi.mock("../../src/database/ProjectionAction", () => ({
  ProjectionAction: "ProjectionAction",
  ProjectionStatus: "ProjectionStatus",
  useProjection: () => ({ message: "common.loading" }),
}));
vi.mock("../../src/database/page/BacklinksSection", () => ({ BacklinksSection: "Backlinks" }));
vi.mock("../../src/pageLinks/host", () => ({ useLinks: () => undefined }));
vi.mock("../../src/database/page/ViewSection", () => ({ ViewSection: "ShownView" }));
vi.mock("../../src/database/page/FilesSection", () => ({ FilesSection: "Files" }));
vi.mock("../../src/database/files/useFileCells", () => ({ usePageFilesSupported: () => false }));
vi.mock("../../src/database/page/ItemCover", () => ({ ItemCover: "Cover" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", locale: "en", t: (key: Parameters<typeof tIn>[1]) => tIn("en", key) }),
}));
vi.mock("../../src/database/table/DatabaseKeys", () => ({ DatabaseKeys: "DatabaseKeys" }));
vi.mock("../../modules/popover", () => ({ NativeCheckbox: "Checkbox", NativePopoverAnchor: "PopoverAnchor", NativeMenuButton: "MenuButton" }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: "Symbol", NativeDiscussionViewport: "Viewport" }));
vi.mock("../../src/shell/GutterFrame", () => ({ usePageInset: () => 0, usePageInsetStyle: () => undefined, GutterBleed: "Bleed" }));
vi.mock("../../src/sync/native", () => ({ nativePageId: () => "page-id" }));
vi.mock("../../src/database/table/RecyclingRows", () => ({ RecyclingRows: "RecyclingRows" }));
// Dragging rows has its own tests: test/database/order-by-hand.test.ts.
vi.mock("../../src/database/drag/useRowDrag", () => ({ useRowDrag: () => ({ handlers: {}, grip: () => null, overlay: null, dragging: false }) }));
vi.mock("../../src/database/cells", () => ({ Cell: "Cell", CellEditor: "CellEditor" }));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: plugins }));
vi.mock("../../src/database/useDatabase", () => ({
  useDatabase: () => ({ model: { setRowPropertiesView, supportsPropertyCommands: () => false, cellDraft: () => undefined, activity: { supported: () => false } } }),
  useDatabaseRow,
}));
vi.mock("../../src/document/read/DocumentReader", () => ({ DocumentReader: "DocumentReader", useDocumentEditable: () => false, rowFrame: () => undefined }));
vi.mock("../../src/plugins/fallback/PluginPage", () => ({ PluginPage: "PluginPage" }));

const title = property("title", "title", "Name");
const rating = property("stars", "plugin", "Rating", { plugin: { id: "rating", type: "stars" } });
const catalog = (enabled: boolean) => [{ id: "rating", name: "Rating", enabled, blocks: [] }];
const viewRow = (id: string, value: string | null, marks = {}) => ({ row: row(id, null, { stars: value }).row, marks, depth: 0, childCount: 0 });
const records = [viewRow("a", null, { stars: "rollup" }), viewRow("b", "5"), viewRow("c", "3")];
const rows = new Map(records.map((row, i) => [i, { row, people: {}, related: {} }]));
const commit = vi.fn(async () => {});
const source = { count: 3, slotAt: (slot: number) => ({ kind: "row", id: records[slot]?.row.id }) };
const props = {
  source,
  rows,
  scale: 1,
  range: { start: 0, end: 3 },
  info: { schema: { role: "editor", properties: [title, rating] }, canEditCells: true, groups: [], rollupTargets: {}, summaries: {} },
  rowActions: { canEdit: () => true, commit },
};

beforeEach(() => {
  hooks.values = [];
  hooks.next = 0;
  hooks.refs = [];
  hooks.nextRef = 0;
  plugins.mockReturnValue(catalog(true));
  commit.mockClear();
  setRowPropertiesView.mockClear();
});

function grid(input = props) {
  hooks.next = hooks.nextRef = 0;
  return TableView(input as never);
}

function press(key: GridKey, input = props) {
  (find(grid(input), "DatabaseKeys")!.onGridKey as (event: unknown) => void)({ nativeEvent: { key } });
}

it("moves vertically in the rating column at both endpoints and steps only in Return adjustment mode", () => {
  press("right"); // Select the first title cell.
  press("right"); // Move to the first rating.
  press("down"); // Move from empty/zero to the second row, at five.
  press("down"); // Move from five to the third row.
  expect(commit).not.toHaveBeenCalled();
  press("return");
  press("up");
  expect(commit).toHaveBeenNthCalledWith(1, "c", rating, "4", "3");
  press("return"); // Leave adjustment while retaining the selected cell.
  press("up");
  press("return");
  press("left");
  expect(commit).toHaveBeenNthCalledWith(2, "b", rating, "4", "5");
  press("escape"); // Leave adjustment while retaining the selected cell.
  press("down");
  press("return");
  press("down");
  expect(commit).toHaveBeenNthCalledWith(3, "c", rating, "2", "3");
});

it("leaves adjustment and resumes arrows when the plugin is disabled", () => {
  for (const key of ["right", "right", "down", "return"] as const) press(key);
  plugins.mockReturnValue(catalog(false));
  press("down");
  expect(commit).not.toHaveBeenCalled();
  plugins.mockReturnValue(catalog(true));
  press("return");
  press("up");
  expect(commit).toHaveBeenCalledExactlyOnceWith("c", rating, "4", "3");
});

function find(element: ReactNode, type: string | typeof PageMenu | typeof PageAction | typeof HoldLive): Record<string, unknown> | undefined {
  if (!isValidElement<{ children?: ReactNode }>(element)) return;
  if (element.type === type) return element.props;
  for (const child of Children.toArray(element.props.children)) {
    const match = find(child, type);
    if (match) return match;
  }
}

it.each([TableView, ListView])("keeps the row overflow and long-press menu in sync in %s", (renderer) => {
  const open = vi.fn();
  const inspect = vi.fn();
  const createBelow = vi.fn();
  const input = {
    ...props,
    info: { ...props.info, canEditCells: false },
    rowActions: { ...props.rowActions, open, inspect, createBelow },
  };
  const render = find(renderer(input as never), "RecyclingRows")!.render as (index: number, slot: unknown, item: unknown) => ReactNode;
  const row = <>{render(0, source.slotAt(0), rows.get(0))}</>;
  const context = find(row, "PopoverAnchor")!;
  const button = find(row, PageMenu)!;
  expect(button).toMatchObject({ symbol: "ellipsis", menu: context.menu, label: expect.stringContaining(tIn("en", "mobileDatabase.rowActions")) });
  expect(JSON.parse(String(button.menu))).toContainEqual(
    expect.objectContaining({ id: "below", disabled: true, subtitle: tIn("en", "mobileDatabase.readOnly") }),
  );
  const pick = button.onPick as (id: string) => void;
  pick("open");
  pick("below");
  (context.onMenuAction as (event: unknown) => void)({ nativeEvent: { id: "inspect" } });
  expect(open).toHaveBeenCalledExactlyOnceWith("a");
  expect(inspect).toHaveBeenCalledExactlyOnceWith("a");
  expect(createBelow).not.toHaveBeenCalled();
});

it("opens the editor for a column from its header, where columns can be edited", () => {
  const editColumn = vi.fn();
  const header = (input: object) => {
    hooks.values[0] = 800; // Wide enough for both columns.
    const found: Record<string, unknown>[] = [];
    const walk = (node: ReactNode) => {
      if (!isValidElement<{ children?: ReactNode; accessibilityLabel?: string }>(node) || (node.type as unknown) === "RecyclingRows") return;
      if (node.type === "Pressable") found.push(node.props as Record<string, unknown>);
      for (const child of Children.toArray(node.props.children)) walk(child);
    };
    walk(grid(input as never));
    return found;
  };
  expect(header(props)).toEqual([]);
  const buttons = header({ ...props, editColumn });
  expect(buttons.map(({ accessibilityLabel, accessibilityRole }) => [accessibilityLabel, accessibilityRole])).toEqual([
    ["Name", "button"],
    ["Rating", "button"],
  ]);
  (buttons[1]!.onPress as () => void)();
  expect(editColumn).toHaveBeenCalledExactlyOnceWith("stars");
});

it("opens an advanced editor from the grid and shares navigation, Escape, and Tab with rating cells", async () => {
  const date = property("date", "date", "Observed");
  const input = { ...props, info: { ...props.info, schema: { role: "editor", properties: [title, rating, date] } } };
  const renderFirst = () => {
    const render = find(grid(input), "RecyclingRows")!.render as (index: number, slot: unknown, item: unknown) => ReactNode;
    return <>{render(0, source.slotAt(0), rows.get(0))}</>;
  };
  const active = () => find(renderFirst(), "CellEditor");
  const submit = vi.fn(async () => true);
  const cancel = vi.fn();
  for (const key of ["right", "right", "right"] as const) press(key, input);
  expect(find(renderFirst(), HoldLive)).toBeUndefined();
  press("return", input);
  expect(active()?.prop).toBe(date);
  // The row could move away under the editor.
  expect(find(renderFirst(), HoldLive)).toBeDefined();
  const bind = () => {
    (active()!.editorRef as { current: unknown }).current = { submit, cancel };
  };
  bind();
  press("left", input);
  expect(active()?.prop).toBe(date);
  expect(submit).not.toHaveBeenCalled();
  press("escape", input);
  expect(cancel).toHaveBeenCalledOnce();
  expect(active()).toBeUndefined();
  press("return", input);
  bind();
  press("backtab", input);
  await Promise.resolve();
  expect(submit).toHaveBeenCalledOnce();
  expect(active()).toBeUndefined();
  press("return", input); // Back in the first rating column, which is marked.
  expect(active()).toBeUndefined();
  press("down", input);
  press("return", input); // The next row has an editable rating.
  press("left", input);
  expect(commit).toHaveBeenCalledExactlyOnceWith("b", rating, "4", "5");
});

it("holds back what others change while a cell of the list is edited", () => {
  const date = property("date", "date", "Observed");
  const dated = { ...rows.get(1)!, row: { ...records[1]!, row: { ...records[1]!.row, values: { stars: "5", date: "2026-04-01" } } } };
  const input = { ...props, info: { ...props.info, schema: { role: "editor", properties: [title, rating, date] } } };
  const line = () => {
    hooks.next = hooks.nextRef = 0;
    const render = find(ListView(input as never), "RecyclingRows")!.render as (index: number, slot: unknown, item: unknown) => ReactNode;
    return <>{render(1, source.slotAt(1), dated)}</>;
  };
  /** The elements that a component of the list draws, where it is one of the list's own. */
  const editors = (node: ReactNode): ReactNode[] => {
    if (!isValidElement<{ children?: ReactNode; done?: () => void }>(node)) return [];
    if (node.props.done && typeof node.type === "function") return [(node.type as (props: object) => ReactNode)(node.props)];
    return Children.toArray(node.props.children).flatMap(editors);
  };
  expect(editors(line())).toEqual([]);
  const cells: Record<string, any>[] = [];
  const walk = (node: ReactNode) => {
    if (!isValidElement<{ children?: ReactNode }>(node)) return;
    if ((node.type as unknown) === "Cell") cells.push(node.props);
    Children.toArray(node.props.children).forEach(walk);
  };
  walk(line());
  cells.find(({ prop }) => prop === date)!.onEdit();
  const [editor] = editors(line());
  expect(find(editor, "CellEditor")?.prop).toBe(date);
  expect(find(editor, HoldLive)).toBeDefined();
});

it("lists a plugin property only for a row with a value, including when the empty cell has a projection mark", () => {
  const view = ListView(props as never);
  const recycler = find(view, "RecyclingRows")!;
  const render = recycler.render as (index: number, slot: unknown, item: unknown) => ReactNode;
  expect(find(render(0, source.slotAt(0), rows.get(0)), "Cell")).toBeUndefined();
  expect(find(render(1, source.slotAt(1), rows.get(1)), "Cell")?.value).toBe("5");
});

it("routes a plugin-type row to its database and renders editable properties before the web placeholder", () => {
  const page = { kind: "row" as const, parentId: "database", pageType: "partner_calendar" };
  expect(databaseRowParent({ type: "page", id: "b" }, page)).toBe("database");
  expect(databaseRowParent({ type: "page", id: "b", databaseId: "database" })).toBe("database");
  expect(databaseRowParent({ type: "page", id: "standalone" }, { kind: "page", parentId: "chapter" })).toBeUndefined();
  const record = records[1]!;
  useDatabaseRow.mockReturnValue({
    window: {
      rows: [{ ...record, row: { ...record.row, pageType: page.pageType } }],
      info: props.info,
      related: {},
      people: {},
    },
  });
  const drawn = parts(itemPage({ databaseId: "database", rowId: "b", canEdit: true }));
  expect(drawn.map(({ kind }) => kind)).toEqual(["Cell", "PluginPage"]);
  expect(drawn[0]).toMatchObject({ prop: rating, value: "5", writeReason: undefined, commit: expect.any(Function) });
  expect(drawn[1]).toMatchObject({ type: "partner_calendar", pageId: "b" });
});

/** The full page of a row, with the page around its sections drawn too: `ItemPage` is a component of its own. */
function itemPage(props: object) {
  hooks.next = hooks.nextRef = 0;
  const page = DatabaseRowPage(props as never);
  // Around it is only what its sections ask where they stand.
  return page.type === ItemPage ? ItemPage(page.props).props.children : page;
}
/** What it shows of the row, in its order. */
function parts(node: ReactNode): (Record<string, any> & { kind: string })[] {
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  if (["Cell", "PluginPage", "DocumentReader"].includes(node.type as string)) return [{ ...node.props, kind: node.type as string }];
  return Children.toArray(node.props.children).flatMap(parts);
}

function renderRow(pageType?: string) {
  const record = records[1]!;
  useDatabaseRow.mockReturnValue({
    window: {
      rows: [{ ...record, row: { ...record.row, pageType } }],
      info: props.info,
      related: {},
      people: {},
      rowOrigin: { individual: false, databaseCached: true, databaseHasRow: true },
    },
  });
  const pages = new Map([["child", { title: "Document hub" }]]);
  const renderSurface = vi.fn(() => pageType);
  const view = itemPage({ databaseId: "database", rowId: "b", canEdit: true, pages, offline: true, renderSurface });
  return { view, children: Children.toArray(view.props.children).filter((child) => !find(child, "Viewport")), pages, renderSurface };
}

it.each(["document", undefined])("shows the shared reader after the properties of a %s row", (type) => {
  const { view, pages, renderSurface } = renderRow(type);
  const [cell, reader] = parts(view);
  expect(cell?.prop).toBe(rating);
  expect(reader?.pageId).toBe("b");
  expect(reader?.pages).toBe(pages);
  expect(reader?.otherwise).toBeTruthy();
  expect(renderSurface).not.toHaveBeenCalled();
});

it.each(["notebook", "whiteboard", "file"])("keeps the %s body below the independently scrollable properties", (type) => {
  const { children, renderSurface } = renderRow(type);
  expect(children).toHaveLength(2);
  expect(find(children[0], "ScrollView")).toBeDefined();
  expect(find(children[0], "Cell")).toBeDefined();
  expect(find(children[0], "DocumentReader")).toBeUndefined();
  expect(renderSurface).toHaveBeenCalledExactlyOnceWith("b", type, true);
  expect((children[1] as { props: { children: unknown } }).props.children).toBe(type);
});

it("distinguishes a refused row creation from a missing row or a failure on another row", () => {
  useDatabaseRow.mockReturnValue({ window: { rows: [] } });
  const held = [{ command: { type: "row.create", payload: { databaseId: "database", id: "b", pageType: "notebook" } } }];
  const render = (rowId: string) => DatabaseRowPage({ databaseId: "database", rowId, held } as never);
  const message = (rowId: string) => find(render(rowId), "Text")?.children;
  expect(message("b")).toContain("This row could not be created");
  expect(message("b")).toContain("Changes not sent");
  expect(message("other")).toBe(tIn("en", "mobileSidebar.accessLost"));
});

function propertiesPage(view: "all" | "filled" | "hidden", canChange = true, canEdit = true, openFull?: () => void) {
  const properties = [
    title,
    property("note", "text"),
    property("checked", "checkbox"),
    property("links", "relation"),
    property("amount", "number"),
    property("empty", "formula"),
    property("failed", "formula"),
    property("list", "rollup"),
    property("count", "rollup"),
    property("run", "button"),
    rating,
  ];
  const record = row("b", null, {
    note: "",
    checked: false,
    links: [],
    amount: 0,
    empty: { kind: "boolean", value: false },
    failed: { kind: "error", value: "Oops" },
    list: { kind: "list", values: [null, ""] },
    count: { kind: "count", value: 0 },
    stars: "3",
  });
  useDatabaseRow.mockReturnValue({
    window: {
      rows: [{ row: record.row, marks: {} }],
      info: { ...props.info, schema: { role: "editor", properties } },
      people: {},
      related: {},
      rowOrigin: { individual: false, databaseCached: true, databaseHasRow: true },
      rowProperties: { view, canChange, workspaceId: "space" },
    },
  });
  const page = itemPage({ databaseId: "db", rowId: "b", canEdit, offline: true, openFull });
  const fields = parts(page).flatMap(({ kind, prop }) => (kind === "Cell" ? [prop.id as string] : []));
  return { page, fields };
}

it("filters the opened row's values like web, keeps zeroes, errors and actions, and never repeats the title", () => {
  expect(propertiesPage("filled").fields).toEqual(["amount", "failed", "count", "run", "stars"]);
  expect(propertiesPage("all").fields).toEqual(["note", "checked", "links", "amount", "empty", "failed", "list", "count", "run", "stars"]);
  const hidden = propertiesPage("hidden");
  expect(hidden.fields).toEqual([]);
  expect(find(hidden.page, "ScrollView")!.contentContainerStyle).toMatchObject({ width: "100%", minWidth: 0 });
  expect(find(hidden.page, "DocumentReader")?.pageId).toBe("b");
});

it("reveals hidden fields for editing without changing the saved mode, and preserves a live editor when hiding", () => {
  // The button that opens them, and not the title.
  const reveal = (node: ReactNode): (() => void) | undefined => {
    if (!isValidElement<{ children?: ReactNode; accessibilityState?: object; onPress?: () => void }>(node)) return;
    if (node.props.accessibilityState && node.props.onPress) return node.props.onPress;
    for (const child of Children.toArray(node.props.children)) {
      const press = reveal(child);
      if (press) return press;
    }
  };
  reveal(propertiesPage("hidden").page)!();
  const expanded = propertiesPage("hidden");
  expect(expanded.fields).toContain("note");
  (find(expanded.page, "Cell")!.onEdit as () => void)();
  expect(setRowPropertiesView).not.toHaveBeenCalled();
  reveal(expanded.page)!();
  const collapsed = propertiesPage("hidden");
  expect(collapsed.fields).toEqual([]);
  expect(find(collapsed.page, "CellEditor")?.prop).toMatchObject({ id: "note" });
  expect(setRowPropertiesView).not.toHaveBeenCalled();
});

it("edits the heading even with all property rows hidden", () => {
  const { page } = propertiesPage("hidden");
  (find(page, "Pressable")!.onPress as () => void)();
  expect(find(propertiesPage("hidden").page, "CellEditor")?.prop).toBe(title);
});

it("can undo hide on a locked row and leaves read-only rows without a settings menu or cell edits", () => {
  const { page } = propertiesPage("hidden", true, false);
  const menu = find(page, "MenuButton")!;
  expect(JSON.parse(menu.menu as string)).toMatchObject([
    { id: "all", title: "Show all" },
    { id: "filled", title: "Hide empty" },
    { id: "hidden", title: "Hide all", symbol: "checkmark" },
  ]);
  (menu.onMenuAction as (event: { nativeEvent: { id: string } }) => void)({ nativeEvent: { id: "all" } });
  expect(setRowPropertiesView).toHaveBeenCalledExactlyOnceWith({ databaseId: "db" }, "b", "space", "all");
  const readOnly = propertiesPage("hidden", false, false);
  expect(find(readOnly.page, "MenuButton")).toBeUndefined();
  (find(readOnly.page, "Pressable")!.onPress as () => void)();
  expect(find(propertiesPage("hidden", false, false).page, "Cell")).toMatchObject({ onEdit: undefined, reason: "mobileDatabase.readOnly" });
});

it("keeps the row preview properties and Open full action at accessibility sizes", () => {
  useDatabaseRow.mockReturnValue({ window: { rows: [records[1]], info: props.info, related: {}, people: {} } });
  const openFull = vi.fn();
  const preview = DatabaseRowPage({ databaseId: "database", rowId: "b", canEdit: false, openFull } as never);
  const fields = Children.toArray(preview.props.children).filter((node) => find(node, "Cell"));
  const field = fields.find((node) => find(node, "Cell")?.prop === rating)!;
  expect(find(field, "View")?.style).toContainEqual(expect.objectContaining({ flexDirection: "column" }));
  expect(find(field, "Cell")?.onEdit).toBeUndefined();
  expect(find(preview, "DocumentReader")).toBeUndefined();
  (find(preview, PageAction)!.onPress as () => void)();
  expect(openFull).toHaveBeenCalledOnce();
});

it("reveals hidden properties in a large-text row preview without changing the saved mode or opening the document", () => {
  const openFull = vi.fn();
  const preview = () => propertiesPage("hidden", false, false, openFull);
  const hidden = preview();
  expect(hidden.fields).toEqual([]);
  expect(find(hidden.page, "MenuButton")).toBeUndefined();
  (find(hidden.page, "Pressable")!.onPress as () => void)();
  const revealed = preview();
  expect(revealed.fields).toContain("note");
  expect(revealed.fields).not.toContain("title");
  const field = Children.toArray(revealed.page.props.children).find((node) => find(node, "Cell"));
  expect(find(field, "View")?.style).toContainEqual(expect.objectContaining({ flexDirection: "column" }));
  expect(find(revealed.page, "DocumentReader")).toBeUndefined();
  expect(setRowPropertiesView).not.toHaveBeenCalled();
  (find(revealed.page, PageAction)!.onPress as () => void)();
  expect(openFull).toHaveBeenCalledOnce();
});
