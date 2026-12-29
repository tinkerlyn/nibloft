// A drag on the iPad's board, over the board as it is drawn, from touch and hold until the finger lifts: what it sends.
import { act, useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardView } from "../../src/database/board/BoardView";
import { boardColumnWidth, columnGap } from "../../src/database/board/layout";
import type { RowActions } from "../../src/database/rowActions";
import { KeyedWindows } from "../../src/database/windows/keyed";
import type { MobileDatabaseFrame } from "../../src/reuse/database";
import { device, fakeProjection, follow, property, row, selection } from "./fixture";
import { nativeRoot, type Element } from "./native-tree";

vi.setConfig({ testTimeout: 20_000 }); // As board.test.ts: it builds a replica.

const layout = vi.hoisted(() => ({ frame: (_view: unknown): number[] => [] }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { createElement, Fragment } = await import("react");
  const { native } = await import("./native-tree");
  class Value {
    setValue() {}
    getTranslateTransform = () => [];
  }
  /** Can be measured, as the board does with the views it holds: `layout` says where they are. */
  function View({ ref, ...props }: Record<string, any>) {
    const hold = (view: Record<string, any>) => {
      view.props = { ...props, kind: "View" };
      view.measure = (done: (...frame: number[]) => void) => {
        const [x, y, width, height] = layout.frame(view);
        done(0, 0, width!, height!, x!, y!);
      };
      if (typeof ref === "function") return ref(view) ?? (() => ref(null));
      if (ref) ref.current = view;
      return () => ref && (ref.current = null);
    };
    return createElement("x-native", { ref: hold }, props.children);
  }
  const list = (kind: string) => {
    const List = native(kind) as never;
    return function Items({ data, getItem, getItemCount, renderItem, keyExtractor, ListFooterComponent, ref: _ref, ...props }: Record<string, any>) {
      const items: unknown[] = getItem ? Array.from({ length: getItemCount(data) }, (_, index) => getItem(data, index)) : data;
      const drawn = items.map((item, index) => createElement(Fragment, { key: keyExtractor(item, index) }, renderItem({ item, index })));
      return createElement(List, props as never, drawn, ListFooterComponent);
    };
  };
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    Alert: { alert: vi.fn() },
    Animated: { Value, ValueXY: Value, View: native("Animated") },
    FlatList: list("FlatList"),
    VirtualizedList: list("VirtualizedList"),
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
    Text: native("Text"),
    View,
  };
});
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: () => null }));
vi.mock("../../modules/popover", () => ({ NativeMenuButton: () => null }));
vi.mock("../../src/design/PageAction", () => ({ PageMenu: () => null, PageAction: () => null }));
vi.mock("../../src/design/feedback", () => ({ Toast: () => null }));
vi.mock("../../src/database/gallery/GalleryPreview", () => ({ GalleryIcon: () => null }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPreferences: () => ({ account: {} }),
  useAccountPresentation: () => ({ t: (key: string) => key, locale: "en", scheme: "light", dateOrder: null }),
}));

const option = (id: string) => ({ id, name: id, color: "gray" as const });
const title = property("title", "title", "Name");
const status = property("status", "status", "Status", { options: ["todo", "doing", "done"].map(option) });
const team = property("team", "select", "Team", { options: ["red", "blue"].map(option) });

const [paneWidth, paneHeight] = [1200, 1000];
const width = boardColumnWidth(paneWidth, 1);
// Each row of columns stands 300 points below the one before, its cards 80 points below each other.
const [laneTop, laneHeight, cardTop, cardHeight] = [50, 300, 40, 80];
const kindOf = (view: Element, name: string) => view.all().some(({ props }) => props[name] !== undefined);
/** It begins with its header, which folds it. */
const isLane = (view: Element) => (view.childNodes[0] as Element | undefined)?.childNodes?.some((node) => (node as Element).props?.accessibilityState);

let root: ReturnType<typeof nativeRoot>;
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  root = nativeRoot();
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 5));
  vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
});
afterEach(async () => {
  await root.unmount();
  for (const stop of cleanups.splice(0).reverse()) await stop();
  vi.unstubAllGlobals();
});

const lanes = () => root.container.all().filter(isLane);
layout.frame = (view) => {
  const element = view as Element;
  if (element.props.onResponderMove) return [0, 0, paneWidth, paneHeight];
  if (isLane(element)) return [0, laneTop + laneHeight * lanes().indexOf(element), paneWidth, laneHeight];
  if (!lanes().length) {
    // Columns that scroll by themselves, where the first row of columns would be.
    let column = element;
    while (column.parentNode!.kind !== "FlatList") column = column.parentNode!;
    const x = column.parentNode!.childNodes.indexOf(column) * (width + columnGap);
    return [x, laneTop + cardTop + cardHeight * Math.max(0, element.parentNode!.childNodes.indexOf(element)), width, cardHeight];
  }
  // A card, or the mark of a column's place, in a cell of a row of columns.
  const cell = element.parentNode!;
  const row = cell.parentNode!;
  const lane = lanes().indexOf(row.parentNode!);
  const x = row.childNodes.indexOf(cell) * (width + columnGap);
  const cards = cell.childNodes.filter((node) => kindOf(node as Element, "onLongPress"));
  return [x, laneTop + laneHeight * lane + cardTop + cardHeight * Math.max(0, cards.indexOf(element)), width, cardHeight];
};
/** A point in a cell, `at` cards below its top. */
const point = (column: string, lane: string, at: number) => ({
  pageX: ["todo", "doing", "done", ""].indexOf(column) * (width + columnGap) + width / 2,
  pageY: laneTop + laneHeight * ["red", "blue"].indexOf(lane) + cardTop + cardHeight * at,
});

