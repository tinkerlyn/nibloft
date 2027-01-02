import { afterEach, describe, expect, it } from "vitest";
import { timelineArrows } from "../../src/database/timeline/arrows";
import { barBox, timelineLayout } from "../../src/database/timeline/layout";
import { rowMenu, type RowActions } from "../../src/database/rowActions";
import type { ViewInfo, ViewRow } from "../../src/database/model";
import { describeViewFailure } from "../../src/database/view-config/notSent";
import { isNativeView, nativeViewTypes } from "../../src/database/view-config/command";
import { tIn, VIEW_TYPES, type DatabaseRow, type DatabaseViewInfo, type MobileDatabaseFrame } from "../../src/reuse/database";
import type { NotSent } from "../../src/sync";
import { device, fakeProjection, follow, property, row, selection } from "./fixture";

const t = tIn.bind(null, "en");
const title = property("title", "title", "Name");
const due = property("due", "date", "Due");
const parent = property("parent", "relation", "Parent", { databaseId: selection.databaseId, twinPropertyId: "children", role: "parent" });
const children = property("children", "relation", "Sub-items", { databaseId: selection.databaseId, twinPropertyId: "parent", role: "children" });
const blockedBy = property("blockedBy", "relation", "Blocked by", { databaseId: selection.databaseId, twinPropertyId: "blocks", role: "blockedBy" });
const blocks = property("blocks", "relation", "Blocking", { databaseId: selection.databaseId, twinPropertyId: "blockedBy", role: "blocks" });

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe("timeline layout", () => {
  it("uses the web's scales, fits a row list beside the bars, and lists rows at the largest text sizes", () => {
    const week = timelineLayout(900, "week", 1);
    expect([week.px, week.span]).toEqual([14, 140]);
    expect(week.rowHeight).toBeGreaterThanOrEqual(44);
    expect(week.titleWidth).toBe(220);
    expect(timelineLayout(400, "day", 1).titleWidth).toBe(120);
    expect(timelineLayout(900, "month", 1.7).agenda).toBe(true);
    expect(barBox("2026-12-12", ["2026-12-14", "2026-12-16"], 14)).toEqual({ left: 28, width: 42 });
    // A one-day bar is a day wide, at least.
    expect(barBox("2026-12-12", ["2026-12-12", "2026-12-12"], 4)).toEqual({ left: 0, width: 4 });
  });

  it("draws an arrow from the end of a bar to the start of each bar waiting on it, red when late, only between bars shown", () => {
    const bars = new Map([
      ["a", { index: 0, left: 100, right: 140 }],
      ["b", { index: 2, left: 160, right: 200 }],
      ["c", { index: 3, left: 120, right: 150 }],
    ]);
    const arrows = timelineArrows(
      [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "a", to: "hidden" },
      ],
      bars,
      40,
    );
    const [onTime, late] = arrows.get("a")!;
    expect(arrows.get("a")).toHaveLength(2);
    expect(onTime).toMatchObject({ key: "a>b", late: false, tip: { x: 159, y: 100 } });
    // Right, down to b's line, right again: three straight pieces drawn in a's line.
    expect(onTime!.segments).toHaveLength(3);
    expect(onTime!.segments[1]).toMatchObject({ top: 20, height: 80 });
    expect(late).toMatchObject({ key: "a>c", late: true });
    expect(late!.segments).toHaveLength(5);
  });
});

describe("timeline rows", () => {
  it("is a native view, as every view type now is, so no view falls back to a table", () => {
    expect(isNativeView("timeline")).toBe(true);
    expect([...nativeViewTypes].sort()).toEqual([...VIEW_TYPES].sort());
  });

  it("names a refused scale change in Changes not sent", () => {
    const failure = { reason: "conflict", values: { "config:timelineScale": { intent: "month" } } } as unknown as NotSent;
    expect(describeViewFailure(failure, { type: "view.update", payload: {} } as never, "Timeline", t).label).toBe("Layout");
  });

  it("offers “Add a sub-item” in a row's menu when sub-items are on and rows can be created", () => {
    const info = { schema: { role: "editor", properties: [title, parent, children] }, canCreate: true, canEditCells: true } as unknown as ViewInfo;
    const viewRow = { row: { id: "r", title: "R", values: {} } as unknown as DatabaseRow, marks: {}, depth: 0, childCount: 0, context: false } as ViewRow;
    const added: string[] = [];
    const actions = {
      open() {},
      inspect() {},
      createBelow() {},
      commit: async () => {},
      canEdit: () => true,
      addSubItem: (r: DatabaseRow) => added.push(r.id),
    } as RowActions;
    const menu = rowMenu(t, info, viewRow, actions);
    expect(JSON.parse(menu.menu).map((item: { id: string }) => item.id)).toContain("subItem");
    menu.run("subItem");
    expect(added).toEqual(["r"]);
    const off = { ...info, schema: { role: "editor", properties: [title] } } as unknown as ViewInfo;
    expect(JSON.parse(rowMenu(t, off, viewRow, actions).menu).map((item: { id: string }) => item.id)).not.toContain("subItem");
  });
});

describe("timeline view in the device's database", () => {
  async function open(config: DatabaseViewInfo["config"], values: Record<string, Record<string, unknown>>) {
    const frames: MobileDatabaseFrame[] = [
      { type: "schema", databaseId: selection.databaseId, properties: [title, due, parent, children, blockedBy, blocks], role: "full" },
      { type: "view", view: { id: "time", type: "timeline", name: "Timeline", position: 0, config } },
      ...Object.entries(values).map(([id, cells], index, all) => row(id, index ? all[index - 1]![0] : null, cells as never)),
    ];
    const replica = await device(fakeProjection(frames).transport);
    cleanups.push(replica.close);
    await follow(replica.model);
    return replica.model;
  }

  it("shows rows flat in the view's order, as the web timeline does, with their dates, parents and dependencies", async () => {
    const model = await open(
      {},
      {
        launch: { due: { start: "2026-12-10", end: "2026-12-12" }, children: ["prep"], blocks: ["party"] },
        prep: { due: { start: "2026-12-08", end: null }, parent: ["launch"] },
        party: { due: { start: "2026-12-13", end: null }, blockedBy: ["launch"] },
        later: {},
      },
    );
    const view = model.openView(selection, { weekStartsOn: 1 });
    const window = (await view.read(0, 10))!;
    expect(window.rows.map((entry) => [entry.row.id, entry.depth])).toEqual([
      ["launch", 0],
      ["prep", 0],
      ["party", 0],
      ["later", 0],
    ]);
    expect(window.rows.find((entry) => entry.row.id === "party")?.row.values.blockedBy).toEqual(["launch"]);
    view.close();
  });
});
