import { afterEach, describe, expect, it, vi } from "vitest";
import { boardColumnWidth, columnAt, columnGap, columnRange, edgeScroll, neighbour } from "../../src/database/board/layout";
import { ALL_ROWS, KeyedWindows, windowCount } from "../../src/database/windows/keyed";
import { rowDefaults } from "../../src/database/defaults";
import type { ViewChange, ViewInfo, ViewRow, ViewWindow } from "../../src/database/model";
import { boardCellKey, boardGroupProperty, boardSubGroupProperty, cardMoveWrites, isBoardCellKey, viewGroupProperty } from "../../src/database/model/board";
import { rowMenu, type RowActions } from "../../src/database/rowActions";
import type { ViewReader } from "../../src/database/table/window";
import { isNativeView } from "../../src/database/view-config/command";
import { describeViewFailure } from "../../src/database/view-config/notSent";
import { tIn, type DatabaseViewInfo, type MobileDatabaseFrame } from "../../src/reuse/database";
import type { NotSent } from "../../src/sync";
import { at, device, fakeProjection, follow, property, row, selection } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const t = tIn.bind(null, "en");
const option = (id: string, name: string, color = "gray" as const) => ({ id, name, color });
const title = property("title", "title", "Name");
const notes = property("notes", "text", "Notes");
const status = property("status", "status", "Status", { options: [option("todo", "To do"), option("doing", "Doing"), option("done", "Done")] });
const team = property("team", "select", "Team", { options: [option("red", "Red"), option("blue", "Blue")] });
const tags = property("tags", "multi_select", "Tags", { options: [option("a", "A"), option("b", "B")] });
const flag = property("flag", "checkbox", "Flag");
const points = property("points", "number", "Points");
const formula = property("formula", "formula", "Formula", { expression: "1" });

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe("board grouping", () => {
  it("splits by the chosen property, or else by the first status, select, then multi-select, person or checkbox", () => {
    expect(boardGroupProperty([notes, team, status], {})?.id).toBe("status");
    expect(boardGroupProperty([notes, tags, team], {})?.id).toBe("team");
    expect(boardGroupProperty([notes, flag, tags], {})?.id).toBe("flag");
    expect(boardGroupProperty([notes, team, status], { groupBy: "notes" })?.id).toBe("notes");
    // A chosen property that can't group (or is gone) falls back as on the web.
    expect(boardGroupProperty([title, team], { groupBy: "title" })?.id).toBe("team");
    expect(boardGroupProperty([title, notes], {})).toBeUndefined();
    expect(viewGroupProperty("table", [notes, status], {})).toBeUndefined();
    expect(viewGroupProperty("board", [notes, status], {})?.id).toBe("status");
  });

  it("never splits the cards into rows of columns by the columns' own property", () => {
    expect(boardSubGroupProperty([status, team], { subGroupBy: "team" })?.id).toBe("team");
    expect(boardSubGroupProperty([status, team], { subGroupBy: "status" })).toBeUndefined();
    expect(boardSubGroupProperty([status, team], { groupBy: "team", subGroupBy: "team" })).toBeUndefined();
    const key = boardCellKey("red", "todo");
    expect(isBoardCellKey(key)).toBe(true);
    expect(isBoardCellKey("todo")).toBe(false);
    expect(boardCellKey("a", "b|c")).not.toBe(boardCellKey("a|b", "c"));
  });
});

