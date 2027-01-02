// Rows selected in a table, a list and on a board, over the page as it is drawn: what a tap and two fingers select, what the bar
// offers, and what is changed.
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabasePage } from "../../src/database/DatabasePage";
import type { DatabaseTransport } from "../../src/database/model";
import { liveTiming } from "../../src/database/model/live";
import type { MobileDatabaseFrame, ViewConfig } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow, opened, property, row, selection } from "./fixture";
import { nativeRoot, type Element } from "./native-tree";

vi.setConfig({ testTimeout: 30_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const ui = vi.hoisted(() => ({ open: vi.fn(), alert: vi.fn(), say: vi.fn() }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  const { createElement, Fragment, useImperativeHandle, useLayoutEffect } = await import("react");
  class Value {
    setValue() {}
    interpolate = () => 0;
    getTranslateTransform = () => [];
  }
  const size = { width: 1000, height: 800 };
  const laidOut = (kind: string) => {
    const Native = native(kind) as never;
    return function LaidOut({ ref, ...props }: Record<string, any>) {
      useImperativeHandle(typeof ref === "function" ? undefined : ref, () => ({ scrollTo() {}, measure() {} }));
      useLayoutEffect(() => void props.onLayout?.({ nativeEvent: { layout: size } }), []);
      return createElement(Native, props as never);
    };
  };
  const list = (kind: string) => {
    const List = native(kind) as never;
    return function Items({ data, getItem, getItemCount, renderItem, keyExtractor, ListFooterComponent, ref: _ref, ...props }: Record<string, any>) {
      const items: unknown[] = getItem ? Array.from({ length: getItemCount(data) }, (_, index) => getItem(data, index)) : data;
      const drawn = items.map((item, index) => createElement(Fragment, { key: keyExtractor(item, index) }, renderItem({ item, index })));
      return createElement(List, props as never, drawn, ListFooterComponent);
    };
  };
  const View = laidOut("View");
  const ScrollView = laidOut("ScrollView");
  return {
    AccessibilityInfo: { announceForAccessibility: ui.say },
    ActionSheetIOS: {},
    Alert: { alert: ui.alert },
    Animated: { Value, ValueXY: Value, View: native("Animated"), ScrollView, event: () => () => undefined },
    AppState: { addEventListener: () => ({ remove() {} }) },
    FlatList: list("FlatList"),
    Modal: native("Modal"),
    Platform: { select: () => "Menlo" },
    Pressable: native("Pressable"),
    ScrollView,
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5, absoluteFill: {} },
    Switch: native("Switch"),
    Text: native("Text"),
    TextInput: native("TextInput"),
    useWindowDimensions: () => ({ ...size, fontScale: 1 }),
    View,
    VirtualizedList: list("VirtualizedList"),
  };
});
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null }));
vi.mock("../../modules/popover", async () => {
  const { native } = await import("./native-tree");
  return { NativeMenuButton: native("Menu"), NativePopoverAnchor: native("Popover"), NativeSegmented: () => null };
});
vi.mock("expo", async () => ({ requireNativeView: () => null }));
vi.mock("../../src/design/Sheet", async () => ({ Sheet: (await import("./native-tree")).native("Sheet") }));
vi.mock("../../src/design/feedback", () => ({ Toast: () => null }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  return {
    useAccountPreferences: () => ({ account: {} }),
    useAccountPresentation: () => ({ t: tIn.bind(null, "en"), locale: "en", scheme: "light", dateOrder: "dmy" }),
  };
});
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: ui.open, nativePageId: vi.fn() }));
vi.mock("../../src/shell/GutterFrame", () => ({ usePageInset: () => 0, usePageInsetStyle: () => undefined }));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../src/database/cells", async () => {
  const { native } = await import("./native-tree");
  const { createElement } = await import("react");
  return { Cell: ({ prop, value }: any) => (prop.type === "title" ? createElement(native("Text") as never, null, value) : null), CellEditor: () => null };
});
vi.mock("../../src/database/table/DatabaseKeys", async () => {
  const { native } = await import("./native-tree");
  const { createElement, useLayoutEffect } = await import("react");
  const Keys = native("Keys") as never;
  return {
    DatabaseKeys: ({ ref: _ref, ...props }: any) => {
      useLayoutEffect(() => props.onLayout({ nativeEvent: { layout: { width: 1000, height: 800 } } }), []);
      return createElement(Keys, props);
    },
  };
});
vi.mock("../../src/database/CopyNotice", () => ({ CopyNotice: () => null }));
vi.mock("../../src/database/ProjectionAction", () => ({ ProjectionAction: () => null }));
vi.mock("../../src/database/schema/PropertySettings", () => ({ canEditProperties: () => false, PropertySettings: () => null }));
vi.mock("../../src/database/view-config/ViewControls", () => ({ ViewControls: () => null }));
vi.mock("../../src/forms/admin/FormControls", () => ({ FormControls: () => null }));
vi.mock("../../src/database/gallery/GalleryPreview", () => ({ GalleryIcon: () => null }));
vi.mock("../../src/database/calendar/CalendarView", () => ({ CalendarView: () => null }));
vi.mock("../../src/database/timeline/TimelineView", () => ({ TimelineView: () => null }));
vi.mock("../../src/database/gallery/GalleryView", () => ({ GalleryView: () => null }));

