// A database page with its table and its list as they are drawn, over a replica: where the rows are on the screen when one is
// put elsewhere by hand, when another view is chosen, and when others change the rows above.
import { act, Profiler, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabasePage, DatabaseView } from "../../src/database/DatabasePage";
import { databaseRowHeight } from "../../src/database/table/columns";
import { liveTiming } from "../../src/database/model/live";
import { optionChip } from "../../src/design/tokens";
import type { DatabaseTransport } from "../../src/database/model";
import { space } from "../../src/design/tokens";
import type { MobileDatabaseFrame, ViewConfig } from "../../src/reuse/database";
import { LINK_ROLES, type LinkRole } from "../../src/reuse/links";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow, opened, property, row, selection } from "./fixture";
import { nativeRoot, type Element } from "./native-tree";

vi.setConfig({ testTimeout: 30_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const ui = vi.hoisted(() => ({ open: vi.fn(), alert: vi.fn(), toolbar: vi.fn() }));
const size = vi.hoisted(() => ({ width: 800, height: 500 }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  const { createElement, useImperativeHandle, useLayoutEffect, useRef } = await import("react");
  class Value {
    setValue() {}
    interpolate = () => 0;
    getTranslateTransform = () => [];
  }
  /** Says where it is and how large, once it is there. */
  const laidOut = (kind: string) => {
    const Native = native(kind) as never;
    return function LaidOut({ ref, ...props }: Record<string, any>) {
      useImperativeHandle(ref, () => ({ measure: (done: (...frame: number[]) => void) => done(0, 0, size.width, size.height, 0, 0) }));
      useLayoutEffect(() => void props.onLayout?.({ nativeEvent: { layout: size } }), []);
      return createElement(Native, props as never);
    };
  };
  const Scroll = native("ScrollView") as never;
  /** Scrolls as it is told, and says so. */
  function ScrollView({ ref, ...props }: Record<string, any>) {
    const y = useRef(0);
    const latest = useRef(props);
    latest.current = props;
    const scrollTo = (to: { y?: number }) => {
      if (to.y === undefined) return;
      y.current = to.y;
      latest.current.onScroll?.({ nativeEvent: { contentOffset: { x: 0, y: to.y } } });
    };
    useImperativeHandle(ref, () => ({ scrollTo }));
    useLayoutEffect(() => void props.onLayout?.({ nativeEvent: { layout: size } }), []);
    return createElement(Scroll, { ...props, scrollTo, at: () => y.current } as never);
  }
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    ActionSheetIOS: {},
    Alert: { alert: ui.alert },
    Animated: { Value, ValueXY: Value, View: native("Animated"), ScrollView, event: () => () => undefined },
    AppState: { addEventListener: () => ({ remove() {} }) },
    FlatList: native("FlatList"),
    Modal: native("Modal"),
    Platform: { select: () => "Menlo" },
    Pressable: native("Pressable"),
    ScrollView,
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5, absoluteFill: {} },
    Text: native("Text"),
    useWindowDimensions: () => ({ width: size.width, height: size.height, fontScale: 1 }),
    View: laidOut("View"),
    VirtualizedList: native("VirtualizedList"),
  };
});
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null }));
vi.mock("../../modules/popover", async () => {
  const { native } = await import("./native-tree");
  return { NativeMenuButton: native("Menu"), NativePopoverAnchor: native("Popover"), NativeSegmented: () => null };
});
vi.mock("../../src/design/feedback", () => ({ Toast: () => null }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account: {} }),
  useAccountPresentation: () => ({ t: (key: string) => key, locale: "en", scheme: "light", dateOrder: null }),
}));
vi.mock("../../src/sync/native", () => ({ openAccountDatabaseModel: ui.open, nativePageId: vi.fn() }));
vi.mock("../../src/shell/GutterFrame", () => ({ usePageInset: () => 0 }));
vi.mock("../../src/plugins/usePluginCatalog", () => ({ usePluginCatalog: () => undefined }));
vi.mock("../../src/database/cells", async () => {
  const { native } = await import("./native-tree");
  const { createElement } = await import("react");
  return { Cell: ({ prop, value }: any) => (prop.type === "title" ? createElement(native("Text") as never, null, value) : null), CellEditor: () => null };
});
vi.mock("../../src/database/table/DatabaseKeys", async () => {
  const { View } = await import("react-native");
  return { DatabaseKeys: View };
});
vi.mock("../../src/database/CopyNotice", () => ({ CopyNotice: () => null }));
vi.mock("../../src/database/DatabaseToolbar", () => ({
  DatabaseToolbar: ({ lead, ...props }: { lead?: ReactNode }) => {
    ui.toolbar(props);
    return lead ?? null;
  },
}));
vi.mock("../../src/database/ProjectionAction", () => ({
  ProjectionAction: () => null,
  ProjectionStatus: () => null,
  useProjection: () => ({ message: "common.loading" }),
}));
vi.mock("../../src/database/schema/PropertySettings", () => ({ canEditProperties: () => true, PropertySettings: () => null }));
vi.mock("../../src/database/view-config/ViewControls", async () => ({ ViewControls: (await import("./native-tree")).native("ViewControls") }));
vi.mock("../../src/forms/admin/FormControls", () => ({ FormControls: () => null }));
vi.mock("../../src/database/board/BoardView", () => ({ BoardView: () => null }));
vi.mock("../../src/database/calendar/CalendarView", () => ({ CalendarView: () => null }));
vi.mock("../../src/database/timeline/TimelineView", () => ({ TimelineView: () => null }));
vi.mock("../../src/database/gallery/GalleryView", () => ({ GalleryView: () => null }));