/** A card of another cell stands in each place that a drag passes. */
async function open(grouped = true) {
  const cards = { a: ["todo", "red"], b: ["todo", "red"], c: ["doing", "blue"], d: ["doing", "blue"], e: ["done", "red"] };
  const frames: MobileDatabaseFrame[] = [
    { type: "schema", databaseId: selection.databaseId, properties: [title, status, team], role: "full" },
    { type: "view", view: { id: "view", type: "board", name: "View", position: 0, config: { groupBy: "status", ...(grouped && { subGroupBy: "team" }) } } },
    ...Object.entries(cards).map(([id, [status, team]], index, all) => row(id, index ? all[index - 1]![0] : null, { status, team } as never)),
  ];
  const local = await device({ ...fakeProjection(frames).transport, supportsRowPlace: () => true });
  cleanups.push(local.close);
  await follow(local.model);
  const view = local.model.openView(selection, { weekStartsOn: 1 });
  cleanups.push(() => view.close());
  const windows = new KeyedWindows(view);
  cleanups.push(() => windows.close());
  await windows.settled();
  const move = vi.fn(async () => undefined);
  const rowActions = { open: vi.fn(), inspect: vi.fn(), createBelow: vi.fn(), commit: vi.fn(), canEdit: () => true, move } as unknown as RowActions;
  function Page() {
    const snapshot = useSyncExternalStore(windows.subscribe, windows.getSnapshot);
    return <BoardView info={snapshot.info!} rowActions={rowActions} scale={1} windows={windows} snapshot={snapshot} online />;
  }
  await root.render(<Page />);
  await act(async () =>
    root.container
      .all()
      .find(({ props }) => props.onLayout)!
      .props.onLayout({ nativeEvent: { layout: { width: paneWidth, height: paneHeight } } }),
  );
  await act(() => windows.settled());
  const board = () => root.container.all().find(({ props }) => props.onResponderMove)!.props;
  const face = (id: string) => root.container.all().find((element) => element.props.onLongPress && element.text.startsWith(id))!;
  const event = (at: { pageX: number; pageY: number }) => ({ nativeEvent: { ...at, locationX: 10, locationY: 10 }, target: null });
  /** The copy under the finger is drawn while something is lifted. */
  const lifted = () => root.container.all().some(({ kind, text }) => kind === "Animated" && text !== "");
  return {
    move,
    lifted,
    async lift(id: string, at: { pageX: number; pageY: number }) {
      // A finger is held for 350 ms first: the frame after the drag before is long over.
      await act(async () => new Promise((done) => setTimeout(done, 30)));
      await act(async () => face(id).props.onLongPress(event(at)));
      expect(lifted()).toBe(true);
    },
    pressOut: (id: string) => act(async () => (face(id).props.onPressOut(), await new Promise((done) => setTimeout(done, 20)))),
    async drag(to: { pageX: number; pageY: number }) {
      await act(async () => (board().onResponderGrant(), board().onResponderMove(event(to))));
      expect(lifted()).toBe(true);
    },
    release: () => act(async () => board().onResponderRelease()),
    cancel: () => act(async () => board().onResponderTerminate()),
  };
}

it("sends one move, with the column, the row of columns and the place, when a card is let go between two others", async () => {
  const s = await open();
  await s.lift("a", point("todo", "red", 0.5));
  expect(s.lifted()).toBe(true);
  // Past another cell on the way, which gets nothing.
  await s.drag(point("done", "red", 0.5));
  await s.drag(point("doing", "blue", 1.1));
  expect(s.move).not.toHaveBeenCalled();
  await s.release();
  expect(s.lifted()).toBe(false);
  await vi.waitFor(() => expect(s.move).toHaveBeenCalled());
  expect(s.move.mock.calls).toEqual([
    [
      {
        rowId: "a",
        writes: [
          expect.objectContaining({ prop: status, previous: "todo", value: "doing" }),
          expect.objectContaining({ prop: team, previous: "red", value: "blue" }),
        ],
        // Before d, which is there too.
        place: { after: "c" },
      },
    ],
  ]);
});

it.each([true, false])(
  "sends nothing and ends the drag when a card is let go outside, the touch is cancelled, or the finger never moved (rows of columns %s)",
  async (grouped) => {
    const s = await open(grouped);
    const start = point("todo", "red", 0.5);
    const over = point("doing", "blue", 1.1);
    for (const outside of [
      { ...over, pageX: -20 },
      { ...over, pageY: paneHeight + 20 },
      // Beside the last column, the one without a status.
      { ...over, pageX: 4 * (width + columnGap) + 20 },
    ]) {
      await s.lift("a", start);
      await s.drag(over);
      await s.drag(outside);
      await s.release();
      expect(s.lifted()).toBe(false);
    }
    await s.lift("a", start);
    await s.drag(over);
    await s.cancel();
    expect(s.lifted()).toBe(false);
    await s.lift("a", start);
    await s.pressOut("a");
    expect(s.lifted()).toBe(false);
    // Moved and brought back to where it was.
    await s.lift("a", start);
    await s.drag(over);
    await s.drag(start);
    await s.release();
    expect(s.lifted()).toBe(false);
    expect(s.move).not.toHaveBeenCalled();
    // Whatever one of these had sent would come before this one, which is read from the device's database as well.
    await s.lift("a", start);
    await s.drag(point("", "red", 0.5));
    await s.release();
    await vi.waitFor(() => expect(s.move).toHaveBeenCalled());
    await new Promise((done) => setTimeout(done, 100));
    expect(s.move.mock.calls).toEqual([[expect.objectContaining({ rowId: "a", writes: [expect.objectContaining({ prop: status, value: null })] })]]);
  },
);
