// Boards with the rows of another database as columns, and the order by hand, over a replica: what the iPad shows before
// and without an answer, where a drop puts a row, and what the menus offer. Against a real server and beside the browser's
// board: boards-by-relation.real-server.test.mjs.
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { columnGap, columnUnder, gapAt } from "../../src/database/board/layout";
import { ConnectionError } from "../../src/connection/errors";
import { rowDefaults } from "../../src/database/defaults";
import { groupLines, rowDropPlace, rowSpotAt } from "../../src/database/drag/rowDrop";
import { groupMenu } from "../../src/database/groupMenu";
import type { DatabaseTransport, ViewInfo } from "../../src/database/model";
import { boardCellKey, boardLanes, cardMoveWrites, takesCards } from "../../src/database/model/board";
import { clearDatabaseProjections, clearSelection, revokeDatabaseGrants } from "../../src/database/model/purge";
import { forgetRelatedGroups } from "../../src/database/model/relatedGroupsStore";
import { selectionKey } from "../../src/database/model/selection";
import { canOrder, placeInGap, stepsFor } from "../../src/database/ordering";
import { rowMenu, type RowActions } from "../../src/database/rowActions";
import { makeLayout, Viewport, type WindowRow } from "../../src/database/table/window";
import { foreignFilter } from "../../src/database/view-config/command";
import { withoutGoneGroups } from "../../src/database/view-config/rebase";
import { KeyedWindows } from "../../src/database/windows/keyed";
import { commitRowMove } from "../../src/database/writes";
import { tIn, type DatabaseViewInfo, type MobileDatabaseFrame, type MobileDatabaseGroups } from "../../src/reuse/database";
import type { Replica, WriteTransaction } from "../../src/storage";
import { readOutbox } from "../../src/sync/outbox";
import { device, fakeProjection, follow, property, relation, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const native = vi.hoisted(() => ({ sheet: vi.fn(), announce: vi.fn() }));
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: native.announce },
  ActionSheetIOS: { showActionSheetWithOptions: native.sheet },
  Alert: { alert: vi.fn() },
}));
const t = tIn.bind(null, "en");
const title = property("title", "title", "Name");
const team = property("team", "select", "Team", {
  options: [
    { id: "red", name: "Red", color: "red" },
    { id: "blue", name: "Blue", color: "blue" },
  ],
});
const children = property("children", "relation", "Sub-items", { databaseId: selection.databaseId, role: "children", twinPropertyId: "parent" } as never);
const parent = property("parent", "relation", "Parent", { databaseId: selection.databaseId, role: "parent", twinPropertyId: "children" } as never);
const related = (id: string, label: string): MobileDatabaseFrame => ({
  type: "relatedRow",
  databaseId: target.databaseId,
  raw: { id, title: label, values: {} },
  label: { title: label, databaseId: target.databaseId, icon: null },
});
/** A row that rows of its own database are linked to. */
const ownRow = (id: string): MobileDatabaseFrame => ({
  type: "relatedRow",
  databaseId: selection.databaseId,
  raw: { id, title: id, values: {} },
  label: { title: id, databaseId: selection.databaseId, icon: null },
});
const sprints = { s1: "Sprint 1", s2: "Sprint 2", s3: "Sprint 3" };
const answer = (ids: (keyof typeof sprints)[], more: Partial<MobileDatabaseGroups> = {}) =>
  ({
    rows: ids.map((id) => ({ id, title: sprints[id], icon: null, pageType: "document" })),
    nextCursor: null,
    writable: true,
    ...more,
  }) as MobileDatabaseGroups;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

type Setup = {
  type?: DatabaseViewInfo["type"];
  config?: DatabaseViewInfo["config"];
  rows?: Record<string, Record<string, unknown>>;
  groups?: DatabaseTransport["groups"];
  properties?: ReturnType<typeof property>[];
  /** The server takes links to add and to remove. */
  links?: boolean;
  canRead?: () => boolean;
};
async function open({
  type = "board",
  config = { groupBy: relation.id, relatedGroups: "all" },
  rows,
  groups,
  properties = [title, relation, team],
  links = true,
  canRead,
}: Setup = {}) {
  const values = rows ?? { one: { relation: ["s1"], team: "red" }, two: { relation: ["s2"] }, three: { relation: ["s2"], team: "blue" }, four: {} };
  const frames: MobileDatabaseFrame[] = [
    { type: "schema", databaseId: selection.databaseId, properties, role: "full" },
    { type: "view", view: { id: "view", type, name: "View", position: 0, config } },
    related("s1", "Sprint 1"),
    related("s2", "Sprint 2"),
    ...(properties.includes(parent) ? Object.keys(values).map((id) => ownRow(id)) : []),
    ...Object.entries(values).map(([id, cells], index, all) => row(id, index ? all[index - 1]![0] : null, cells as never)),
  ];
  const projection = fakeProjection(frames);
  const local = await device(
    { ...projection.transport, supportsRowPlace: () => true, supportsLinkChanges: () => links, ...(groups && { supportsGroups: () => true, groups }) },
    undefined,
    { viewCommands: true, canRead },
  );
  cleanups.push(local.close);
  const { model, replica } = local;
  await follow(model);
  await model.relatedGroups.refresh(selection, "view").catch(() => undefined);
  const view = model.openView(selection, { weekStartsOn: 1 });
  cleanups.push(async () => view.close());
  const info = async () => (await view.read(0, 0))!.info;
  const ids = async (group?: string) => (await view.read(0, 100, group))!.rows.map(({ row }) => row.id);
  const columns = async () => Object.fromEntries(await Promise.all((await info()).groups.map(async ({ key, label }) => [label, await ids(key)])));
  const outbox = () => replica.readSnapshot((tx) => readOutbox(tx));
  return { ...local, frames, projection, view, info, ids, columns, outbox };
}

