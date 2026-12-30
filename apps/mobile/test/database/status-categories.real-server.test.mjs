// The five categories of a status on the iPad, against the real server: options of all five arrive and come back as they
// were, whatever is changed there, and progress, blocked items, groups and filters say what the browser says.
import { afterEach, expect, it } from "vitest";
import { optionContent } from "../../src/database/cells/popover/content";
import { cardMoveWrites } from "../../src/database/model/board";
import { movedOption, newOption, optionGroups } from "../../src/database/schema/options";
import { commitRowMove } from "../../src/database/writes";
import { applyView, groupedBy, groupRows } from "../../src/reuse/database";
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

it("an option of a category this app doesn't know keeps it, whatever is done to the options here", async () => {
  // As with a server that is newer than the app: "paused" stands for its sixth category.
  const w = await setup();
  const rows = {};
  for (const { id } of OPTIONS) rows[id] = await w.add(id, { [w.status]: id });
  const sql = w.instance.app.db.$client;
  const config = JSON.parse(sql.prepare("SELECT config FROM database_properties WHERE id = ?").pluck().get(w.status));
  config.options.find(({ id }) => id === "next").group = "paused";
  sql.prepare("UPDATE database_properties SET config = ? WHERE id = ?").run(JSON.stringify(config), w.status);
  await w.start();
  const known = async () => (await w.column()).config.options;
  // Shown where options without a category are, in the editor and to choose from.
  expect(ids(optionGroups(true, await known()).find(({ group }) => group === "todo").options)).toEqual(["open", "next"]);
  expect(ids(optionContent(await w.column(), [], "light", t, false).sections.find(({ title }) => title === "To do").items)).toEqual(["open", "next"]);

  const change = (id, patch) => (list) => list.map((one) => (one.id === id ? { ...one, ...patch } : one));
  const commands = {
    add: (list) => [...list, newOption("Later", list, "aaaaaaaa-0000", "todo")],
    rename: change("open", { name: "Ready" }),
    colour: change("open", { color: "pink" }),
    category: change("open", { group: "in_progress" }),
    "category back": change("open", { group: "todo" }),
    "order of another": (list) => movedOption(true, list, "open", 1) ?? movedOption(true, list, "open", -1),
    "its own order": (list) => movedOption(true, list, "next", 1) ?? movedOption(true, list, "next", -1),
    "its own name and colour": change("next", { name: "Waiting", color: "red" }),
    "delete another": (list) => list.filter(({ id }) => id !== "dropped"),
  };
  for (const [name, edit] of Object.entries(commands)) {
    const before = await known();
    const wanted = edit(before);
    expect(wanted, name).toBeDefined();
    expect(ids(wanted), name).toContain("next");
    await w.edit(() => wanted);
    await w.online();
    const stored = await w.stored();
    expect(new Set(ids(stored)), name).toEqual(new Set(ids(wanted)));
    expect(stored.find(({ id }) => id === "next").group, name).toBe("paused");
    expect(stored, name).toEqual(await known());
  }
  // And all of them at once, waiting for the connection.
  w.instance.setOffline(true);
  for (const [name, edit] of [["add", (list) => [...list, newOption("Someday", list, "bbbbbbbb-0000", "backlog")]], ["order", (list) => movedOption(true, list, "next", 1) ?? movedOption(true, list, "next", -1)], ["rename", change("doing", { name: "Now" })]])
    expect(await w.edit(edit), name).toBeDefined();
  await w.online();
  const stored = await w.stored();
  expect(stored.find(({ id }) => id === "next")).toEqual({ id: "next", name: "Waiting", color: "red", group: "paused" });
  expect(ids(stored)).toEqual(expect.arrayContaining(["bbbbbbbb", "aaaaaaaa", "doing"]));
  const { rows: after } = await w.web();
  for (const [id, row] of Object.entries(rows)) expect(after.find((one) => one.id === row).values[w.status], id).toBe(id === "dropped" ? null : id);

  // It is moved to a category of this app, or deleted, only when somebody asks for that.
  await w.edit(change("next", { group: "done" }));
  await w.online();
  expect((await w.stored()).find(({ id }) => id === "next").group).toBe("done");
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
  // A view that is open follows when only the way of grouping changes.
  await w.using(async (view) => {
    const keys = async () => (await view.read(0, 0)).info.groups.map(({ key }) => key);
    expect(await keys()).toEqual(expected.map(([key]) => key));
    await w.setView({ config: { groupBy: w.status, filters: config.filters } });
    await w.online();
    expect(await keys()).toEqual([...ids(OPTIONS), ""]);
  });
}, 60_000);