const t = tIn.bind(null, "en");
const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
const option = (id: string, name = id) => ({ id, name, color: "gray" as const });
const columns = [
  property("title", "title", "Name"),
  property("status", "status", "Status", { options: [option("todo"), option("doing"), option("done")] }),
  property("team", "select", "Team", { options: [option("red"), option("blue")] }),
  property("note", "text", "Note"),
  property("size", "number", "Size"),
  property("labels", "multi_select", "Labels", { options: [option("l")] }),
  property("when", "created_time", "Made"),
];

const cleanup: (() => unknown)[] = [];
const { interval } = liveTiming;
beforeEach(() => void Object.assign(liveTiming, { interval: 60_000 }));
afterEach(async () => {
  Object.assign(liveTiming, { interval });
  for (const stop of cleanup.splice(0).reverse()) await stop();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

type Views = Record<string, { type?: string; config?: ViewConfig }>;
type Given = { transport?: object; schema?: object; rights?: (id: string) => object; canEdit?: (id: string) => boolean };
const rowsOf = (...teams: string[]) => Object.fromEntries(teams.map((team, at) => ["r" + at, { status: "todo", team }]));

async function open(views: Views, rows: Record<string, Record<string, unknown>>, given: Given = {}) {
  const ids = Object.keys(rows);
  const frames = [
    { type: "schema", ...selection, database: opened, properties: columns, role: "full", ...given.schema },
    ...Object.entries(views).map(([id, { type = "table", config = {} }], position) => ({ type: "view", view: { id, type, name: id, position, config } })),
    ...ids.map((id, at) => {
      const frame = row(id, ids[at - 1] ?? null, rows[id] as never) as { row: object };
      return { ...frame, row: { ...frame.row, ...given.rights?.(id) } };
    }),
  ] as MobileDatabaseFrame[];
  const projection = fakeProjection(frames);
  const catalog = [{ ...page(selection.databaseId), kind: "database" as const, role: "full" as const }];
  const transport = { ...projection.transport, supportsManyRows: () => true, ...given.transport } as DatabaseTransport;
  const d = await device(transport, undefined, { catalog, viewCommands: true });
  cleanup.push(d.close);
  expect(await follow(d.model)).toBe("current");
  ui.open.mockResolvedValue(d.model);
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 5));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  const tree = nativeRoot();
  cleanup.push(tree.unmount);
  const openRow = vi.fn();
  const send = vi.fn();
  const settle = () => act(() => new Promise((done) => setTimeout(done, 80)));
  const show = async (viewId = Object.keys(views)[0]!) => {
    await tree.render(
      <DatabasePage
        {...{ identity, ...selection, title: "Rows", online: false, weekStartsOn: 1, viewId, send, openRow }}
        selectView={vi.fn()}
        inspectRow={vi.fn()}
        canEditRow={given.canEdit ?? (() => true)}
      />,
    );
    await settle();
  };
  const all = () => tree.container.all();
  const named = (label: string) => all().find(({ kind, props }) => kind === "Pressable" && props.accessibilityLabel === label);
  const boxes = () => all().filter(({ props }) => props.accessibilityRole === "checkbox");
  const box = (title: string, at = 0) => boxes().filter(({ props }) => props.accessibilityLabel === t("table.selectRow", { title }))[at]!;
  const does = async (run: () => unknown) => {
    await act(async () => void run());
    await settle();
  };
  /** Fingers that come down one after the other, each on a row, and a tap of the first. */
  const tap = (...on: Element[]) =>
    does(() => {
      on.forEach((element, at) => element.parentNode!.props.onTouchStart({ nativeEvent: { touches: Array.from({ length: at + 1 }) } }));
      if (!on[0]!.props.disabled) on[0]!.props.onPress();
    });
  const menuOf = (label: string) => all().find(({ kind, props }) => kind === "Menu" && props.label === label);
  const offered = () =>
    all().flatMap(({ kind, props }) => (kind === "Menu" ? (JSON.parse(props.menu as string) as { id: string; title: string }[]).filter(({ id }) => id === "select") : []));
  return {
    d, show, all, named, box, boxes, tap, does, openRow, send, menuOf, offered,
    start: () => does(() => all().find(({ kind, props }) => kind === "Menu" && (props.menu as string).includes('"select"'))!.props.onMenuAction({ nativeEvent: { id: "select" } })),
    press: (label: string) => does(() => named(label)!.props.onPress()),
    /** The names of the rows with a check mark. */
    checked: () => [...new Set(boxes().flatMap(({ props }) => (props.accessibilityState.checked ? [(props.accessibilityLabel as string).replace("Select ", "")] : [])))],
    sheet: () => all().find(({ kind }) => kind === "Sheet"),
    says: (text: string) => all().some((element) => element.kind === "Text" && element.text === text),
    queue: async () => (await d.replica.read<{ command: string }>("SELECT command FROM sync_outbox ORDER BY sequence")).map(({ command }) => JSON.parse(command)),
  };
}