const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "owner" };
const title = property("title", "title", "Name");
const team = property("team", "select", "Team", { options: ["red", "blue"].map((id) => ({ id, name: id, color: "gray" as const })) });
const link = (role: LinkRole) => property(role, "relation", role, { databaseId: selection.databaseId, role, twinPropertyId: LINK_ROLES[role].twin } as never);

const cleanup: (() => unknown)[] = [];
const { interval } = liveTiming;
afterEach(async () => {
  Object.assign(liveTiming, { interval });
  for (const stop of cleanup.splice(0).reverse()) await stop();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

type Views = Record<string, { type?: "table" | "list"; config?: ViewConfig }>;
type Rows = Record<string, Record<string, unknown>>;
/** r00, r01, … */
const many = (count: number, values: Record<string, unknown> = {}): Rows =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => ["r" + String(i).padStart(2, "0"), values]));

async function open(views: Views, rows: Rows, properties = [title, team]) {
  Object.assign(liveTiming, { interval: 60_000 });
  const ids = Object.keys(rows);
  const frames: MobileDatabaseFrame[] = [
    { type: "schema", ...selection, database: opened, properties, role: "full" } as never,
    ...Object.entries(views).map(([id, { type = "table", config = {} }], position): MobileDatabaseFrame => ({ type: "view", view: { id, type, name: id, position, config } })),
    ...ids.map((id, i) => row(id, ids[i - 1] ?? null, rows[id] as never)),
  ];
  const projection = fakeProjection(frames);
  const catalog = [{ ...page(selection.databaseId), kind: "database" as const, role: "full" as const }];
  const d = await device({ ...projection.transport, supportsRowPlace: () => true } as DatabaseTransport, undefined, { catalog, viewCommands: true });
  cleanup.push(d.close);
  expect(await follow(d.model)).toBe("current");
  ui.open.mockResolvedValue(d.model);
  const tree = nativeRoot();
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 5));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  cleanup.push(tree.unmount);
  const scroller = () => tree.container.all().find(({ kind, props }) => kind === "ScrollView" && props.showsVerticalScrollIndicator === false)!;
  /** The lines on the screen from top to bottom: names of rows, and titles of groups with their counts. */
  const shown = () => {
    const scroll = scroller();
    if (!scroll) return [];
    const [at, end] = [scroll.props.at(), scroll.props.at() + size.height];
    return (scroll.childNodes[0] as Element).childNodes
      .map((node) => {
        const { style } = (node as Element).props;
        const { top, height } = Object.assign({}, ...style) as { top: number; height: number };
        const text = (node as Element).all().find((element) => element.kind === "Text" && !element.childNodes.some((child) => child.nodeType === 1));
        return { top, height, text: text ? (node as Element).text.replace(/[▸▾· ]/g, "") : "" };
      })
      .filter(({ top, height }) => top + height > at && top < end)
      .sort((a, b) => a.top - b.top)
      .map(({ text }) => text);
  };
  const lineHeight = () => Object.assign({}, ...((scroller().childNodes[0] as Element).childNodes[0] as Element).props.style).height as number;
  /** A table has its header above the rows. */
  const tableTop = () => (tree.container.all().some(({ props }) => props.accessibilityRole === "header" && props.children === "Team") ? lineHeight() : 0);
  const frame: string[] = [];
  const send = vi.fn();
  const view = async (viewId: string) => {
    await tree.render(
      <Profiler
        id="page"
        onRender={() => {
          const now = shown().join(" ");
          if (frame.at(-1) !== now) frame.push(now);
        }}
      >
        <DatabasePage
          {...{ identity, ...selection, title: "Rows", online: false, weekStartsOn: 1, viewId, send, viewCommands: true }}
          selectView={vi.fn()}
          openRow={vi.fn()}
          inspectRow={vi.fn()}
          canEditRow={() => true}
        />
      </Profiler>,
    );
    await settle();
  };
  /** On the page of a row, whose pane is 1000 points high. */
  const section = async (viewId: string) => {
    await tree.render(
      <DatabaseView
        {...{ identity, ...selection, title: "Rows", online: false, weekStartsOn: 1, viewId, send, viewCommands: true, selection, model: d.model, failed: false }}
        selectView={vi.fn()}
        openRow={vi.fn()}
        inspectRow={vi.fn()}
        canEditRow={() => true}
        section={inSection}
      />,
    );
    await settle();
  };
  const settle = () => act(async () => new Promise((done) => setTimeout(done, 150)));
  const surface = () => tree.container.all().find(({ props }) => props.onResponderMove)!.props;
  const event = (line: number) => ({
    nativeEvent: { pageX: 10, pageY: tableTop() + line * lineHeight() - scroller().props.at(), locationX: 5, locationY: 5 },
    target: null,
  });
  const lineOf = (id: string) => (scroller().childNodes[0] as Element).childNodes.find((node) => (node as Element).text.includes(id)) as Element;
  return {
    ...d,
    projection,
    tree,
    view,
    section,
    settle,
    shown,
    texts: (text: string) => tree.container.all().filter((element) => element.kind === "Text" && element.text === text),
    send,
    frames: frame,
    /** The rows as the copy has them. */
    async read(viewId: string, group?: string) {
      const reader = d.model.openView(selection, { viewId, weekStartsOn: 1 });
      const window = await reader.read(0, 100, group);
      reader.close();
      return window!.rows.map(({ row }) => row.id);
    },
    scrollTo: (line: number) => act(async () => scroller().props.scrollTo({ y: line * lineHeight() })),
    /** Takes a row by its grip to a line, counted from the first one in halves: `2.2` is the upper half of the third. */
    async drag(id: string, to: number) {
      const grip = lineOf(id).all().find(({ props }) => props.onLongPress && props.delayLongPress === 120)!;
      await act(async () => grip.props.onLongPress(event(to)));
      await act(async () => (surface().onResponderGrant(), surface().onResponderMove(event(to))));
      frame.length = 0;
      await act(async () => surface().onResponderRelease());
    },
    menu: (id: string, item: string) =>
      act(async () => lineOf(id).all().find(({ kind }) => kind === "Menu")!.props.onMenuAction({ nativeEvent: { id: item } })),
  };
}