describe("columns for the rows of another database", () => {
  it("are those with a card until the server has said which others there are, and stay when it can't be asked", async () => {
    let online = false;
    const asked: object[] = [];
    const s = await open({
      groups: async (ask) => {
        asked.push(ask);
        if (!online) throw new Error("offline");
        return answer(["s3", "s1", "s2"]);
      },
    });
    expect(await s.columns()).toEqual({ "Sprint 1": ["one"], "Sprint 2": ["two", "three"], "No related": ["four"] });
    expect((await s.info()).relatedGroups).toEqual({ groupBy: { chosen: "all", writable: true, more: false, unanswered: true } });
    online = true;
    await s.model.relatedGroups.refresh(selection, "view");
    expect(asked.at(-1)).toMatchObject({ databaseId: "source", property: relation.id, viewId: "view" });
    const all = { "Sprint 3": [], "Sprint 1": ["one"], "Sprint 2": ["two", "three"], "No related": ["four"] };
    expect(Object.entries(await s.columns())).toEqual(Object.entries(all));
    online = false;
    await s.model.relatedGroups.refresh(selection, "view").catch(() => undefined);
    expect(await s.columns()).toEqual(all);
  });

  it("are only those with a card, or only those a filter keeps, when the board says so", async () => {
    const used = await open({ config: { groupBy: relation.id }, groups: async () => answer(["s1", "s2", "s3"]) });
    expect(Object.keys(await used.columns())).toEqual(["Sprint 1", "Sprint 2", "No related"]);
    const filtered = await open({
      config: { groupBy: relation.id, relatedGroups: { filters: [{ propertyId: "state", operator: "is", value: "open" }] } },
      groups: async () => answer(["s2", "s3"]),
    });
    expect(await filtered.columns()).toEqual({ "Sprint 2": ["two", "three"], "Sprint 3": [], "No related": ["four"] });
  });

  it("follow on screen, with one request a turn and no write while nothing changes, and rest after a failure", async () => {
    let now: (keyof typeof sprints)[] = ["s1", "s2"];
    let fails = false;
    const groups = vi.fn(async () => {
      if (fails) throw new ConnectionError("offline");
      return answer(now);
    });
    const s = await open({ groups });
    const { signal } = new AbortController();
    const turn = async (after = 4_000) => {
      s.clock.advance(after);
      groups.mockClear();
      await s.model.relatedGroups.follow(selection, s.clock.now(), signal);
      return groups.mock.calls.length;
    };
    expect(await turn()).toBe(0);
    const hide = s.model.relatedGroups.show(selection, "view");
    const writes = vi.fn();
    onTestFinished(s.replica.subscribe(({ changes }) => changes.some(({ table }) => table === "database_related_groups") && writes()));
    expect([await turn(), await turn(), writes.mock.calls.length]).toEqual([1, 1, 0]);
    now = ["s1", "s2", "s3"];
    expect(await turn()).toBe(1);
    expect(Object.keys(await s.columns())).toEqual(["Sprint 1", "Sprint 2", "Sprint 3", "No related"]);
    expect(writes).toHaveBeenCalledOnce();
    // Once a minute it notes that the answer still holds.
    expect([await turn(60_000), writes.mock.calls.length]).toEqual([1, 2]);
    fails = true;
    expect([await turn(), await turn(), await turn(55_000)]).toEqual([1, 0, 0]);
    fails = false;
    expect([await turn(), await turn()]).toEqual([1, 1]);
    hide();
    expect(await turn()).toBe(0);
  });

  it("aren't asked for all the time by a board that shows only those with a card", async () => {
    const groups = vi.fn(async () => answer(["s1", "s2"]));
    const s = await open({ groups, config: { groupBy: relation.id } });
    onTestFinished(s.model.relatedGroups.show(selection, "view"));
    groups.mockClear();
    s.clock.advance(4_000);
    await s.model.relatedGroups.follow(selection, s.clock.now(), new AbortController().signal);
    expect(groups).not.toHaveBeenCalled();
  });

  it("come a page at a time, and take no cards where the cells can't be written", async () => {
    const s = await open({ groups: async ({ cursor }) => (cursor ? answer(["s3"]) : answer(["s1"], { nextCursor: "1", later: ["s2"], writable: false })) });
    expect(Object.keys(await s.columns())).toEqual(["Sprint 1", "Sprint 2", "No related"]);
    const info = await s.info();
    expect(info.relatedGroups!.groupBy).toMatchObject({ more: true, writable: false });
    expect(takesCards(info, "groupBy", relation)).toBe(false);
    await s.view.showMoreGroups("groupBy");
    expect(Object.keys(await s.columns())).toEqual(["Sprint 1", "Sprint 3", "Sprint 2", "No related"]);
    expect((await s.info()).relatedGroups!.groupBy!.more).toBe(false);
  });

  it("are rows of columns too, with empty ones, and a new card there gets both", async () => {
    const s = await open({ config: { groupBy: "team", subGroupBy: relation.id, relatedSubGroups: "all" }, groups: async () => answer(["s1", "s2", "s3"]) });
    const info = await s.info();
    expect(boardLanes(info).map(({ label, count }) => [label, count])).toEqual([
      ["Sprint 1", 1],
      ["Sprint 2", 2],
      ["Sprint 3", 0],
      ["No related", 1],
    ]);
    expect(rowDefaults(info, "me", 1, "blue", undefined, "s3")).toMatchObject({ values: { team: "blue" }, links: { relation: ["s3"] } });
  });

  it("show the rows of the same database without asking", async () => {
    const groups = vi.fn();
    const s = await open({
      properties: [title, parent, children],
      config: { groupBy: "parent", relatedGroups: "all" },
      rows: { one: { children: ["two"] }, two: { parent: ["one"] } },
      groups,
    });
    expect(await s.columns()).toEqual({ one: ["two"], two: [], "No parent": ["one"] });
    expect(groups).not.toHaveBeenCalled();
  });
});