describe.each(["table", "list"])("in a %s", (type) => {
  it("selects with a tap, opens nothing meanwhile, and gives the rows a status as one change", async () => {
    const s = await open({ v: { type } }, rowsOf("red", "red", "red", "red"));
    await s.show();
    expect(s.boxes()).toEqual([]);
    expect(s.offered()).toEqual([expect.objectContaining({ title: "Select" })]);
    await s.start();
    expect(s.offered()).toEqual([]);
    expect(s.says(t("mobileDatabase.selectHint"))).toBe(true);
    expect(s.named("Status")!.props.disabled).toBe(true);
    await s.tap(s.box("r0"));
    await s.tap(s.box("r2"));
    await s.tap(s.box("r3"));
    await s.tap(s.box("r3"));
    expect(s.checked()).toEqual(["r0", "r2"]);
    expect(s.says(t("table.selected", { count: 2 }))).toBe(true);
    expect(s.openRow).not.toHaveBeenCalled();
    // What is under the check marks can't be used, by touch or by VoiceOver.
    const under = s.box("r0").parentNode!.childNodes[0] as Element;
    expect(under.props).toMatchObject({ pointerEvents: "none", accessibilityElementsHidden: true });

    await s.press("Status");
    expect(s.sheet()!.props).toMatchObject({ title: "Status in 2 rows", primary: { label: "Change 2 rows", enabled: false } });
    await s.does(() => s.all().find(({ props, text }) => props.accessibilityRole === "radio" && text === "done")!.props.onPress());
    expect(s.sheet()!.props.primary.enabled).toBe(true);
    await s.does(() => s.sheet()!.props.primary.onPress());
    expect(s.sheet()).toBeUndefined();
    expect(await s.queue()).toMatchObject([{ type: "rows.setCells", payload: { ids: ["r0", "r2"], values: { status: "done" } } }]);
    expect(s.send).toHaveBeenCalledOnce();
    expect(ui.say).toHaveBeenLastCalledWith("2 rows changed.");
    expect(s.says("2 rows changed.")).toBe(true);
    // They stay selected, for the next change, until somebody is done.
    expect(s.checked()).toEqual(["r0", "r2"]);
    await s.press("Done");
    expect(s.boxes()).toEqual([]);
    expect(s.named("Status")).toBeUndefined();
  });

  it("selects all between with two fingers, and with VoiceOver's action", async () => {
    const s = await open({ v: { type } }, rowsOf("red", "red", "red", "red", "red", "red"));
    await s.show();
    await s.start();
    await s.tap(s.box("r1"));
    await s.tap(s.box("r3"), s.box("r3"));
    expect(s.checked()).toEqual(["r1", "r2", "r3"]);
    await s.tap(s.box("r4"), s.box("r5"));
    expect(s.checked()).toEqual(["r1", "r2", "r3", "r4", "r5"]);
    await s.tap(s.box("r2"));
    await s.does(() => s.box("r4").props.onAccessibilityAction({ nativeEvent: { actionName: "range" } }));
    expect(s.checked()).toEqual(["r1", "r5"]);
    await s.press(t("bulk.all", { count: 6 }));
    expect(s.checked()).toHaveLength(6);
    expect(s.named(t("bulk.all", { count: 6 }))).toBeUndefined();
  });
});

