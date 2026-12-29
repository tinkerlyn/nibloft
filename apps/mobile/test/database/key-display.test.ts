// Where a row's key (WEB-12) is written, and how the pickers find a row by it.
import { afterEach, expect, it, vi } from "vitest";
import { cardValues } from "../../src/database/cards/values";
import { cellFormat, formatCell, rowKey } from "../../src/database/cells/core/value";
import { offeredRows } from "../../src/database/model/filterRows";
import { choiceNames, relationWindowSize } from "../../src/database/model/relationChoices";
import type { RowFrame } from "../../src/database/model/types";
import type { MobileDatabaseFrame } from "../../src/reuse/database";
import { device, fakeProjection, follow, opened, property, relation as relationOf, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const title = property("title", "title", "Name");
const id = property("ref", "unique_id", "ID", { numberBy: { relationPropertyId: "project", keyPropertyId: "key" } });
const link = { ...relationOf, config: { databaseId: target.databaseId } };
const schema = (databaseId: string, properties = [title, id]): MobileDatabaseFrame => ({ type: "schema", databaseId, database: opened, properties, role: "full" });
function item(rowId: string, after: string | null, number: number, key?: string, formerKeys?: string[], label = `Item ${rowId}`): RowFrame {
  const frame = row(rowId, after, { ref: number });
  return { ...frame, row: { ...frame.row, title: label, ...(key && { keys: { ref: key } }) }, ...(formerKeys && { formerKeys }) } as RowFrame;
}
const bugs = [item("a", null, 1, "WEB-1"), item("b", "a", 12, "WEB-12", ["APP-3"]), item("c", "b", 3, "OPS-3"), item("d", "c", 4)];

async function setup(own: MobileDatabaseFrame[], whole?: MobileDatabaseFrame[]) {
  const projection = fakeProjection(own);
  const local = await device(projection.transport);
  cleanup.push(local.close);
  await follow(local.model);
  if (whole) {
    projection.snapshot(target.databaseId, whole);
    await follow(local.model, target);
  }
  return { ...local, projection };
}

const format = cellFormat("en", "dmy", {
  people: {},
  related: {
    b: { title: "Login fails", databaseId: target.databaseId, icon: null, keys: { ref: "WEB-12" } },
    d: { title: "No key", databaseId: target.databaseId, icon: null },
  },
  rollupTargets: {},
} as never);

it("writes the key in a cell, on a card and before the title of a linked row, and VoiceOver says it without the hyphen", () => {
  expect(formatCell(id, 12, format, undefined, "WEB-12")).toBe("WEB-12");
  expect(formatCell(id, 12, { ...format, spoken: true }, undefined, "WEB-12")).toBe("WEB 12");
  // Not numbered yet, or without a project: as on the web.
  expect(formatCell(id, null, format)).toBe("");
  expect(formatCell(property("ref", "unique_id", "ID", { prefix: "TASK" }), 5, format)).toBe("TASK-5");
  expect(formatCell(link, ["b", "d"], format)).toBe("WEB-12 Login fails, No key");
  expect(formatCell(link, ["b"], { ...format, spoken: true })).toContain("WEB 12");
  const own = bugs[1]!.row;
  expect(cardValues({ row: { row: own, marks: {} } } as never, [id], format, undefined, (key) => key)).toMatchObject([{ text: "WEB-12", spoken: "WEB 12" }]);
  expect(rowKey(own, [title, id])).toBe("WEB-12");
  expect(rowKey(bugs[3]!.row, [title])).toBe("");
});

it("has the key of a linked row in a table, from its copy and from what came with the source", async () => {
  const mine = row("one", null, { [link.id]: ["b"] });
  const label = { title: "Login fails", databaseId: target.databaseId, icon: null };
  const related: MobileDatabaseFrame = {
    type: "relatedRow",
    databaseId: target.databaseId,
    raw: { id: "b", title: "Login fails", values: { ref: 12 }, keys: { ref: "WEB-12" } },
    label,
  } as MobileDatabaseFrame;
  const { model, projection } = await setup([schema(selection.databaseId, [title, link]), mine, related]);
  const shown = model.openView(selection);
  try {
    expect((await shown.read())!.related.b).toMatchObject({ title: "Login fails", keys: { ref: "WEB-12" } });
    // It moves to another project: only the related row comes.
    projection.nextFrames([{ ...related, raw: { id: "b", title: "Login fails", values: { ref: 4 }, keys: { ref: "APP-4" } } } as MobileDatabaseFrame]);
    await model.refresh(selection);
    expect((await shown.read())!.related.b).toMatchObject({ keys: { ref: "APP-4" } });
  } finally {
    shown.close();
  }
});

it("finds a row to link by its key, whose very key it is first, and by one it had before", async () => {
  const many = Array.from({ length: relationWindowSize + 5 }, (_, i) => item(`m${100 + i}`, i ? `m${99 + i}` : "d", 100 + i, `WEB-${100 + i}`));
  const named = item("z", many.at(-1)!.row.id, 90, "OPS-90", undefined, "About WEB-1");
  const { model } = await setup([schema(selection.databaseId, [title, link])], [schema(target.databaseId), ...bugs, ...many, named]);
  const choices = async (text: string, offset = 0) => (await model.readRelationChoices(selection, link.id, { text, offset }))!;
  const ids = async (text: string) => (await choices(text)).rows.map((entry) => entry.id);
  expect((await choices("web-12")).rows.slice(0, 1)).toEqual([{ id: "b", title: "Item b", key: "WEB-12" }]);
  expect(await ids("APP-3")).toEqual(["b"]);
  expect(await ids("ops")).toEqual(["c", "z"]);
  // Every row comes once over the pages, the exact one first.
  const pages = [await choices("WEB-1"), await choices("WEB-1", relationWindowSize)];
  const all = pages.flatMap(({ rows }) => rows.map((entry) => entry.id));
  expect(all[0]).toBe("a");
  expect(new Set(all).size).toBe(all.length);
  expect(all).toHaveLength(2 + many.length + 1);
  expect(pages.map(({ more }) => more)).toEqual([true, false]);
  expect((await choices("item d")).rows).toEqual([{ id: "d", title: "Item d", key: "4" }]);
  expect(choiceNames({ id: "b", title: "Login", key: "WEB-12" }, "Untitled")).toEqual({ title: "WEB-12 Login", spoken: "WEB 12, Login" });
  expect(choiceNames({ id: "b", title: " " }, "Untitled")).toEqual({ title: "Untitled" });
});

it("offers a row for a filter by a key it had before, also when it was renamed here", async () => {
  const { model } = await setup([schema(selection.databaseId, [title, link])], [schema(target.databaseId), ...bugs]);
  const read = async (text: string) => offeredRows(await model.readFilterRows(selection, link.id), text);
  expect((await read("app-3")).rows).toMatchObject([{ id: "b", key: "WEB-12" }]);
  expect((await read("APP-")).rows).toEqual([]);
  await model.setCells(target, "b", { title: "Renamed here" });
  const source = await model.readFilterRows(selection, link.id);
  expect(offeredRows(source, "APP-3").rows).toMatchObject([{ id: "b", title: "Renamed here", key: "WEB-12" }]);
  // The server's answer doesn't list a row renamed here by its old title: this iPad adds it.
  expect(offeredRows(source, "APP-3", [], { text: "APP-3", rows: [], more: false }).rows).toMatchObject([{ id: "b", title: "Renamed here" }]);
});