describe("what is kept of the columns", () => {
  const key = selectionKey(selection);
  const kept = (s: { replica: Replica }) => s.replica.read<{ basis: string; row_list: string }>("SELECT basis, row_list FROM database_related_groups");

  it("goes when the copy is cleared, by itself or with all the others", async () => {
    const s = await open({ groups: async () => answer(["s1", "s2", "s3"]) });
    for (const clear of [
      (tx: WriteTransaction) => clearSelection(tx, key),
      (tx: WriteTransaction) => clearDatabaseProjections(tx),
      (tx: WriteTransaction) => revokeDatabaseGrants(tx),
    ]) {
      await s.model.refresh(selection);
      await s.model.relatedGroups.refresh(selection, "view");
      expect(await kept(s)).toHaveLength(1);
      await s.replica.write(clear);
      expect(await kept(s)).toEqual([]);
    }
  });

  it("isn't written by an answer that arrives after the copy was cleared, read anew or closed to this account", async () => {
    const waiting: (() => void)[] = [];
    let hold = false;
    let readable = true;
    const s = await open({
      canRead: () => readable,
      groups: async () => {
        if (hold) await new Promise<void>((resolve) => waiting.push(resolve));
        return answer(["s1", "s2", "s3"]);
      },
    });
    const release = () => waiting.splice(0).forEach((go) => go());
    const late = async (meanwhile: () => Promise<unknown>) => {
      await s.replica.write((tx) => clearSelection(tx, key));
      await s.model.refresh(selection);
      await s.model.relatedGroups.refresh(selection);
      await s.replica.write((tx) => forgetRelatedGroups(tx));
      hold = true;
      const asked = s.model.relatedGroups.refresh(selection, "view");
      await vi.waitFor(() => expect(waiting).toHaveLength(1));
      await meanwhile();
      // Only this answer: the next one, asked for by a refresh meanwhile, waits until this is read.
      release();
      await asked;
      const count = (await kept(s)).length;
      hold = false;
      release();
      return count;
    };
    // The answer is kept when nothing happened in between.
    expect(await late(async () => undefined)).toBe(1);
    expect(await late(() => s.replica.write((tx) => clearSelection(tx, key)))).toBe(0);
    expect(
      await late(async () => {
        await s.replica.write((tx) => clearSelection(tx, key));
        await s.model.refresh(selection);
      }),
    ).toBe(0);
    expect(await late(async () => (readable = false))).toBe(0);
  });

  it("is of one filter: with another, the board has the columns of its cards until the server answers for that one", async () => {
    let reply: () => MobileDatabaseGroups = () => answer(["s3"]);
    const s = await open({
      config: { groupBy: relation.id, relatedGroups: { filters: [{ propertyId: "state", operator: "is", value: "open" }] } },
      groups: async () => reply(),
    });
    expect(await s.columns()).toEqual({ "Sprint 3": [], "No related": ["four"] });
    const choose = async (value: string) => {
      const [, frame] = s.frames;
      if (frame?.type !== "view") throw new Error("no view");
      const config = { ...frame.view.config, relatedGroups: { filters: [{ propertyId: "state", operator: "is", value }] } };
      s.projection.nextFrames([{ ...frame, view: { ...frame.view, config } } as MobileDatabaseFrame]);
      await s.model.refresh(selection);
    };
    reply = () => {
      throw new Error("offline");
    };
    await choose("closed");
    expect(await s.columns()).toEqual({ "Sprint 1": ["one"], "Sprint 2": ["two", "three"], "No related": ["four"] });
    expect((await s.info()).relatedGroups!.groupBy).toMatchObject({ unanswered: true });
    // It is asked at once, though the last answer is only a moment old.
    reply = () => answer(["s1"]);
    await s.model.relatedGroups.refresh(selection, "view");
    expect(await s.columns()).toEqual({ "Sprint 1": ["one"], "No related": ["four"] });
    // And a refusal takes the answer away.
    reply = () => {
      throw new ConnectionError("api_error", { status: 404 });
    };
    await choose("open");
    await s.model.relatedGroups.refresh(selection, "view");
    expect(await kept(s)).toEqual([]);
  });
});