it("leaves out the rows of a closed group, and ends with another view", async () => {
  const s = await open({ v: { config: { groupBy: "team", collapsedGroups: ["blue"] } }, other: {} }, rowsOf("red", "blue", "red", "blue"));
  await s.show();
  await s.start();
  expect(s.boxes()).toHaveLength(2);
  await s.press(t("bulk.all", { count: 2 }));
  expect(s.checked()).toEqual(["r0", "r2"]);
  await s.show("other");
  expect(s.boxes()).toEqual([]);
  await s.show("v");
  expect(s.boxes()).toEqual([]);
});

describe("on a board", () => {
  it("selects cards, over columns in their order, and nothing of a closed row of columns", async () => {
    const s = await open(
      { v: { type: "board", config: { groupBy: "status", subGroupBy: "team", collapsedSubGroups: ["blue"] } } },
      { a: { status: "todo", team: "red" }, b: { status: "todo", team: "blue" }, c: { status: "doing", team: "red" }, d: { status: "done", team: "red" } },
    );
    await s.show();
    await s.start();
    expect(s.named(t("bulk.all", { count: 3 }))).toBeDefined();
    await s.tap(s.box("a"));
    await s.tap(s.box("d"), s.box("d"));
    expect(s.checked()).toEqual(["a", "c", "d"]);
    expect(s.openRow).not.toHaveBeenCalled();
  });
});