describe.each(["table", "list"] as const)("a row let go in a %s", (type) => {
  it("stays there while it is written and read, also as the new first row", async () => {
    const s = await open({ v: { type } }, many(4));
    await s.view("v");
    expect(s.shown()).toEqual(["r00", "r01", "r02", "r03"]);
    await s.drag("r00", 2.7);
    expect(s.shown()).toEqual(["r01", "r02", "r00", "r03"]);
    await s.settle();
    expect(s.frames).toEqual(["r01 r02 r00 r03"]);
    expect(await s.read("v")).toEqual(["r01", "r02", "r00", "r03"]);
    await s.drag("r03", 0.2);
    await s.settle();
    expect(s.frames).toEqual(["r03 r01 r02 r00"]);
    expect(await s.read("v")).toEqual(["r03", "r01", "r02", "r00"]);
    // Where it was: nothing to do.
    await s.drag("r01", 1.7);
    await s.settle();
    expect([s.shown(), s.send.mock.calls.length]).toEqual([["r03", "r01", "r02", "r00"], 2]);
  });

  it("stays in the group it was let go in, with both counts", async () => {
    const s = await open({ v: { type, config: { groupBy: team.id } } }, { a: { team: "red" }, b: { team: "red" }, c: { team: "blue" }, d: { team: "blue" } });
    await s.view("v");
    const before = s.shown().slice(0, 6);
    expect(before).toEqual(["red2", "a", "b", "blue2", "c", "d"]);
    await s.drag("a", 4.7);
    await s.settle();
    expect(s.frames.map((frame) => frame.split(" ").slice(0, 6).join(" "))).toEqual(["red1 b blue3 c a d"]);
    expect(await s.read("v", "blue")).toEqual(["c", "a", "d"]);
  });

  it("stands under the category of its status in a view grouped by category, drawn as on the web", async () => {
    const state = property("state", "status", "State", {
      options: [
        { id: "open", name: "Open", color: "pink", group: "todo" },
        { id: "shipped", name: "Shipped", color: "pink", group: "done" },
        { id: "dropped", name: "Dropped", color: "pink", group: "cancelled" },
      ],
    });
    const s = await open({ v: { type, config: { groupBy: state.id, groupCategories: true } } }, { a: { state: "open" }, b: { state: "dropped" } }, [title, state]);
    await s.view("v");
    expect(s.shown().slice(0, 4).map((line) => line.replace("\u00a0", " "))).toEqual(["○ Todo1", "a", "✕ Cancelled1", "b"]);
    const [heading] = s.texts("✕\u00a0Cancelled");
    expect(Object.assign({}, ...[heading!.props.style].flat(9).filter(Boolean))).toMatchObject({
      color: optionChip.brown.label.light,
      backgroundColor: optionChip.brown.fill.light,
    });
  });

  it("goes back when the move is refused, and says so once", async () => {
    const s = await open({ v: { type } }, many(3));
    await s.view("v");
    vi.spyOn(s.model, "setCells").mockRejectedValue(new Error("refused"));
    await s.drag("r00", 2.7);
    await s.settle();
    expect(s.shown()).toEqual(["r00", "r01", "r02"]);
    expect(s.frames.length).toBeLessThanOrEqual(2);
    expect(ui.alert.mock.calls).toEqual([["mobileSidebar.editFailed"]]);
  });
});