describe("a card let go on a board", () => {
  it("goes into an empty column, between two others and to another row of columns with one edit each", async () => {
    const s = await open({
      config: { groupBy: relation.id, relatedGroups: "all", subGroupBy: "team" },
      groups: async () => answer(["s1", "s2", "s3"]),
      rows: {
        one: { relation: ["s1"], team: "red" },
        two: { relation: ["s2"], team: "blue" },
        three: { relation: ["s2"], team: "blue" },
        four: { team: "red" },
      },
    });
    const card = async (id: string) => (await s.view.readRow(id))!.row;
    const move = async (rowId: string, from: [string, string], to: [string, string], index: number) => {
      const writes = cardMoveWrites(await card(rowId), { prop: relation, from: from[0], to: to[0] }, { prop: team, from: from[1], to: to[1] });
      const cards = await s.ids(boardCellKey(to[1], to[0]));
      const gap = placeInGap({ rows: (at) => cards[at], index }, cards.indexOf(rowId), writes.length > 0);
      if (gap === "missing") throw new Error("not loaded");
      await commitRowMove(s.model, selection, await s.info(), true, { rowId, writes, place: gap?.place });
    };
    await move("one", ["s1", "red"], ["s3", "red"], 0);
    await move("four", ["", "red"], ["s2", "blue"], 1);
    await move("three", ["s2", "blue"], ["s2", "blue"], 0);
    expect((await s.outbox()).map(({ command }) => command.payload)).toEqual([
      { id: "one", databaseId: "source", values: { relation: ["s3"] } },
      { id: "four", databaseId: "source", values: { relation: ["s2"], team: "blue" }, after: "two" },
      { id: "three", databaseId: "source", values: {}, before: "two" },
    ]);
    expect(await s.ids(boardCellKey("red", "s3"))).toEqual(["one"]);
    expect(await s.ids(boardCellKey("blue", "s2"))).toEqual(["three", "two", "four"]);
  });

  it("sends the link it leaves and the one it gets, or the whole list to a server that doesn't know them", async () => {
    for (const links of [true, false]) {
      const s = await open({ links, groups: async () => answer(["s1", "s2", "s3"]), rows: { one: { relation: ["s1", "s2"] } } });
      const move = async (from: string, to: string) => {
        const writes = cardMoveWrites((await s.view.readRow("one"))!.row, { prop: relation, from, to });
        await commitRowMove(s.model, selection, await s.info(), true, { rowId: "one", writes });
        return s.outbox().then((entries) => entries.at(-1)!);
      };
      const first = await move("s1", "s3");
      const second = await move("s2", "");
      expect((await s.view.readRow("one"))!.row.values.relation).toEqual(["s3"]);
      expect([first, second].map(({ command }) => (command.payload as { values: object }).values)).toEqual([{ relation: ["s2", "s3"] }, { relation: ["s3"] }]);
      const field = "p:" + relation.id;
      expect([first, second].map(({ effect }) => effect.links)).toEqual(
        links ? [{ [field]: { add: ["s3"], remove: ["s1"] } }, { [field]: { remove: ["s2"] } }] : [undefined, undefined],
      );
      expect(second.command.dependsOn).toEqual([first.id]);
      expect(second.command.base).toEqual(links ? {} : { [field]: { commandId: first.id } });
      // A list written in the cell while those wait goes the same way.
      await s.model.setCells(selection, "one", { relation: ["s3", "s1"] });
      const third = (await s.outbox()).at(-1)!;
      expect(third.effect.links).toEqual(links ? { [field]: { add: ["s1"], remove: [] } } : undefined);
      expect((await s.view.readRow("one"))!.row.values.relation).toEqual(["s3", "s1"]);
    }
  });

  it("finds the gap it was nearest to, and nothing beside the columns", () => {
    const edges = (index: number) => ({ top: index * 100, bottom: index * 100 + 90 });
    const shown = [2, 3, 4];
    expect([200, 244, 246, 389, 460].map((y) => gapAt(y, shown, edges)!.index)).toEqual([2, 2, 3, 4, 5]);
    expect(gapAt(260, shown, edges)).toEqual({ index: 3, line: 295 });
    expect(gapAt(10, [], edges)).toBeUndefined();
    const step = 264 + columnGap;
    expect([-5, 10, step + 5, step * 2 + 5].map((x) => columnUnder(x, 0, 264, 2))).toEqual([-1, 0, 1, -1]);
  });

  it("gets its place from the cards around it, also when it only moves within its column", () => {
    const cards = ["a", "b", "c", "d"];
    const rows = (at: number) => cards[at];
    // From another column.
    expect(placeInGap({ rows, index: 0 }, undefined, true)).toEqual({ place: { before: "a" }, to: 0 });
    expect(placeInGap({ rows, index: 2 }, undefined, true)).toEqual({ place: { after: "b" }, to: 2 });
    expect(placeInGap({ rows, index: 4 }, undefined, true)).toEqual({ place: { after: "d" }, to: 4 });
    // Within its own: the gaps on both sides of it are where it is.
    expect([1, 2].map((index) => placeInGap({ rows, index }, 1, false))).toEqual([undefined, undefined]);
    expect(placeInGap({ rows, index: 0 }, 1, false)).toEqual({ place: { before: "a" }, to: 0 });
    expect(placeInGap({ rows, index: 0 }, 0, false)).toBeUndefined();
    expect(placeInGap({ rows, index: 4 }, 0, false)).toEqual({ place: { after: "d" }, to: 3 });
    expect(placeInGap({ rows, index: 1 }, 3, false)).toEqual({ place: { after: "a" }, to: 1 });
    // An empty column, and one whose cards there aren't read yet.
    expect(placeInGap({ rows: () => undefined, index: 0 }, undefined, true)).toEqual({ to: 0 });
    expect(placeInGap({ rows: () => undefined, index: 7 }, undefined, true)).toBe("missing");
  });
});