describe("what is offered", () => {
  it("is nothing with a server that can't do it, in a calendar, or to somebody who only reads", async () => {
    const older = await open({ v: {}, c: { type: "calendar" } }, rowsOf("red"), { transport: { supportsManyRows: () => false } });
    await older.show();
    expect(older.offered()).toEqual([]);
    const newer = await open({ v: {}, c: { type: "calendar" } }, rowsOf("red"));
    await newer.show("c");
    expect(newer.offered()).toEqual([]);
    const reader = await open({ v: {} }, rowsOf("red"), { schema: { role: "viewer" }, rights: () => ({ role: "viewer" }) });
    await reader.show();
    expect(reader.offered()).toEqual([]);
  });

  it("is a column with one value for a row, without those that are fixed for this person", async () => {
    const part = { accessPropertyId: "team", createIn: ["red"], limits: { readers: false, fixed: ["status"], kept: [] } };
    const s = await open({ v: {} }, rowsOf("red", "red", "blue"), {
      schema: { role: "viewer", rights: part },
      rights: (id) => ({ role: id === "r2" ? "viewer" : "editor" }),
    });
    await s.show();
    await s.start();
    // One that can't be changed is there, and can't be selected.
    expect(s.box("r2").props).toMatchObject({ disabled: true, accessibilityState: { checked: false, disabled: true } });
    await s.tap(s.box("r0"));
    await s.tap(s.box("r2"), s.box("r2"));
    expect(s.checked()).toEqual(["r0"]);
    await s.press(t("bulk.all", { count: 2 }));
    expect(s.checked()).toEqual(["r0", "r1"]);
    expect(s.named("Status")).toBeUndefined();
    expect(JSON.parse(s.menuOf(t("bulk.other"))!.props.menu)).toEqual([
      { id: "team", title: "Team" },
      { id: "note", title: "Note" },
      { id: "size", title: "Size" },
    ]);
  });

  it.each(["table", "list", "board"])("isn't a row that is known to be locked, in a %s", async (type) => {
    const s = await open({ v: { type, config: { groupBy: "status" } } }, rowsOf("red", "red"), { canEdit: (id) => id !== "r1" });
    await s.show();
    await s.start();
    expect([s.box("r0").props.disabled, s.box("r1").props.disabled]).toEqual([false, true]);
    await s.press(t("bulk.all", { count: 1 }));
    expect(s.checked()).toEqual(["r0"]);
  });

  it("is checked again by what makes the change, and once more when that is queued", async () => {
    const limits = { readers: false, fixed: ["status"], kept: [] };
    const { d } = await open({ v: {} }, rowsOf("red", "red"), { schema: { role: "viewer", rights: { accessPropertyId: "team", createIn: [], limits } }, rights: () => ({ role: "editor" }) });
    await expect(d.model.setManyCells(selection, ["r0"], { status: "done" })).rejects.toMatchObject({ label: "mobileDatabase.propertyReadOnly" });
    const read = d.replica.readSnapshot.bind(d.replica);
    vi.spyOn(d.replica, "readSnapshot").mockImplementationOnce(async (run) => {
      const planned = await read(run);
      await d.replica.write((tx) => tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE kind = 'row' AND subject = 'r1'"));
      return planned;
    });
    await expect(d.model.setManyCells(selection, ["r0", "r1"], { note: "Hello" })).rejects.toMatchObject({ label: "mobileDatabase.changedMeanwhile" });
    expect(await d.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  });
});

describe("the value", () => {
  async function chooses(column: string) {
    const s = await open({ v: {} }, rowsOf("red", "red"));
    await s.show();
    await s.start();
    await s.press(t("bulk.all", { count: 2 }));
    await s.does(() => s.menuOf(t("bulk.other"))!.props.onMenuAction({ nativeEvent: { id: column } }));
    const field = () => s.all().find(({ kind }) => kind === "TextInput")!;
    return { ...s, type: (text: string) => s.does(() => field().props.onChangeText(text)), ready: () => s.sheet()!.props.primary.enabled as boolean };
  }

  it("is a number that can be read as one, and never an empty field by mistake", async () => {
    const s = await chooses("size");
    expect(s.ready()).toBe(false);
    await s.type("many");
    expect(s.ready()).toBe(false);
    expect(s.says(t("cell.invalidNumber"))).toBe(true);
    await s.type("12");
    expect(s.ready()).toBe(true);
    await s.type("");
    expect(s.ready()).toBe(false);
    await s.type("12");
    await s.does(() => s.sheet()!.props.primary.onPress());
    expect(await s.queue()).toMatchObject([{ payload: { ids: ["r0", "r1"], values: { size: 12 } } }]);
  });

  it("is nothing when somebody says so", async () => {
    const s = await chooses("note");
    await s.does(() => s.all().find(({ kind }) => kind === "Switch")!.props.onValueChange(true));
    expect(s.ready()).toBe(true);
    await s.does(() => s.sheet()!.props.primary.onPress());
    expect(await s.queue()).toMatchObject([{ payload: { values: { note: null } } }]);
  });

  it("says in the bar which rows the server refused, once it has answered", async () => {
    const s = await chooses("note");
    await s.type("Hello");
    await s.does(() => s.sheet()!.props.primary.onPress());
    expect(s.says("2 rows changed.")).toBe(true);
    const answered = (left: object) =>
      s.does(() =>
        s.d.replica.write((tx) =>
          tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'rows', effect = json_set(effect, '$.leftRows', json(?))", [JSON.stringify(left)]),
        ),
      );
    await answered({ refused: [{ reason: "locked", ids: ["r1"] }], missing: ["r0"] });
    const said = "2 rows were left as they were: r1 and 1 more";
    expect(s.says(said)).toBe(true);
    expect(ui.say).toHaveBeenLastCalledWith(said);
    // Once: whatever else is written, it isn't said again.
    const times = ui.say.mock.calls.length;
    await answered({ refused: [], missing: ["r0"] });
    expect(ui.say).toHaveBeenCalledTimes(times);
  });

  it("stays in the sheet when it can't be kept", async () => {
    const s = await chooses("note");
    await s.type("Hello");
    vi.spyOn(s.d.model, "setManyCells").mockRejectedValueOnce(new Error("The disk is full."));
    await s.does(() => s.sheet()!.props.primary.onPress());
    expect(ui.alert).toHaveBeenCalledOnce();
    expect(s.ready()).toBe(true);
    expect(s.send).not.toHaveBeenCalled();
  });
});