describe("moving a card", () => {
  const card = (values: Record<string, unknown>) => ({ values: values as never });

  it("writes the same values as the web's board", () => {
    expect(cardMoveWrites(card({ status: "todo" }), { prop: status, from: "todo", to: "done" })).toEqual([
      { prop: status, previous: "todo", value: "done" },
    ]);
    expect(cardMoveWrites(card({ status: "todo" }), { prop: status, from: "todo", to: "" })[0]?.value).toBeNull();
    expect(cardMoveWrites(card({ tags: ["a"] }), { prop: tags, from: "a", to: "b" })[0]?.value).toEqual(["b"]);
    expect(cardMoveWrites(card({ tags: ["a", "b"] }), { prop: tags, from: "a", to: "" })[0]?.value).toEqual(["b"]);
    expect(cardMoveWrites(card({}), { prop: tags, from: "", to: "a" })[0]?.value).toEqual(["a"]);
    expect(cardMoveWrites(card({ flag: false }), { prop: flag, from: "false", to: "true" })[0]?.value).toBe(true);
    expect(cardMoveWrites(card({ points: 3 }), { prop: points, from: "3", to: "5" })[0]?.value).toBe(5);
  });

  it("writes the one link a card leaves and the one it gets, and keeps the others", () => {
    const sprint = property("sprint", "relation", "Sprint", { databaseId: "sprints" });
    const write = (value: string[] | null, from: string, to: string, prop = sprint) => cardMoveWrites(card({ sprint: value }), { prop, from, to })[0];
    expect(write(["a", "b"], "a", "c")).toEqual({ prop: sprint, previous: ["a", "b"], value: ["b", "c"], links: { add: ["c"], remove: ["a"] } });
    expect(write(null, "", "a")).toMatchObject({ value: ["a"], links: { add: ["a"] } });
    expect(write(["a"], "a", "")).toMatchObject({ value: null, links: { remove: ["a"] } });
    // A cell that takes one entry gets the new one in place of whatever is there.
    const one = property("sprint", "relation", "Sprint", { databaseId: "sprints", single: true });
    expect(write(["a"], "a", "b", one)).toEqual({ prop: one, previous: ["a"], value: ["b"] });
  });

  it("moves between rows of columns too, and writes nothing when the card stays or can't move", () => {
    expect(
      cardMoveWrites(card({ status: "todo", team: "red" }), { prop: status, from: "todo", to: "todo" }, { prop: team, from: "red", to: "blue" }),
    ).toEqual([{ prop: team, previous: "red", value: "blue" }]);
    expect(cardMoveWrites(card({ status: "todo" }), { prop: status, from: "todo", to: "todo" })).toEqual([]);
    expect(cardMoveWrites(card({ formula: 1 }), { prop: formula, from: "1", to: "2" })).toEqual([]);
    expect(cardMoveWrites(card({ formula: 1, team: "red" }), { prop: formula, from: "1", to: "2" }, { prop: team, from: "red", to: "blue" })).toEqual([]);
  });
});

describe("board geometry", () => {
  it("keeps the web's column width, widens with the text size and never overflows the pane", () => {
    expect(boardColumnWidth(1200, 1)).toBe(264);
    expect(boardColumnWidth(1200, 2)).toBe(528);
    expect(boardColumnWidth(1200, 3.2)).toBe(Math.round(264 * 2.4));
    expect(boardColumnWidth(500, 3.2)).toBe(500 - 2 * columnGap);
  });

  it("finds the column and row of columns under a drag point and scrolls near the edges", () => {
    const step = 264 + columnGap;
    expect(columnAt(10, 0, 264, 4)).toBe(0);
    expect(columnAt(step + 1, 0, 264, 4)).toBe(1);
    expect(columnAt(10, step * 2, 264, 4)).toBe(2);
    expect(columnAt(5000, 0, 264, 4)).toBe(3);
    expect(columnAt(10, 0, 264, 0)).toBe(-1);
    expect(edgeScroll(400, 800)).toBe(0);
    expect(edgeScroll(0, 800)).toBeLessThan(0);
    expect(edgeScroll(800, 800)).toBeGreaterThan(0);
    expect(columnRange(20, 25, 1000)).toEqual({ start: 12, end: 34 });
    expect(columnRange(0, 3, 5)).toEqual({ start: 0, end: 5 });
    expect(neighbour(["a", "b", "c"], "b", -1)).toEqual({ target: "a", after: false });
    expect(neighbour(["a", "b", "c"], "c", 1)).toBeUndefined();
  });
});