describe("rows of a table or list let go", () => {
  const info = (groups: ViewInfo["groups"], count: number) => ({ groups, count, subGroups: [], summaries: {}, view: null }) as unknown as ViewInfo;
  const lines = (source: ReturnType<typeof makeLayout>, names: string[]) =>
    new Map(names.map((id, index) => [source.positionOf(index), { row: { row: { id }, depth: 0, childCount: 0 } } as unknown as WindowRow]));

  it("go in the gap of a list, and beside the row under the finger in a table", () => {
    const source = makeLayout(info([], 3), new Map());
    const rows = lines(source, ["a", "b", "c"]);
    const dragged = { id: "a", slot: source.positionOf(0) };
    const spot = (y: number) => rowSpotAt(source, y, 40)!;
    expect(spot(50)).toMatchObject({ slot: 1, before: true, row: true });
    // Right above b is where a is already.
    expect(rowDropPlace(source, rows, spot(50), dragged, false)).toBeUndefined();
    expect(rowDropPlace(source, rows, spot(70), dragged, false)).toMatchObject({ place: { after: "b" } });
    expect(rowDropPlace(source, rows, spot(70), dragged, true)).toEqual({ place: { after: "b" } });
    expect(rowDropPlace(source, rows, spot(90), dragged, true)).toEqual({ place: { before: "c" } });
    expect(rowDropPlace(source, rows, spot(500), dragged, false)).toMatchObject({ place: { after: "c" } });
    expect(rowDropPlace(source, new Map(), spot(90), dragged, true)).toBe("missing");
  });

  it("find the lines of the group they are over", () => {
    const source = makeLayout(
      info(
        [
          { key: "red", label: "Red", count: 2 },
          { key: "blue", label: "Blue", count: 1 },
        ],
        3,
      ),
      new Map(),
    );
    const red = groupLines(source, "red")!;
    const blue = groupLines(source, "blue")!;
    expect(red.start).toBe(0);
    expect(blue.start).toBe(red.end);
    expect(rowSpotAt(source, blue.start * 40 + 5, 40)).toMatchObject({ group: "blue", row: false });
    expect(rowSpotAt(source, 45, 40)).toMatchObject({ group: "red", row: true });
    expect(groupLines(source, "gone")).toBeUndefined();
  });
});