it("a view set to categories on the iPad, also offline, is stored as the browser stores it and shows the same there", async () => {
  const w = await setup();
  for (const { id } of OPTIONS) await w.add(id, { [w.status]: id });
  await w.setView({ type: "board", config: { groupBy: w.status, groupOrder: ["open"], collapsedGroups: ["open"] } });
  await w.start();
  const filters = [{ propertyId: w.status, operator: "is_not", categories: ["done", "cancelled"] }];
  const { config: before } = (await w.web()).views[0];
  // As the settings of the view send it: what `groupedBy` leaves undefined is no part of the edit.
  const wanted = { ...before, ...groupedBy("groupBy", await w.column(), { type: "board", databaseId: w.selection.databaseId }, true), filters };
  const patch = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => value !== undefined && value !== before[key]));
  const shown = () =>
    w.using(async (view) => {
      const { groups } = (await view.read(0, 0)).info;
      const list = [];
      for (const { key } of groups) list.push([key, (await view.read(0, 100, key)).rows.map(({ row }) => row.title)]);
      return list;
    });
  w.instance.setOffline(true);
  await w.model.changeView(w.selection, { kind: "update", id: w.viewId, patch: { config: patch } });
  const expected = [["$backlog", ["someday"]], ["$todo", ["open", "next"]], ["$in_progress", ["doing"]], ["$done", []], ["$cancelled", []], ["", []]];
  expect(await shown()).toEqual(expected);
  await w.online();
  expect(await shown()).toEqual(expected);
  const data = await w.web();
  const { config } = data.views[0];
  expect(config).toEqual(JSON.parse(JSON.stringify(wanted)));
  const prop = data.properties.find(({ id }) => id === w.status);
  expect(groupRows(prop, applyView(data, config), data, config.groupOrder, undefined, undefined, true).map(({ key, rows }) => [key, rows.map(({ title }) => title)])).toEqual(expected);

  // Back to the options: nothing of the categories stays behind.
  await w.model.changeView(w.selection, { kind: "update", id: w.viewId, patch: { unsetConfig: ["groupCategories"] } });
  await w.online();
  expect((await w.web()).views[0].config).not.toHaveProperty("groupCategories");
}, 60_000);

it("an option moved to “Cancelled” on the iPad releases what waited for it and leaves the progress at once, also offline", async () => {
  const w = await setup();
  const top = await w.add("Top");
  for (const id of ["shipped", "open", "next"]) await w.add(id, { [w.parent]: [top], [w.status]: id });
  const blocker = await w.add("Blocker", { [w.status]: "open" });
  const waiting = await w.add("Waiting", { [w.blockedBy]: [blocker] });
  await w.start();
  const blocked = () => w.using(async (view) => (await view.read(0, 100)).rows.filter(({ blockers }) => blockers).map(({ row }) => row.id));
  const progress = () =>
    w.using(async (view) => linkProgress((await view.readRowWindow(top)).links.find(({ role }) => role === "children").rows), { rowPageId: top });
  expect([await blocked(), await progress()]).toEqual([[waiting], { done: 1, total: 3 }]);
  w.instance.setOffline(true);
  await w.edit((list) => list.map((one) => (one.id === "open" ? { ...one, group: "cancelled" } : one)));
  expect([await blocked(), await progress()]).toEqual([[], { done: 1, total: 2 }]);
  await w.online();
  expect([await blocked(), await progress()]).toEqual([[], { done: 1, total: 2 }]);
  expect((await w.stored()).find(({ id }) => id === "open").group).toBe("cancelled");
}, 60_000);
