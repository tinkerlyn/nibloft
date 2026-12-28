import { afterEach, describe, expect, it } from "vitest";
import { calendarLayout, cellCapacity, shownInCell } from "../../src/database/calendar/layout";
import { calendarTitle, timeText } from "../../src/database/calendar/format";
import { createDatabaseRow } from "../../src/database/writes";
import type { RowCreate, ViewInfo } from "../../src/database/model";
import {
  calendarDayKey,
  calendarPlacement,
  calendarProperty,
  calendarRange,
  canReschedule,
  isCalendarDayKey,
  moveDate,
  stepAnchor,
} from "../../src/database/model/calendar";
import { groupingColumns } from "../../src/database/model/layout";
import { describeViewFailure } from "../../src/database/view-config/notSent";
import { windowCount } from "../../src/database/windows/keyed";
import { tIn, type DatabaseRow, type DatabaseViewInfo, type MobileDatabaseFrame } from "../../src/reuse/database";
import type { NotSent } from "../../src/sync";
import { at, device, fakeProjection, follow, property, row, selection } from "./fixture";

const t = tIn.bind(null, "en");
const title = property("title", "title", "Name");
const notes = property("notes", "text", "Notes");
const due = property("due", "date", "Due");
const shipped = property("shipped", "date", "Shipped");
const created = property("created", "created_time", "Created");
const record = (values: Record<string, unknown>): DatabaseRow => ({ id: "r", title: "R", values: values as never }) as unknown as DatabaseRow;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

describe("calendar days", () => {
  it("shows whole weeks from the first day of the month's first week, Monday or Sunday first", () => {
    const monday = calendarRange("2026-12-19", "month", 1);
    expect([monday[0], monday.at(-1), monday.length]).toEqual(["2026-11-30", "2027-01-03", 35]);
    const sunday = calendarRange("2026-12-19", "month", 0);
    expect([sunday[0], sunday.at(-1), sunday.length]).toEqual(["2026-11-29", "2027-01-02", 35]);
    // A month over six weeks: May 2027 starts on a Saturday.
    expect(calendarRange("2027-05-10", "month", 1).length).toBe(42);
    expect(calendarRange("2026-12-19", "week", 1)).toEqual(["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"]);
    expect(calendarRange("2026-12-19", "week", 0)[0]).toBe("2026-12-13");
  });

  it("moves a month or a week at a time, and names the month or week as the web does", () => {
    expect(stepAnchor("2026-12-19", "month", 1)).toBe("2027-01-01");
    expect(stepAnchor("2026-12-19", "month", -1)).toBe("2026-11-01");
    expect(stepAnchor("2026-12-19", "week", 1)).toBe("2026-12-26");
    expect(stepAnchor("2027-01-01", "week", -1)).toBe("2026-12-25");
    expect(calendarTitle("en-GB", "month", "2026-12-19", [])).toBe("December 2026");
    expect(calendarTitle("en-GB", "week", "2026-12-19", calendarRange("2026-12-19", "week", 1))).toBe("14 Dec – 20 Dec 2026");
  });

  it("places rows by the chosen date property, or else the first date, then a created or edited time", () => {
    expect(calendarProperty([title, notes, due, shipped], {})?.id).toBe("due");
    expect(calendarProperty([title, due, shipped], { dateProperty: "shipped" })?.id).toBe("shipped");
    expect(calendarProperty([title, due, shipped], { dateProperty: "notes" })?.id).toBe("due");
    expect(calendarProperty([title, created], {})?.id).toBe("created");
    expect(calendarProperty([title, notes], {})).toBeUndefined();
    expect(canReschedule(due)).toBe(true);
    expect(canReschedule(created)).toBe(false);
    expect(canReschedule({ ...due, pending: true })).toBe(false);
    expect(isCalendarDayKey(calendarDayKey("2026-12-19"))).toBe(true);
    expect(isCalendarDayKey("2026-12-19")).toBe(false);
  });

  it("places a date on the same day in every time zone, a range on each of its days, and keeps times", () => {
    expect(calendarPlacement(due, record({ due: { start: "2026-12-19", end: null } }))).toEqual({
      first: "2026-12-19",
      last: "2026-12-19",
      start: null,
      end: null,
    });
    expect(calendarPlacement(due, record({ due: { start: "2026-12-30T09:00", end: "2027-01-02T17:30" } }))).toEqual({
      first: "2026-12-30",
      last: "2027-01-02",
      start: "2026-12-30T09:00",
      end: "2027-01-02T17:30",
    });
    expect(calendarPlacement(due, record({})).first).toBeUndefined();
    expect(timeText("en-GB", "2026-12-19")).toBeNull();
    expect(timeText("en-GB", "2026-12-19T09:05")).toBe("09:05");
  });
});