describe("a row whose cell was just edited", () => {
  const places = (rows: Iterable<WindowRow>) => [...rows].map(({ row: { row, position } }) => [row.id, row.values.team ?? null, position?.index, position?.count]);

  it("keeps its handle in an open table, and goes where it is put right after", async () => {
    const s = await open({ type: "table", config: {}, rows: { a: {}, b: {}, c: {} } });
    const table = new Viewport(s.view);
    cleanups.push(async () => table.close());
    const shown = async () => {
      await table.settled();
      return places([...table.getSnapshot().rows].sort(([a], [b]) => a - b).map(([, row]) => row));
    };
    const alone = vi.spyOn(s.view, "readRowWindow");
    await s.model.setCells(selection, "c", { team: "red" });
    await vi.waitFor(async () => expect(await shown()).toEqual([["a", null, 0, 3], ["b", null, 1, 3], ["c", "red", 2, 3]]));
    // Only that row was read again.
    expect(alone.mock.calls).toEqual([["c"]]);
    // What others changed arrives right after it, twice: on another row, and on this one, whose own edit still waits.
    s.projection.nextFrames([row("b", "a", { team: "blue" })]);
    expect(await s.model.refresh(selection)).toBe("current");
    await vi.waitFor(async () => expect(await shown()).toEqual([["a", null, 0, 3], ["b", "blue", 1, 3], ["c", "red", 2, 3]]));
    const named = row("c", "b", {});
    s.projection.nextFrames([{ ...named, row: { ...named.row, title: "Renamed" } }]);
    expect(await s.model.refresh(selection)).toBe("current");
    await vi.waitFor(async () => {
      expect(await shown()).toEqual([["a", null, 0, 3], ["b", "blue", 1, 3], ["c", "red", 2, 3]]);
      expect(table.getSnapshot().rows.get(2)!.row.row.title).toBe("Renamed");
    });
    // One by one again, and not the whole table.
    expect(alone.mock.calls.map(([id]) => id)).toEqual(["c", "b", "c"]);
    const { layout, rows, info } = table.getSnapshot();
    const edited = rows.get(2)!.row;
    expect(stepsFor(info!, edited)).toEqual(["top", "up"]);
    // Dragged by its handle to the upper half of the first row.
    const drop = rowDropPlace(layout!, rows, rowSpotAt(layout!, 5, 40)!, { id: "c", slot: 2 }, true);
    expect(drop).toEqual({ place: { before: "a" } });
    await commitRowMove(s.model, selection, info!, true, { rowId: "c", ...(drop as { place: { before: string } }) });
    expect((await s.outbox()).map(({ command }) => command.payload)).toMatchObject([{ id: "c", values: { team: "red" } }, { id: "c", before: "a" }]);
    // The table stays where it was, with "a" as its first line; scrolled up, it shows the row there.
    await vi.waitFor(async () => expect(await shown()).toEqual([["a", null, 1, 3], ["b", "blue", 2, 3]]));
    table.setRange({ start: 0, end: 10 });
    await vi.waitFor(async () => expect(await shown()).toEqual([["c", "red", 0, 3], ["a", null, 1, 3], ["b", "blue", 2, 3]]));
  });

  it("keeps its place among the cards of its column", async () => {
    const s = await open({ groups: async () => answer(["s1", "s2"]), rows: { a: { relation: ["s2"] }, x: { relation: ["s1"] }, b: { relation: ["s2"] } } });
    const board = new KeyedWindows(s.view);
    cleanups.push(async () => board.close());
    board.setRange("s2", { start: 0, end: 10 });
    const shown = async () => {
      await board.settled();
      return places(board.getSnapshot().rows.get("s2")?.values() ?? []);
    };
    await vi.waitFor(async () => expect(await shown()).toEqual([["a", null, 0, 2], ["b", null, 1, 2]]));
    await s.model.setCells(selection, "b", { team: "blue" });
    await vi.waitFor(async () => expect(await shown()).toEqual([["a", null, 0, 2], ["b", "blue", 1, 2]]));
    // And when a change by somebody else arrives right after it.
    s.projection.nextFrames([row("a", null, { relation: ["s2"], team: "red" })]);
    expect(await s.model.refresh(selection)).toBe("current");
    await vi.waitFor(async () => expect(await shown()).toEqual([["a", "red", 0, 2], ["b", "blue", 1, 2]]));
    expect(await s.view.stepOf("b", "up", "s2")).toEqual({ place: { before: "a" }, index: 0, count: 2 });
  });
});

