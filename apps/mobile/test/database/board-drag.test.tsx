// A drag on the iPad's board, over the board as it is drawn, from touch and hold until the finger lifts: what it sends, and
// where the card is on the screen from then on.
import { act, Profiler, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardView } from "../../src/database/board/BoardView";
import { boardColumnWidth, columnGap } from "../../src/database/board/layout";
import type { RowActions } from "../../src/database/rowActions";
import { optionChip } from "../../src/design/tokens";
import { commitRowMove, type RowMove } from "../../src/database/writes";
import { KeyedWindows } from "../../src/database/windows/keyed";
import type { MobileDatabaseFrame, ViewConfig } from "../../src/reuse/database";
import { device, fakeProjection, follow, property, relation, row, selection, target } from "./fixture";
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
async function open(grouped = true, { config = {}, related = [] }: { config?: ViewConfig; related?: string[] } = {}) {
  const sprint = (id: string) => (related.length ? { [relation.id]: id < "c" ? ["s1"] : ["s2"] } : {});
  const cards = { a: ["todo", "red"], b: ["todo", "red"], c: ["doing", "blue"], d: ["doing", "blue"], e: ["done", "red"] };
  const frames: MobileDatabaseFrame[] = [
    { type: "schema", databaseId: selection.databaseId, properties: [title, status, team, ...(related.length ? [relation] : [])], role: "full" },
    { type: "view", view: { id: "view", type: "board", name: "View", position: 0, config: { groupBy: "status", ...(grouped && { subGroupBy: "team" }), ...config } } },
    ...related.map((id): MobileDatabaseFrame => ({
      type: "relatedRow",
      databaseId: target.databaseId,
      raw: { id, title: id, values: {} },
      label: { title: id, databaseId: target.databaseId, icon: null },
    })),
    ...Object.entries(cards).map(([id, [status, team]], index, all) => row(id, index ? all[index - 1]![0] : null, { status, team, ...sprint(id) } as never)),
  ];
  const projection = fakeProjection(frames);
  const local = await device({ ...projection.transport, supportsRowPlace: () => true });
  cleanups.push(local.close);
  await follow(local.model);
  const view = local.model.openView(selection, { weekStartsOn: 1 });
  cleanups.push(() => view.close());
  const windows = new KeyedWindows(view);
  cleanups.push(() => windows.close());
  await windows.settled();
  const move = vi.fn(async (_move: RowMove) => undefined as void);
  const rowActions = { open: vi.fn(), inspect: vi.fn(), createBelow: vi.fn(), commit: vi.fn(), canEdit: () => true, move } as unknown as RowActions;
  /** The cards of each column (or of each cell of the rows of columns), and the count beside its name. */
  const cardsOf = (view: Element) =>
    view
      .all()
      .filter(({ props }) => props.onLongPress)
      .map(({ text }) => text[0])
      .join("");
  const columns = () => {
    if (lanes().length) return lanes().map((lane) => (lane.childNodes[1] as Element).childNodes.map((cell) => cardsOf(cell as Element)).join("|"));
    const list = root.container.all().find(({ kind }) => kind === "FlatList");
    return (list?.childNodes ?? []).map((column) => cardsOf(column as Element) + (column as Element).all().find(({ props }) => props.accessibilityRole === "header")!.text.at(-1));
  };
  /** The board in each frame, without those that look the same as the one before. */
  const frame: string[] = [];
  function Page() {
    const snapshot = useSyncExternalStore(windows.subscribe, windows.getSnapshot);
    // Called each time that something of the board was drawn.
    const drawn = () => {
      const now = columns().join(" ");
      if (frame.at(-1) !== now) frame.push(now);
    };
    return (
      <Profiler id="board" onRender={drawn}>
        <BoardView info={snapshot.info!} rowActions={rowActions} scale={1} windows={windows} snapshot={snapshot} online />
      </Profiler>
    );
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
    local,
    projection,
    windows,
    board: () => columns().join(" "),
    frames: frame,
    /** As the page does: written to the copy, and done once the board has read it again. */
    write: async (move: RowMove) => {
      await commitRowMove(local.model, selection, windows.getSnapshot().info!, true, move);
      await windows.settled();
    },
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

it("says on a card which status it has where the columns are categories, in the colours and with the sign of each", async () => {
  const texts = () => root.container.all().flatMap(({ kind, text, props }) => (kind === "Text" ? [[text, props.style] as const] : []));
  const styleOf = (name: string) => Object.assign({}, ...[texts().find(([text]) => text === name)![1]].flat(9).filter(Boolean)) as { color?: string };
  await open(false);
  expect(texts().filter(([text]) => text === "○\u00a0todo")).toHaveLength(1);
  await root.unmount();
  root = nativeRoot();
  await open(false, { config: { groupCategories: true } });
  // The options of this column have no category, and so are all "to do": its one column, and the empty one.
  expect(texts().map(([text]) => text)).toContain("○\u00a0To do");
  expect(texts().filter(([text]) => text === "○\u00a0todo")).toHaveLength(2);
  expect(styleOf("○\u00a0To do").color).toBe(optionChip.gray.label.light);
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

/** Holds a write back for as long as a test looks at the board. */
function held() {
  let go!: () => void;
  const wait = new Promise<void>((done) => (go = done));
  return { wait, go };
}
const settle = (s: Awaited<ReturnType<typeof open>>) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 50));
    await s.windows.settled();
    await new Promise((done) => setTimeout(done, 20));
  });

