// The five categories of a status on the iPad, against the real server: options of all five arrive and come back as they
// were, whatever is changed there, and progress, blocked items, groups and filters say what the browser says.
import { afterEach, expect, it } from "vitest";
import { optionContent } from "../../src/database/cells/popover/content";
import { cardMoveWrites } from "../../src/database/model/board";
import { movedOption, newOption, optionGroups } from "../../src/database/schema/options";
import { commitRowMove } from "../../src/database/writes";
import { applyView, groupRows } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { closingOptions, linkProgress } from "../../src/reuse/links";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const t = (key, params) => tIn("en", key, params);
const ids = (list) => list.map(({ id }) => id);
const CATEGORIES = ["backlog", "todo", "in_progress", "done", "cancelled"];
const option = (id, group) => ({ id, name: id, color: "gray", group });
const OPTIONS = [
  option("someday", "backlog"),
  option("open", "todo"),
  option("next", "todo"),
  option("doing", "in_progress"),
  option("shipped", "done"),
  option("dropped", "cancelled"),
];

async function setup() {
  const f = await fixture(cleanup);
  const { browser, instance } = f;
  const workspaceId = await browser.personalWorkspace();
  const made = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Items" })).database;
  const at = `/api/databases/${made.id}`;
  const status = ok(await browser.post(`${at}/properties`, { type: "status", name: "Status", config: { options: OPTIONS } })).property.id;
  ok(await browser.put(`${at}/structure`, { subItems: true, dependencies: true, duplicates: true }));
  const { properties } = ok(await browser.get(`${at}/properties`));
  const role = (name) => properties.find(({ config }) => config.role === name).id;
  const [parent, blockedBy] = [role("parent"), role("blockedBy")];
  const add = async (title, values = {}) => ok(await browser.post(`${at}/rows`, { title, values })).row.id;
  const selection = { databaseId: made.id };
  const viewId = made.views[0].id;
  const { model, engine } = await f.open(await f.connect(browser.cookie));
  const using = async (read, options = { viewId }) => {
    const view = model.openView(selection, options);
    try {
      return await read(view);
    } finally {
      view.close();
    }
  };
  const w = {
    ...{ browser, instance, model, engine, at, status, parent, blockedBy, add, selection, viewId, using },
    start: async () => {
      expect(await engine.sync()).toEqual({ phase: "idle" });
      await follow(model, selection);
    },
    online: async () => {
      instance.setOffline(false);
      expect(await engine.sync()).toEqual({ phase: "idle" });
      expect(await model.refresh(selection)).toBe("current");
      expect(await engine.readNotSent()).toEqual([]);
    },
    web: async () => ok(await browser.get(at)).database,
    stored: async () => (await w.web()).properties.find(({ id }) => id === status).config.options,
    column: async () => (await model.readColumns(selection)).properties.find(({ id }) => id === status),
    async edit(make) {
      const expected = await w.column();
      return model.changeProperty(selection, { kind: "update", expected, config: { ...expected.config, options: make(expected.config.options) } });
    },
    setView: async (patch) => ok(await browser.patch(`${at}/views/${viewId}`, patch)),
  };
  return w;
}

it("an iPad that changes one option leaves all five categories and every item as they were", async () => {
  const w = await setup();
  const rows = {};
  for (const { id } of OPTIONS) rows[id] = await w.add(id, { [w.status]: id });
  await w.start();
  expect((await w.column()).config.options).toEqual(OPTIONS);
  // What is there to choose and to edit: all of it, in the order of the categories.
  expect(optionContent(await w.column(), ["dropped"], "light", t, false).sections.map(({ title, items }) => [title, ids(items)])).toEqual([
    ["Backlog", ["someday"]],
    ["To do", ["open", "next"]],
    ["In progress", ["doing"]],
    ["Done", ["shipped"]],
    ["Cancelled", ["dropped"]],
  ]);
  expect(optionGroups(true, OPTIONS).map(({ group }) => group)).toEqual(CATEGORIES);

  for (const offline of [false, true]) {
    w.instance.setOffline(offline);
    const name = offline ? "Started" : "Under way";
    await w.edit((list) => list.map((one) => (one.id === "doing" ? { ...one, name } : one)));
    await w.online();
    expect(await w.stored()).toEqual(OPTIONS.map((one) => (one.id === "doing" ? { ...one, name } : one)));
  }
  // Also where the whole list is put together again, or gets one more.
  await w.edit((list) => movedOption(true, list, "next", -1));
  await w.edit((list) => [...list, newOption("Rejected", list, "aaaaaaaa-0000", "cancelled")]);
  await w.online();
  expect((await w.stored()).map(({ id, group }) => [id, group])).toEqual([
    ["someday", "backlog"],
    ["next", "todo"],
    ["open", "todo"],
    ["doing", "in_progress"],
    ["shipped", "done"],
    ["dropped", "cancelled"],
    ["aaaaaaaa", "cancelled"],
  ]);
  const { rows: after } = await w.web();
  for (const [id, row] of Object.entries(rows)) expect(after.find((one) => one.id === row).values[w.status]).toBe(id);
}, 60_000);