function boardInfo(view: DatabaseViewInfo, overrides: Partial<ViewInfo> = {}): ViewInfo {
  return {
    schema: { type: "schema", databaseId: "source", properties: [title, status, team, tags], role: "full" },
    view,
    views: [view],
    ordering: "local",
    evaluatedAt: at,
    serverEvaluatedAt: at,
    canCreate: true,
    canEditCells: true,
    canReorder: false,
    count: 0,
    groups: [],
    subGroups: [],
    summaries: {},
    rollupTargets: {},
    timeZone: "Europe/Amsterdam",
    partial: false,
    ...overrides,
  };
}

describe("adding a card", () => {
  const board = (config: DatabaseViewInfo["config"]): DatabaseViewInfo => ({ id: "board", name: "Board", type: "board", position: 0, config });

  it("puts it in the column it was added to, with the board's default property, and in its row of columns", () => {
    expect(rowDefaults(boardInfo(board({})), "me", 1, "doing").values).toEqual({ status: "doing" });
    expect(rowDefaults(boardInfo(board({ subGroupBy: "team" })), "me", 1, "doing", undefined, "blue").values).toEqual({ status: "doing", team: "blue" });
    expect(rowDefaults(boardInfo(board({ subGroupBy: "team" })), "me", 1, "", undefined, "").values).toEqual({ status: null, team: null });
    expect(rowDefaults(boardInfo(board({ subGroupBy: "team" }), { ordering: "disabled" }), "me", 1, "doing", undefined, "blue")).toEqual({});
  });

  it("offers boards as a native layout whose settings can be saved", () => {
    expect(isNativeView("board")).toBe(true);
    expect(isNativeView("calendar")).toBe(true);
    expect(isNativeView("timeline")).toBe(true);
  });
});

describe("card menu", () => {
  it("leaves out the table's items and adds Move to…", () => {
    const view: DatabaseViewInfo = { id: "board", name: "Board", type: "board", position: 0, config: {} };
    const actions: RowActions = { open: vi.fn(), inspect: vi.fn(), createBelow: vi.fn(), commit: vi.fn(), canEdit: () => true };
    const choose = vi.fn();
    const item: ViewRow = { row: row("card", null, {}).row, marks: {}, depth: 0, childCount: 0, context: false };
    const menu = rowMenu(t, boardInfo(view), item, actions, "todo", undefined, {
      omit: ["below"],
      extra: [{ id: "move", title: t("mobileBoard.moveTo"), group: "edit", run: choose }],
    });
    expect((JSON.parse(menu.menu) as { id: string }[]).map(({ id }) => id)).toEqual(["open", "inspect", "reorder", "move"]);
    menu.run("move");
    expect(choose).toHaveBeenCalled();
    expect(menu.actions.map(({ label }) => label)).toContain("Move to…");
  });

  it("names rows-of-columns settings in Changes not sent", () => {
    const failure = { reason: "conflict", values: { "config:subGroupBy": {}, "config:collapsedSubGroups": {} } } as unknown as NotSent;
    const command = { id: "c", type: "view.update", payload: { id: "board", databaseId: "source" }, base: {}, dependsOn: [] } as never;
    expect(describeViewFailure(failure, command, "Tasks", t).label).toBe(t("view.group"));
  });
});