it("takes the sub-items of a row along, and leaves a row beside one of another parent to the copy", async () => {
  const s = await open(
    { v: {} },
    { a: { children: ["a1", "a2"] }, a1: { parent: ["a"] }, a2: { parent: ["a"] }, b: { children: ["b1"] }, b1: { parent: ["b"] }, c: {} },
    [title, team, link("parent"), link("children")],
  );
  await s.view("v");
  const names = (frame: string) => frame.split(" ");
  expect(s.shown()).toEqual(["a", "a1", "a2", "b", "b1", "c"]);
  await s.drag("a", 3.7);
  await s.settle();
  expect(s.frames.map(names)).toEqual([["b", "b1", "a", "a1", "a2", "c"]]);
  expect(await s.read("v")).toEqual(names(s.frames[0]!));
  await s.drag("a1", 0.7);
  await s.settle();
  expect(s.shown()).toEqual(await s.read("v"));
});

describe("where a view is scrolled to", () => {
  const views: Views = {
    table: {},
    list: { type: "list" },
    sorted: { config: { sorts: [{ propertyId: title.id, direction: "desc" }] } },
  };

  it("is the top of a view that is chosen, wherever the one before was", async () => {
    const s = await open(views, many(80));
    await s.view("table");
    await s.scrollTo(30);
    await s.settle();
    expect(s.shown()[0]).toBe("r30");
    await s.view("sorted");
    expect(s.shown().slice(0, 2)).toEqual(["r79", "r78"]);
    await s.scrollTo(20);
    await s.settle();
    await s.view("list");
    expect(s.shown().slice(0, 2)).toEqual(["r00", "r01"]);
    await s.scrollTo(40);
    await s.settle();
    await s.view("sorted");
    expect(s.shown().slice(0, 2)).toEqual(["r79", "r78"]);
    await s.view("table");
    expect(s.shown().slice(0, 2)).toEqual(["r00", "r01"]);
  });

  it("stays at the row on top when others add rows above it", async () => {
    const s = await open(views, many(80));
    await s.view("table");
    await s.scrollTo(30);
    await s.settle();
    s.projection.nextFrames([row("new", "r04", {}), row("r05", "new", {})]);
    await act(async () => expect(await s.model.refresh(selection)).toBe("current"));
    await s.settle();
    expect(s.shown()[0]).toBe("r30");
    expect((await s.read("table"))[5]).toBe("new");
  });

  it.each(["table", "list"])("shows a row that was moved with its menu (%s)", async (view) => {
    const s = await open(views, many(80));
    await s.view(view);
    await s.menu("r03", "order:top");
    await s.settle();
    expect(s.shown().slice(0, 3)).toEqual(["r03", "r00", "r01"]);
    await s.scrollTo(30);
    await s.settle();
    const [, second] = s.shown();
    await s.menu(second!, "order:up");
    await s.settle();
    expect(s.shown()[0]).toBe(second);
    await s.menu(second!, "order:top");
    await s.settle();
    expect(s.shown()[0]).toBe(second);
    await s.menu(second!, "order:bottom");
    await s.settle();
    expect(s.shown().at(-1)).toBe(second);
  });
});