it("a cancelled item holds nobody up and isn't in the progress, also without a connection", async () => {
  const w = await setup();
  const top = await w.add("Top");
  const kids = [];
  for (const id of ["shipped", "shipped", "dropped", "open"]) kids.push(await w.add(id, { [w.parent]: [top], [w.status]: id }));
  const blocker = await w.add("Blocker", { [w.status]: "open" });
  const waiting = await w.add("Waiting", { [w.blockedBy]: [blocker] });
  await w.start();
  const blocked = () => w.using(async (view) => (await view.read(0, 100)).rows.filter(({ blockers }) => blockers).map(({ row }) => row.id));
  const links = (row, role) => w.using(async (view) => (await view.readRowWindow(row)).links.find((group) => group.role === role).rows, { rowPageId: row });
  expect(linkProgress(await links(top, "children"))).toEqual({ done: 2, total: 3 });
  expect(await blocked()).toEqual([waiting]);

  w.instance.setOffline(true);
  await w.model.setCells(w.selection, blocker, { [w.status]: "dropped" });
  await w.model.setCells(w.selection, kids[3], { [w.status]: "shipped" });
  expect(await blocked()).toEqual([]);
  expect(await links(waiting, "blockedBy")).toMatchObject([{ id: blocker, done: false, cancelled: true }]);
  expect((await links(waiting, "blockedBy"))[0].holdsUp).toBeFalsy();
  expect(linkProgress(await links(top, "children"))).toEqual({ done: 3, total: 3 });
  await w.online();
  expect(await blocked()).toEqual([]);
  // A duplicate can be closed either way.
  const { properties, rows } = await w.web();
  expect(ids(closingOptions(properties, rows.find(({ id }) => id === top).values))).toEqual(["shipped", "dropped"]);
}, 60_000);

it("a view by category that is filtered on “not closed” shows what the browser shows, and takes a card", async () => {
  const w = await setup();
  for (const { id } of OPTIONS) await w.add(id, { [w.status]: id });
  await w.add("none");
  const config = { groupBy: w.status, groupCategories: true, filters: [{ propertyId: w.status, operator: "is_not", categories: ["done", "cancelled"] }] };
  await w.setView({ type: "board", config });
  await w.start();
  const board = () =>
    w.using(async (view) => {
      const { groups } = (await view.read(0, 0)).info;
      const shown = [];
      for (const { key } of groups) shown.push([key, (await view.read(0, 100, key)).rows.map(({ row }) => row.title)]);
      return shown;
    });
  const web = async () => {
    const data = await w.web();
    const prop = data.properties.find(({ id }) => id === w.status);
    return groupRows(prop, applyView(data, config), data, undefined, undefined, undefined, true).map(({ key, rows }) => [key, rows.map(({ title }) => title)]);
  };
  const expected = [
    ["$backlog", ["someday"]],
    ["$todo", ["open", "next"]],
    ["$in_progress", ["doing"]],
    ["$done", []],
    ["$cancelled", []],
    ["", ["none"]],
  ];
  expect(await web()).toEqual(expected);
  expect(await board()).toEqual(expected);
  // A card dropped on "Cancelled" gets the first option of it, and leaves the view.
  w.instance.setOffline(true);
  await w.using(async (view) => {
    const { rows, info } = await view.read(0, 100, "$in_progress");
    const { row } = rows[0];
    const writes = cardMoveWrites(row, { prop: await w.column(), from: "$in_progress", to: "$cancelled" }, undefined, info.schema.properties);
    expect(writes.map(({ value }) => value)).toEqual(["dropped"]);
    await commitRowMove(w.model, w.selection, info, true, { rowId: row.id, writes });
  });
  const left = expected.map(([key, titles]) => [key, titles.filter((title) => title !== "doing")]);
  expect(await board()).toEqual(left);
  await w.online();
  expect(await board()).toEqual(left);
  expect(await web()).toEqual(left);
}, 60_000);