describe("board windows", () => {
  type Reader = ViewReader & { emit: (change: ViewChange) => void; reads: [number, number, string | undefined][] };
  function reader(groups: Record<string, string[]>, cells: Record<string, string[]> = {}): Reader {
    const listeners = new Set<(change: ViewChange) => void>();
    const reads: [number, number, string | undefined][] = [];
    let titles = new Map<string, string>();
    const all = Object.values(groups).flat();
    const info = () =>
      ({
        count: all.length,
        groups: Object.entries(groups).map(([key, ids]) => ({ key, label: key, count: ids.length })),
        cells: Object.fromEntries(Object.entries(cells).map(([key, ids]) => [key, ids.length])),
      }) as unknown as ViewInfo;
    const viewRow = (id: string): ViewRow => ({ row: { ...row(id, null, {}).row, title: titles.get(id) ?? id }, marks: {}, depth: 0, childCount: 0, context: false });
    const window = (ids: string[]): ViewWindow => ({ info: info(), rows: ids.map(viewRow), people: {}, related: {} });
    return {
      reads,
      async read(offset = 0, limit = 100, group?: string) {
        reads.push([offset, limit, group]);
        const ids = group === undefined ? all : (groups[group] ?? cells[group] ?? []);
        return window(ids.slice(offset, offset + limit));
      },
      async readRowWindow(id: string) {
        return window([id]);
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      emit(change) {
        if (change.rows) titles = new Map(change.rows.map((id) => [id, id + " (edited)"]));
        for (const listener of listeners) listener(change);
      },
    };
  }
  const ids = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => prefix + i);

  it("reads only the positions each column shows, in bounded windows, and releases a column's cards", async () => {
    const view = reader({ todo: ids(600, "t"), done: ids(3, "d") });
    const windows = new KeyedWindows(view);
    windows.setRange("todo", { start: 0, end: 20 });
    windows.setRange("done", { start: 0, end: 20 });
    await windows.settled();
    let snapshot = windows.getSnapshot();
    expect(snapshot.rows.get("todo")?.size).toBe(20);
    expect([...(snapshot.rows.get("done")?.values() ?? [])].map(({ row }) => row.row.id)).toEqual(["d0", "d1", "d2"]);
    view.reads.length = 0;
    windows.setRange("todo", { start: 10, end: 400 });
    await windows.settled();
    snapshot = windows.getSnapshot();
    expect(snapshot.rows.get("todo")?.size).toBe(390);
    expect(view.reads.every(([, limit]) => limit <= 250)).toBe(true);
    // The ten already read are kept.
    expect(view.reads[0]).toEqual([20, 250, "todo"]);
    windows.setRange("done", { start: 0, end: 0 });
    await windows.settled();
    expect(windows.getSnapshot().rows.has("done")).toBe(false);
    windows.close();
  });

  it("refreshes edited cards in place and rereads everything when the layout changes", async () => {
    const view = reader({ todo: ids(5, "t") });
    const windows = new KeyedWindows(view);
    windows.setRange("todo", { start: 0, end: 5 });
    await windows.settled();
    view.emit({ rows: ["t2"], layout: false });
    await windows.settled();
    expect(windows.getSnapshot().rows.get("todo")?.get(2)?.row.row.title).toBe("t2 (edited)");
    view.reads.length = 0;
    view.emit({ rows: ["t1"], layout: true });
    await windows.settled();
    expect(view.reads).toEqual([
      [0, 0, undefined],
      [0, 5, "todo"],
    ]);
    windows.close();
  });

  it("reads the cells of rows of columns and every card of a board without columns", async () => {
    const cell = boardCellKey("red", "todo");
    const view = reader({ todo: ["a", "b"], done: ["c"] }, { [cell]: ["b"] });
    const windows = new KeyedWindows(view);
    windows.setRange(cell, { start: 0, end: 20 });
    windows.setRange(ALL_ROWS, { start: 0, end: 20 });
    await windows.settled();
    const snapshot = windows.getSnapshot();
    expect([...(snapshot.rows.get(cell)?.values() ?? [])].map(({ row }) => row.row.id)).toEqual(["b"]);
    expect(snapshot.rows.get(ALL_ROWS)?.size).toBe(3);
    expect(windowCount(snapshot.info!, cell)).toBe(1);
    expect(windowCount(snapshot.info!, ALL_ROWS)).toBe(3);
    expect(windowCount(snapshot.info!, "missing")).toBe(0);
    windows.close();
  });

  it("clears its cards at once when the database becomes unavailable", async () => {
    const view = reader({ todo: ["a"] });
    const windows = new KeyedWindows(view);
    windows.setRange("todo", { start: 0, end: 5 });
    await windows.settled();
    view.emit({ rows: null, layout: true, unavailable: true });
    expect(windows.getSnapshot().rows.size).toBe(0);
    windows.close();
  });
});