describe("the steps of the menu and of VoiceOver", () => {
  const actions = (step?: RowActions["step"]): RowActions => ({
    open: vi.fn(),
    inspect: vi.fn(),
    createBelow: vi.fn(),
    commit: vi.fn(),
    canEdit: () => true,
    step,
  });
  const order = (menu: ReturnType<typeof rowMenu>) =>
    (JSON.parse(menu.menu) as { id: string; group?: string; disabled?: boolean; subtitle?: string }[]).filter(({ group }) => group === "order");

  it("lead where there is somewhere to go in the column, and say the place", async () => {
    const s = await open({
      groups: async () => answer(["s1", "s2", "s3"]),
      rows: { a: { relation: ["s2"] }, x: {}, b: { relation: ["s2"] }, c: { relation: ["s2"] } },
    });
    const info = await s.info();
    const rows = (await s.view.read(0, 10, "s2"))!.rows;
    expect(rows.map((item) => stepsFor(info, item))).toEqual([
      ["down", "bottom"],
      ["top", "up", "down", "bottom"],
      ["top", "up"],
    ]);
    const step = vi.fn();
    const menu = rowMenu(t, info, rows[1]!, actions(step), "s2", undefined, { omit: ["below"] });
    expect(order(menu).map(({ id }) => id)).toEqual(["order:top", "order:up", "order:down", "order:bottom"]);
    // VoiceOver has the same.
    menu.actions.find(({ label }) => label === t("order.up"))!.run();
    expect(step).toHaveBeenCalledWith(rows[1], "up", "s2");
    expect(await s.view.stepOf("c", "up", "s2")).toEqual({ place: { after: "a" }, index: 1, count: 3 });
    expect(await s.view.stepOf("c", "top", "s2")).toEqual({ place: { before: "a" }, index: 0, count: 3 });
    expect(await s.view.stepOf("a", "bottom", "s2")).toEqual({ place: { after: "c" }, index: 2, count: 3 });
    // The one card of a column has nowhere to go: nothing is offered, and nothing is explained.
    expect(order(rowMenu(t, info, (await s.view.read(0, 10, ""))!.rows[0]!, actions(step), ""))).toEqual([]);
  });

  it("aren't there in a sorted view, which says what it is sorted by", async () => {
    const s = await open({ type: "table", config: { sorts: [{ propertyId: "team", direction: "asc" }] } });
    const info = await s.info();
    expect(canOrder(info)).toBe(false);
    const menu = rowMenu(t, info, (await s.view.read(0, 10))!.rows[0]!, actions(vi.fn()));
    expect(order(menu)).toEqual([expect.objectContaining({ id: "reorder", disabled: true, subtitle: t("order.sortedBy", { names: "Team" }) })]);
    expect(menu.actions.map(({ label }) => label)).not.toContain(t("order.up"));
  });

  it("move a row among the sub-items of its parent, and a parent with them", async () => {
    const s = await open({
      type: "table",
      config: {},
      properties: [title, parent, children],
      rows: { p: { children: ["a", "b"] }, a: { parent: ["p"] }, q: {}, b: { parent: ["p"] } },
    });
    expect(await s.ids()).toEqual(["p", "a", "b", "q"]);
    expect(await s.view.stepOf("b", "up")).toEqual({ place: { before: "a" }, index: 0, count: 2 });
    expect(await s.view.stepOf("a", "up")).toBeUndefined();
    const to = (await s.view.stepOf("p", "bottom"))!;
    expect(to).toEqual({ place: { after: "q" }, index: 1, count: 2 });
    await commitRowMove(s.model, selection, await s.info(), true, { rowId: "p", place: to.place });
    expect(await s.ids()).toEqual(["q", "p", "a", "b"]);
  });

  it("stay among the rows a filter lets through", async () => {
    const s = await open({
      type: "list",
      config: { filters: [{ propertyId: "team", operator: "is", value: "red" }] },
      rows: { x: {}, a: { team: "red" }, y: {}, b: { team: "red" } },
    });
    const to = (await s.view.stepOf("b", "top"))!;
    expect(to.place).toEqual({ before: "a" });
    await commitRowMove(s.model, selection, await s.info(), true, { rowId: "b", place: to.place });
    expect(await s.ids()).toEqual(["b", "a"]);
    expect((await s.outbox()).map(({ command }) => command.payload)).toEqual([{ id: "b", databaseId: "source", values: {}, before: "a" }]);
  });

  it("offer the other groups of a grouped list, but not those of a relation", async () => {
    const s = await open({ type: "list", config: { groupBy: "team" } });
    const info = await s.info();
    const [item] = (await s.view.read(0, 10, "red"))!.rows;
    const move = vi.fn(async () => undefined);
    const ask = (prop: ReturnType<typeof property>) =>
      groupMenu({ t, scheme: "light", info, prop, item: { row: item } as WindowRow, group: "red", rowActions: { ...actions(), move } });
    ask(team)!.run!();
    const [{ options }, chosen] = native.sheet.mock.lastCall as [{ options: string[] }, (index: number) => void];
    expect(options).toEqual(["Blue", "No team", t("common.cancel")]);
    chosen(options.length - 1);
    expect(move).not.toHaveBeenCalled();
    chosen(0);
    await vi.waitFor(() => expect(native.announce).toHaveBeenCalledWith(t("mobileBoard.moved", { name: "Blue" })));
    expect(move).toHaveBeenCalledWith({ rowId: "one", writes: [{ prop: team, previous: "red", value: "blue" }] });
    expect(ask(relation)).toBeUndefined();
  });
});