describe("a card that was let go", () => {
  it.each([
    ["further down in its column", {}, "a", point("todo", "red", 2.1), "ab2 cd2 e1 0", "ba2 cd2 e1 0"],
    ["in a gap of another column", {}, "a", point("doing", "red", 1.1), "ab2 cd2 e1 0", "b1 cad3 e1 0"],
    ["in an empty column", {}, "a", point("", "red", 0.5), "ab2 cd2 e1 0", "b1 cd2 e1 a1"],
  ])("stays there while it is written and read: %s", async (_name, config, id, to, before, after) => {
    const s = await open(false, { config });
    const { wait, go } = held();
    s.move.mockImplementation(async (move) => (await wait, s.write(move)));
    expect(s.board()).toBe(before);
    await s.lift(id, point("todo", "red", 0.5));
    await s.drag(to);
    s.frames.length = 0;
    await s.release();
    expect(s.board()).toBe(after);
    // Another change arrives before this one is written, and the board is read without it.
    s.projection.nextFrames([{ ...row("e", "d", { status: "done", team: "blue" }), row: { ...row("e", "d", { status: "done", team: "blue" }).row, title: "eve" } }]);
    await act(async () => expect(await s.local.model.refresh(selection)).toBe("current"));
    await settle(s);
    expect(s.windows.getSnapshot().rows.get("done")!.get(0)!.row.row.title).toBe("eve");
    expect(s.board()).toBe(after);
    go();
    await settle(s);
    // The copy has it now, and never was the board drawn another way.
    const read = [...s.windows.getSnapshot().rows.values()].map((cards) => [...cards].sort(([a], [b]) => a - b).map(([, { row }]) => row.row.id).join(""));
    expect(read.filter(Boolean).sort()).toEqual(after.replace(/\d/g, "").split(" ").filter(Boolean).sort());
    expect(s.frames).toEqual([after]);
  });

  it("stays in the cell of the rows of columns it was let go in", async () => {
    const s = await open();
    s.move.mockImplementation(s.write);
    await s.lift("a", point("todo", "red", 0.5));
    await s.drag(point("doing", "blue", 1.1));
    s.frames.length = 0;
    await s.release();
    await settle(s);
    expect(s.frames).toEqual(["b||e| |cad||"]);
  });

  it("stays in the column of a related row", async () => {
    const s = await open(false, { config: { groupBy: relation.id }, related: ["s1", "s2"] });
    const before = s.board();
    s.move.mockImplementation(s.write);
    const at = before.split(" ").findIndex((column) => column.startsWith("cde"));
    await s.lift("a", point(["todo", "doing", "done", ""][before.split(" ").findIndex((column) => column.startsWith("ab"))]!, "red", 0.5));
    await s.drag(point(["todo", "doing", "done", ""][at]!, "red", 1.1));
    s.frames.length = 0;
    await s.release();
    await settle(s);
    expect(s.frames).toEqual([before.replace("ab2", "b1").replace("cde3", "cade4")]);
  });

  it("goes where the sort puts it, without going back first", async () => {
    const s = await open(false, { config: { sorts: [{ propertyId: "title", direction: "desc" }] } });
    s.move.mockImplementation(s.write);
    expect(s.board()).toBe("ba2 dc2 e1 0");
    await s.lift("a", point("todo", "red", 1.5));
    await s.drag(point("doing", "red", 0.1));
    s.frames.length = 0;
    await s.release();
    expect(s.move).toHaveBeenCalled();
    await settle(s);
    expect(s.frames).toEqual(["b1 adc3 e1 0", "b1 dca3 e1 0"]);
    // In its own column there is nothing to change.
    s.move.mockClear();
    await s.lift("b", point("todo", "red", 0.5));
    await s.drag(point("todo", "red", 1.1));
    await s.release();
    await settle(s);
    expect([s.frames.length, s.move.mock.calls]).toEqual([2, []]);
  });

  it("goes back once when the move is refused, and says so", async () => {
    const s = await open(false);
    const { Alert } = await import("react-native");
    s.move.mockRejectedValue(new Error("refused"));
    await s.lift("a", point("todo", "red", 0.5));
    await s.drag(point("doing", "red", 1.1));
    s.frames.length = 0;
    await s.release();
    await settle(s);
    expect(s.frames.at(-1)).toBe("ab2 cd2 e1 0");
    expect(s.frames.length).toBeLessThanOrEqual(2);
    expect(vi.mocked(Alert.alert).mock.calls).toEqual([["mobileSidebar.editFailed"]]);
  });

  it("can be followed by another before the first is written", async () => {
    const s = await open(false);
    const { wait, go } = held();
    s.move.mockImplementation(async (move) => (await wait, s.write(move)));
    await s.lift("a", point("todo", "red", 0.5));
    await s.drag(point("doing", "red", 1.1));
    s.frames.length = 0;
    await s.release();
    await s.lift("b", point("todo", "red", 0.5));
    await s.drag(point("doing", "red", 1.1));
    await s.release();
    expect(s.board()).toBe("0 cbad4 e1 0");
    go();
    await settle(s);
    expect(s.frames).toEqual(["b1 cad3 e1 0", "0 cbad4 e1 0"]);
  });
});