describe("board view in the device's database", () => {
  async function open(config: DatabaseViewInfo["config"], values: Record<string, Record<string, unknown>>) {
    const frames: MobileDatabaseFrame[] = [
      { type: "schema", databaseId: selection.databaseId, properties: [title, status, team, notes], role: "full" },
      { type: "view", view: { id: "board", type: "board", name: "Board", position: 0, config } },
      ...Object.entries(values).map(([id, cells], index, all) => row(id, index ? all[index - 1]![0] : null, cells as never)),
    ];
    const projection = fakeProjection(frames);
    const replica = await device(projection.transport);
    cleanups.push(replica.close);
    await follow(replica.model);
    return Object.assign(replica.model, { projection });
  }

  it("shows every column of the default property, empty ones and cards without a value included", async () => {
    const model = await open({}, { one: { status: "todo" }, two: { status: "done" }, three: {}, four: { status: "todo" } });
    const view = model.openView(selection, { weekStartsOn: 1 });
    const window = await view.read(0, 0);
    expect(window?.info.groups.map(({ key, count }) => [key, count])).toEqual([
      ["todo", 2],
      ["doing", 0],
      ["done", 1],
      ["", 1],
    ]);
    expect((await view.read(0, 10, "todo"))?.rows.map(({ row }) => row.id)).toEqual(["one", "four"]);
    expect((await view.read(0, 10, ""))?.rows.map(({ row }) => row.id)).toEqual(["three"]);
    view.close();
  });

  it("keeps the order of columns put in order by hand and moves a card at once, before it syncs", async () => {
    const model = await open({ groupOrder: ["done", "todo"] }, { one: { status: "todo" }, two: { status: "done" } });
    const view = model.openView(selection, { weekStartsOn: 1 });
    expect((await view.read(0, 0))?.info.groups.map(({ key }) => key)).toEqual(["done", "doing", "todo", ""]);
    const changes: ViewChange[] = [];
    view.subscribe((change) => changes.push(change));
    await model.setCells(selection, "one", { status: "doing" });
    expect(changes.some(({ layout }) => layout)).toBe(true);
    const after = await view.read(0, 0);
    expect(after?.info.groups.map(({ key, count }) => [key, count])).toEqual([
      ["done", 1],
      ["doing", 1],
      ["todo", 0],
      ["", 0],
    ]);
    expect((await view.read(0, 10, "doing"))?.rows.map(({ row }) => row.id)).toEqual(["one"]);
    view.close();
  });

  it("splits the cards into rows of columns, with a count and a window for each cell", async () => {
    const model = await open(
      { subGroupBy: "team" },
      { one: { status: "todo", team: "red" }, two: { status: "todo", team: "blue" }, three: { status: "done", team: "red" }, four: { status: "todo" } },
    );
    const view = model.openView(selection, { weekStartsOn: 1 });
    const { info } = (await view.read(0, 0))!;
    expect(info.subGroups.map(({ key, count }) => [key, count])).toEqual([
      ["red", 2],
      ["blue", 1],
      ["", 1],
    ]);
    expect(info.cells?.[boardCellKey("red", "todo")]).toBe(1);
    expect(info.cells?.[boardCellKey("red", "done")]).toBe(1);
    expect(info.cells?.[boardCellKey("blue", "done")]).toBe(0);
    expect((await view.read(0, 10, boardCellKey("red", "todo")))?.rows.map(({ row }) => row.id)).toEqual(["one"]);
    expect((await view.read(0, 10, boardCellKey("", "todo")))?.rows.map(({ row }) => row.id)).toEqual(["four"]);
    expect(await view.indexOf("two", boardCellKey("blue", "todo"))).toBe(0);
    view.close();
  });

  it("shows rows of columns as soon as the open board is grouped", async () => {
    const model = await open({}, { one: { status: "todo", team: "red" }, two: { status: "done" } });
    const view = model.openView(selection, { weekStartsOn: 1 });
    const windows = new KeyedWindows(view);
    await windows.settled();
    expect(windows.getSnapshot().info?.subGroups).toEqual([]);
    model.projection.nextFrames([{ type: "view", view: { id: "board", type: "board", name: "Board", position: 0, config: { subGroupBy: "team" } } }]);
    await follow(model);
    await vi.waitFor(async () => {
      await windows.settled();
      expect(windows.getSnapshot().info?.subGroups.map(({ key }) => key)).toEqual(["red", "blue", ""]);
    });
    windows.close();
    view.close();
  });
});