describe("settings of a view", () => {
  it("tells a condition of a kind this app doesn't have from a wrong one", () => {
    const known = { propertyId: "team", operator: "is", value: "red" };
    expect([known, { ...known, value: undefined }, { ...known, value: "x".repeat(501) }, { ...known, rowIds: [] }, { ...known, categories: ["done"] }].map(foreignFilter)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(
      [{ ...known, operator: "near" }, { ...known, through: "parent" }, { ...known, value: { all: [] } }, { ...known, rowIds: "all" }, { ...known, categories: ["done", "paused"] }, "team", null].map(
        foreignFilter,
      ),
    ).toEqual(Array.from({ length: 7 }, () => true));
  });

  it("refuses a wrong condition, and keeps one of a newer server, also among those that pick the columns", async () => {
    const s = await open({ groups: async () => answer(["s1"]) });
    const set = (config: DatabaseViewInfo["config"]) => s.model.changeView(selection, { kind: "update", id: "view", patch: { config } });
    const newer = { propertyId: "state", operator: "near", value: "open", within: 2 } as never;
    const right = { propertyId: "state", operator: "is", value: "open" } as const;
    const wrong = { ...right, value: "x".repeat(501) };
    await expect(set({ filters: [wrong] })).rejects.toThrow();
    await expect(set({ relatedGroups: { filters: [newer, wrong] } })).rejects.toThrow();
    expect(await s.outbox()).toEqual([]);
    for (const filters of [[newer], [right, newer]]) await set({ relatedGroups: { filters, filterMode: "or" } });
    expect((await s.outbox()).map(({ command }) => command.payload)).toMatchObject([
      { config: { relatedGroups: { filters: [newer], filterMode: "or" } } },
      { config: { relatedGroups: { filters: [right, newer], filterMode: "or" } } },
    ]);
  });

  it("sends a new order of the columns again when only a column went away meanwhile, and asks about anything else", () => {
    const edit = (config: DatabaseViewInfo["config"], original: Record<string, unknown>) =>
      ({
        command: {
          id: "c",
          type: "view.update",
          payload: { id: "view", databaseId: "source", config },
          base: Object.fromEntries(Object.keys(original).map((key) => [key, "old"])),
          dependsOn: [],
        },
        effect: {},
        base_values: original,
      }) as never;
    const now = (fields: Record<string, unknown>) =>
      ({ id: "view", revision: "r", fields: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, { value, revision: "new" }])) }) as never;
    const order = "config:groupOrder";
    const mine = edit({ groupOrder: ["c", "a", "b"] }, { [order]: { value: ["a", "b", "c"] } });
    const again = (fields: Record<string, unknown>) => withoutGoneGroups(mine, now(fields));
    expect(again({ [order]: { value: ["a", "c"] } })).toMatchObject({
      command: { base: { [order]: "new" }, payload: { config: { groupOrder: ["c", "a"] } } },
      effect: { sentAnew: true },
      base_values: { [order]: { value: ["a", "c"] } },
    });
    // The same to this person, who isn't sent all of it: somebody changed the rest.
    expect(again({ [order]: { value: ["a", "b", "c"] } })).toBeUndefined();
    for (const theirs of [{ value: ["c", "a"] }, { value: ["a", "b", "c", "d"] }, { value: [] }, null]) expect(again({ [order]: theirs })).toBeUndefined();
    expect(again({ "config:sorts": { value: [] } })).toBeUndefined();
    const folds = "config:collapsedGroups";
    expect(withoutGoneGroups(edit({ collapsedGroups: ["a", "b"] }, { [folds]: { value: ["a"] } }), now({ [folds]: { value: [] } }))).toMatchObject({
      command: { payload: { config: { collapsedGroups: ["b"] } } },
    });
    const sorts = edit({ sorts: [] }, { "config:sorts": null });
    expect(withoutGoneGroups(sorts, now({ "config:sorts": { value: [{ propertyId: "team", direction: "asc" }] } }))).toBeUndefined();
  });
});
