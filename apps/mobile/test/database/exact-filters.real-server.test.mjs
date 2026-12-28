// Filters on exact rows and on "this page", against the real server: the iPad shows the browser's rows, also offline
// after a relaunch and after the row they name was renamed.
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { applyView } from "../../src/reuse/database";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

it("shows the browser's rows of exact filters and of this page, online and offline, before and after a rename", async () => {
  const f = await fixture(cleanup);
  const admin = f.browser;
  const root = makeTestTempDir("nibloft-exact-filters-");
  cleanup.push(() => removeTestTempDir(root));
  const space = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  const database = async (title) => ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title })).database;
  const add = async (db, title, values = {}) => ok(await admin.post(`/api/databases/${db}/rows`, { title, values })).row.id;
  const sprints = (await database("Sprints")).id;
  const tasks = (await database("Tasks")).id;
  const sprint = ok(await admin.post(`/api/databases/${tasks}/properties`, { name: "Sprint", type: "relation", config: { databaseId: sprints } })).property.id;
  const one = await add(sprints, "Sprint 1");
  const twin = await add(sprints, "Sprint 1");
  const twelve = await add(sprints, "Sprint 12");
  const unused = await add(sprints, "Unused");
  for (const [title, ids] of [
    ["In 1", [one]],
    ["In the other 1", [twin]],
    ["In 12", [twelve]],
    ["In both", [one, twelve]],
    ["In none", []],
  ])
    await add(tasks, title, { [sprint]: ids });

  const own = { databaseId: tasks };
  const placed = { databaseId: tasks, owner: { pageId: twelve, blockId: "block" } };
  const place = `?page=${twelve}&block=block`;
  const read = async (query = "") => ok(await admin.get(`/api/databases/${tasks}${query}`)).database;
  const save = async (name, rowIds, operator = "contains", owner) => {
    const { id } = ok(await admin.post(`/api/databases/${tasks}/views`, { name, type: "table", ...(owner && { owner }) })).view;
    ok(await admin.patch(`/api/databases/${tasks}/views/${id}`, { config: { filters: [{ propertyId: sprint, operator, rowIds }] } }));
    return id;
  };
  await read(place);
  const views = [
    [own, "", await save("One", [one])],
    [own, "", await save("Others", [one, unused], "not_contains")],
    [placed, place, await save("Here", ["@page"], "contains", placed.owner)],
    [placed, place, await save("Elsewhere", ["@page"], "not_contains", placed.owner)],
  ];
  const browser = async () => {
    const shown = [];
    for (const [, query, id] of views) {
      const data = await read(query);
      shown.push(applyView({ ...data, page: data.linked?.pageId }, data.views.find((view) => view.id === id).config).map((row) => row.title));
    }
    return shown;
  };
  const windowOf = async (model, selection, viewId) => {
    const handle = model.openView(selection, { viewId });
    try {
      const window = await handle.read(0, 100);
      expect(window.info.ordering).toBe("local");
      return { titles: window.rows.map(({ row }) => row.title), related: (await handle.editorOptions())?.related };
    } finally {
      handle.close();
    }
  };
  const device = async (model) => {
    const shown = [];
    for (const [selection, , id] of views) shown.push((await windowOf(model, selection, id)).titles);
    return shown;
  };

  const connection = await f.connect(admin.cookie);
  const directory = join(root, "ipad");
  const { model, engine, replica } = await f.open(connection, directory);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  for (const selection of [own, placed]) await follow(model, selection);
  const expected = [
    ["In 1", "In both"],
    ["In the other 1", "In 12", "In none"],
    ["In 12", "In both"],
    ["In 1", "In the other 1", "In none"],
  ];
  expect(await browser()).toEqual(expected);
  expect(await device(model)).toEqual(expected);

  ok(await admin.patch(`/api/pages/${one}`, { title: "Autumn" }));
  ok(await admin.patch(`/api/pages/${unused}`, { title: "Sprint 1" }));
  await engine.sync();
  for (const selection of [own, placed]) await follow(model, selection);
  expect(await browser()).toEqual(expected);
  expect(await device(model)).toEqual(expected);
  // The names for the filter's menu, also of a row that no cell has.
  const { related } = await windowOf(model, own, views[1][2]);
  expect([related[one].title, related[unused].title]).toEqual(["Autumn", "Sprint 1"]);

  await replica.close();
  const offline = await f.open(connection, directory);
  expect(await device(offline.model)).toEqual(expected);
});