const inSection = { at: { page: "web" }, paneHeight: async () => 1000, onEditing: () => () => undefined };

describe("as a section on the page of a row", () => {
  it.each(["table", "list"] as const)("a %s is as high as its rows, and has neither the title of its database nor anything to open", async (type) => {
    const s = await open({ v: { type } }, many(3));
    await s.section("v");
    const all = s.tree.container.all();
    expect(s.shown().filter(Boolean)).toHaveLength(3);
    expect(all.filter(({ text }) => text === opened.title)).toEqual([]);
    expect(all.filter(({ props }) => props.accessibilityLabel === "view.sectionFull")).toEqual([]);
    const lines = type === "table" ? 4 : 3;
    expect(all.some(({ kind, props }) => kind === "View" && props.style?.height === lines * databaseRowHeight(1) + space[1])).toBe(true);
  });

  it("offers nothing that would set up the view or its database, which the database's own page does", async () => {
    const s = await open({ v: {} }, many(3));
    const offered = () => {
      const { addView, moreMenu } = ui.toolbar.mock.lastCall![0] as { addView?: unknown; moreMenu: string };
      const controls = s.tree.container.all().some(({ kind }) => kind === "ViewControls");
      return { controls, add: !!addView, menu: (JSON.parse(moreMenu) as { id: string }[]).map(({ id }) => id) };
    };
    await s.view("v");
    expect(offered()).toMatchObject({ controls: true, add: true, menu: expect.arrayContaining(["settings", "create", "properties", "tasks"]) });
    await s.section("v");
    expect(offered()).toEqual({ controls: false, add: false, menu: [] });
  });

  it("is of limited height with many rows, opens in full to what the page leaves, and closes again", async () => {
    const s = await open({ v: {} }, many(40));
    await s.section("v");
    const heights = () => s.tree.container.all().flatMap(({ props }) => ([448, 872].includes(props.style?.height) ? [props.style.height] : []));
    const press = (label: string) => act(async () => s.tree.container.all().find(({ props }) => props.accessibilityLabel === label)!.props.onPress());
    expect(heights()).toEqual([448]);
    await press("view.sectionFull");
    expect(heights()).toEqual([872]);
    await press("view.sectionLess");
    expect(heights()).toEqual([448]);
  });
});