describe("rescheduling", () => {
  it("shifts a date or range by days and keeps its times, as the web's drop does", () => {
    expect(moveDate({ start: "2026-12-19", end: null }, 3)).toEqual({ start: "2026-12-22", end: null });
    expect(moveDate({ start: "2026-12-30T09:00", end: "2027-01-02T17:30" }, 2)).toEqual({ start: "2027-01-01T09:00", end: "2027-01-04T17:30" });
    expect(moveDate({ start: "2027-03-01", end: "2027-03-03" }, -1)).toEqual({ start: "2027-02-28", end: "2027-03-02" });
    expect(moveDate({ start: "2026-12-19" }, 1)).toEqual({ start: "2026-12-20", end: null });
  });

  it("adds a row on a day with that date over the view's own defaults", async () => {
    const view: DatabaseViewInfo = { id: "cal", name: "Calendar", type: "calendar", position: 0, config: {} };
    const info = {
      schema: { type: "schema", databaseId: "source", properties: [title, due], role: "full" },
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
      partial: false,
    } satisfies ViewInfo;
    const created: RowCreate[] = [];
    const model = { createRow: async (_: unknown, input: RowCreate) => void created.push(input) };
    await createDatabaseRow(model as never, selection, info, "me", 1, () => "new", { values: { due: { start: "2027-01-05", end: null } } });
    expect(created[0]).toMatchObject({ id: "new", values: { due: { start: "2027-01-05", end: null } } });
  });

  it("names a refused date property or calendar change in Changes not sent", () => {
    const failure = { reason: "conflict", values: { "config:dateProperty": { intent: "shipped" } } } as unknown as NotSent;
    const command = { type: "view.update", payload: {} } as never;
    expect(describeViewFailure(failure, command, "Calendar", t).label).toBe("Date");
  });
});

describe("calendar grid", () => {
  it("fits the rows a day can show, keeps one place for “+N more”, and lists the days at the largest text sizes", () => {
    const metrics = calendarLayout({ width: 980, height: 900 }, 60, 5, 1, "month");
    expect(metrics.agenda).toBe(false);
    expect(metrics.scrolls).toBe(false);
    const capacity = cellCapacity(metrics);
    expect(capacity).toBeGreaterThanOrEqual(3);
    expect(shownInCell(capacity, capacity)).toBe(capacity);
    expect(shownInCell(capacity + 5, capacity)).toBe(capacity - 1);
    expect(calendarLayout({ width: 980, height: 900 }, 60, 5, 1.7, "month").agenda).toBe(true);
    expect(calendarLayout({ width: 420, height: 900 }, 60, 5, 1, "month").agenda).toBe(true);
    // Too short for its weeks: the month scrolls rather than squeezing the days.
    expect(calendarLayout({ width: 980, height: 300 }, 60, 6, 1, "month").scrolls).toBe(true);
  });
});

describe("calendar view in the device's database", () => {
  async function open(config: DatabaseViewInfo["config"], values: Record<string, Record<string, unknown>>) {
    const frames: MobileDatabaseFrame[] = [
      { type: "schema", databaseId: selection.databaseId, properties: [title, notes, due, shipped], role: "full" },
      { type: "view", view: { id: "cal", type: "calendar", name: "Calendar", position: 0, config } },
      ...Object.entries(values).map(([id, cells], index, all) => row(id, index ? all[index - 1]![0] : null, cells as never)),
    ];
    const replica = await device(fakeProjection(frames).transport);
    cleanups.push(replica.close);
    await follow(replica.model);
    return replica.model;
  }

  it("puts each row on the days of its date in the view's order, and leaves rows without a date out", async () => {
    const model = await open(
      { sorts: [{ propertyId: "title", direction: "asc" }] },
      {
        b: { due: { start: "2026-12-19", end: null } },
        a: { due: { start: "2026-12-18T22:30", end: "2026-12-20T08:00" } },
        c: { due: { start: "2026-12-21", end: null } },
        none: {},
      },
    );
    const view = model.openView(selection, { weekStartsOn: 1 });
    const info = (await view.read(0, 0))!.info;
    expect(info.cells).toEqual({
      [calendarDayKey("2026-12-18")]: 1,
      [calendarDayKey("2026-12-19")]: 2,
      [calendarDayKey("2026-12-20")]: 1,
      [calendarDayKey("2026-12-21")]: 1,
    });
    expect(windowCount(info, calendarDayKey("2026-12-19"))).toBe(2);
    expect(windowCount(info, calendarDayKey("2026-12-25"))).toBe(0);
    const ids = async (day: string) => (await view.read(0, 10, calendarDayKey(day)))?.rows.map((entry) => entry.row.title || entry.row.id);
    const titles = (await view.read(0, 10))!.rows.map((entry) => entry.row.id);
    expect(titles).toContain("none");
    expect((await view.read(0, 10, calendarDayKey("2026-12-19")))?.rows.map((entry) => entry.row.id)).toEqual(["a", "b"]);
    expect(await ids("2026-12-22")).toEqual([]);
    view.close();
  });

  it("places rows by the view's chosen date property, which the layout waits for", async () => {
    const model = await open({ dateProperty: "shipped" }, { one: { due: { start: "2026-12-01", end: null }, shipped: { start: "2026-12-05", end: null } } });
    const view = model.openView(selection, { weekStartsOn: 1 });
    const info = (await view.read(0, 0))!.info;
    expect(Object.keys(info.cells ?? {})).toEqual([calendarDayKey("2026-12-05")]);
    expect(groupingColumns(info.view, info.schema.properties)).toEqual(["shipped"]);
    view.close();
  });
});
