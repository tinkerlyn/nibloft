import { Children, isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { TableView } from "../../src/database/table/TableView";
import { ListView } from "../../src/database/list/ListView";
import { DatabaseRowPage } from "../../src/database/DatabaseRowPage";
import type { GridKey } from "../../src/database/table/keyboard";
import { databaseRowParent } from "../../src/shell/state";
import { tIn } from "../../src/reuse/i18n";
import { property, row } from "../database/fixture";

const { hooks, plugins, useDatabaseRow } = vi.hoisted(() => ({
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
  useLayoutEffect: () => undefined,
  useEffect: () => undefined,
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Animated: { Value: class {}, ScrollView: "AnimatedScrollView", View: "AnimatedView", event: vi.fn() },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Text: "Text",
  View: "View",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "light", locale: "en", t: (key: Parameters<typeof tIn>[1]) => tIn("en", key) }),
}));
vi.mock("../../src/database/table/DatabaseKeys", () => ({ DatabaseKeys: "DatabaseKeys" }));
vi.mock("../../modules/popover", () => ({ NativeCheckbox: "Checkbox", NativePopoverAnchor: "PopoverAnchor", NativeMenuButton: "MenuButton" }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: "Symbol" }));
vi.mock("../../src/sync/native", () => ({ nativePageId: () => "page-id" }));
vi.mock("../../src/database/table/RecyclingRows", () => ({ RecyclingRows: "RecyclingRows" }));
vi.mock("../../src/database/cells", () => ({ Cell: "Cell", CellEditor: "CellEditor" }));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: plugins }));
vi.mock("../../src/database/useDatabase", () => ({ useDatabase: () => ({ model: {} }), useDatabaseRow }));
vi.mock("../../src/document/read/DocumentReader", () => ({ DocumentReader: "DocumentReader" }));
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
  info: { schema: { properties: [title, rating] }, canEditCells: true, rollupTargets: {}, summaries: {} },
  rowActions: { canEdit: () => true, commit },
};

beforeEach(() => {
  hooks.values = [];
  hooks.next = 0;
  hooks.refs = [];
  hooks.nextRef = 0;
  plugins.mockReturnValue(catalog(true));
  commit.mockClear();
});

function grid(input = props) {
  hooks.next = hooks.nextRef = 0;
  return TableView(input as never);
}

function press(key: GridKey, input = props) {
  grid(input).props.onGridKey({ nativeEvent: { key } });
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

function find(element: ReactNode, type: string): Record<string, unknown> | undefined {
  if (!isValidElement<{ children?: ReactNode }>(element)) return;
  if (element.type === type) return element.props;
  for (const child of Children.toArray(element.props.children)) {
    const match = find(child, type);
    if (match) return match;
  }
}

it("opens an advanced editor from the grid and shares navigation, Escape, and Tab with rating cells", async () => {
  const date = property("date", "date", "Observed");
  const input = { ...props, info: { ...props.info, schema: { properties: [title, rating, date] } } };
  const renderFirst = () => {
    const render = find(grid(input), "RecyclingRows")!.render as (index: number, slot: unknown, item: unknown) => ReactNode;
    return <>{render(0, source.slotAt(0), rows.get(0))}</>;
  };
  const active = () => find(renderFirst(), "CellEditor");
  const submit = vi.fn(async () => true);
  const cancel = vi.fn();
  for (const key of ["right", "right", "right", "return"] as const) press(key, input);
  expect(active()?.prop).toBe(date);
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
  const full = DatabaseRowPage({ databaseId: "database", rowId: "b", canEdit: true } as never).props;
  const children = Children.toArray(full.children);
  const ratingIndex = children.findIndex((child) => find(child, "Cell")?.prop === rating);
  expect(ratingIndex).toBeGreaterThan(-1);
  expect(find(children[ratingIndex], "Cell")).toMatchObject({ value: "5", writeReason: undefined, commit: expect.any(Function) });
  expect(find(children.at(-1), "PluginPage")).toMatchObject({ type: "partner_calendar", pageId: "b" });
});

function renderRow(pageType?: string) {
  const record = records[1]!;
  useDatabaseRow.mockReturnValue({
    window: { rows: [{ ...record, row: { ...record.row, pageType } }], info: props.info, related: {}, people: {} },
  });
  const pages = new Map([["child", { title: "Document hub" }]]);
  const renderSurface = vi.fn(() => pageType);
  const view = DatabaseRowPage({ databaseId: "database", rowId: "b", canEdit: true, pages, offline: true, renderSurface } as never);
  return { children: Children.toArray(view.props.children), pages, renderSurface };
}

it.each(["document", undefined])("shows the shared reader after the properties of a %s row", (type) => {
  const { children, pages, renderSurface } = renderRow(type);
  expect(find(children.at(-2), "Cell")?.prop).toBe(rating);
  const reader = find(children.at(-1), "DocumentReader");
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
  expect(renderSurface).toHaveBeenCalledExactlyOnceWith("b", type);
  expect(children[1]).toBe(type);
});

it("distinguishes a refused row creation from a missing row or a failure on another row", () => {
  useDatabaseRow.mockReturnValue({ window: { rows: [] } });
  const held = [{ command: { type: "row.create", payload: { databaseId: "database", id: "b", pageType: "notebook" } } }];
  const message = (rowId: string) => DatabaseRowPage({ databaseId: "database", rowId, held } as never).props.children;
  expect(message("b")).toContain("This row could not be created");
  expect(message("b")).toContain("Changes not sent");
  expect(message("other")).toBe(tIn("en", "mobileSidebar.accessLost"));
});
