import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { inviteUser } from "../../../server/test/helpers.ts";
import { collectDatabaseFailures } from "../../src/database/notSent";
import { newRowChoices } from "../../src/database/rowActions";
import { tIn } from "../../src/reuse/i18n";
import { currentCreatePlacement, indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { createDatabaseRow, createSidebarRow } from "../../src/database/writes";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const t = (key, params) => tIn("en", key, params);

async function setup(configure) {
  const { browser, instance, connect, open } = await fixture(cleanup);
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Sketches" }));
  const path = "/api/databases/" + database.id;
  const extra = await configure?.({ browser, database, path, workspaceId });
  const selection = { databaseId: database.id };
  const credentials = await connect();
  const { userId } = credentials.identity;
  const { engine, model } = await open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await follow(model, selection);

  const view = model.openView(selection);
  cleanup.push(() => view.close());
  const { info } = await view.read();
  const add = (pageType, after) => createDatabaseRow(model, selection, info, userId, 1, randomUUID, { pageType, after });
  return { browser, instance, database, path, selection, userId, engine, model, view, add, ...extra };
}

it("queues Notebook and Whiteboard rows offline and opens their empty surfaces after replay", async () => {
  const { browser, instance, database, selection, userId, engine, model, view, add } = await setup();
  instance.setOffline(true);
  const notebook = await createSidebarRow(model, database.id, "notebook", userId, 1, randomUUID, { online: false });
  const whiteboard = await add("whiteboard", notebook);
  const rows = [
    { id: notebook, pageType: "notebook", kind: "sheet" },
    { id: whiteboard, pageType: "whiteboard", kind: "board" },
  ];
  const pending = await engine.readPendingPageCommands();
  for (const { id, pageType } of rows) {
    expect(pending).toContainEqual(expect.objectContaining({ type: "row.create", target: id }));
    expect((await view.readRowWindow(id)).rows[0].row).toMatchObject({ id, pageType, title: "" });
    expect((await browser.get(`/api/pages/${id}/surface`)).statusCode).toBe(404);
  }

  instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(selection)).toBe("current");
  expect(await engine.readPendingPageCommands()).toEqual([]);
  expect(await engine.readNotSent()).toEqual([]);
  for (const { id, pageType, kind } of rows) {
    expect((await view.readRowWindow(id)).rows[0].row).toMatchObject({ id, pageType });
    expect(ok(await browser.get(`/api/databases/${database.id}/rows/${id}`)).row).toMatchObject({ id, pageType });
    expect(ok(await browser.get(`/api/pages/${id}/surface`)).scopes).toMatchObject([{ kind, itemCount: 0 }]);
  }
}, 30_000);

it("downloads a previously unopened database for sidebar creation when online", async () => {
  const { browser, connect, open } = await fixture(cleanup);
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true } }));
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Journal" }));
  const credentials = await connect();
  const { engine, model } = await open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const create = (online) => createSidebarRow(model, database.id, "notebook", credentials.identity.userId, 1, randomUUID, { online });
  expect(await create(false)).toBeUndefined();
  expect(await engine.readPendingPageCommands()).toEqual([]);
  const id = await create(true);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await browser.get(`/api/databases/${database.id}/rows/${id}`)).row).toMatchObject({ id, pageType: "notebook" });
}, 30_000);

it("keeps typed rows in a relation-filtered view after offline replay", async () => {
  const { instance, engine, model, view, selection, add, project, prop } = await setup(async ({ browser, database, path, workspaceId }) => {
    const projects = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Projects" })).database;
    const project = ok(await browser.post(`/api/databases/${projects.id}/rows`, { title: "Alpha" })).row;
    const prop = ok(await browser.post(path + "/properties", { type: "relation", name: "Project", config: { databaseId: projects.id } })).property;
    const filters = [{ propertyId: prop.id, operator: "contains", value: "Alpha" }];
    ok(await browser.patch(path + "/views/" + database.views[0].id, { config: { filters } }));
    return { project, prop };
  });
  instance.setOffline(true);
  const ids = [await add("notebook"), await add("whiteboard")];
  instance.setOffline(false);
  await engine.sync();
  await model.refresh(selection);
  for (const id of ids) {
    expect((await view.readRowWindow(id)).rows[0].row.values[prop.id]).toEqual([project.id]);
  }
  expect((await view.read()).rows.map(({ row }) => row.id).sort()).toEqual(ids.sort());
}, 30_000);

it("creates a document with property defaults when the saved view filters for disabled Notebooks", async () => {
  const { browser, path, engine, add, prop } = await setup(async ({ browser, database, path }) => {
    const prop = ok(await browser.post(path + "/properties", { type: "checkbox", name: "Ready" })).property;
    const filters = [
      { propertyId: "$pageType", operator: "is", value: "notebook" },
      { propertyId: prop.id, operator: "checked" },
    ];
    ok(await browser.patch(path + "/views/" + database.views[0].id, { config: { filters } }));
    ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: false, whiteboard: true } }));
    return { prop };
  });
  const [plain] = newRowChoices(t, ["document", "whiteboard"]);
  expect(plain.id).toBe("document");
  const id = await add(plain.id);
  await engine.sync();
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await browser.get(path + "/rows/" + id)).row).toMatchObject({ pageType: "document", values: { [prop.id]: true } });
}, 30_000);

it("targets the directly shared database on Command-N for an editor outside the space", async () => {
  const { instance, browser, connect, open } = await fixture(cleanup);
  const editor = await inviteUser(instance.app, browser, { name: "Editor", email: "editor@example.test", password: "fixture-password" });
  const credentials = await connect(editor.cookie);
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Shared" }));
  ok(await browser.put(`/api/pages/${database.id}/shares`, { userId: credentials.identity.userId, role: "editor" }));
  const { engine, model } = await open(credentials);
  await engine.sync();
  const selection = { databaseId: database.id };
  await follow(model, selection);
  const view = model.openView(selection);
  cleanup.push(() => view.close());
  expect((await view.read()).info.canCreate).toBe(true);
  const catalog = indexCatalog(await engine.readPageTree());
  const page = catalog.pages.get(database.id);
  expect(catalog.spaces.has(workspaceId)).toBe(false);
  expect(currentCreatePlacement(page, catalog)).toEqual({ workspaceId, parentId: database.id });
  const root = { workspaceId: await editor.personalWorkspace(), parentId: null };
  expect(currentCreatePlacement({ ...page, role: "viewer" }, catalog)).toEqual(root);
  expect(currentCreatePlacement({ ...page, kind: "page", pageType: "document" }, catalog)).toEqual(root);
}, 30_000);

it("identifies each refused creation by type and destination in Changes not sent", async () => {
  const { instance, browser, engine, model, selection, view, add } = await setup();
  instance.setOffline(true);
  const notebook = await add("notebook");
  const whiteboard = await add("whiteboard");
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: false, whiteboard: false } }));
  instance.setOffline(false);
  await engine.sync();
  await model.refresh(selection);
  const held = await engine.readNotSent();
  const details = await collectDatabaseFailures(model, held);
  const catalog = indexCatalog(await engine.readPageTree());
  expect(held).toHaveLength(2);
  for (const [id, type] of [
    [notebook, "Notebook"],
    [whiteboard, "Whiteboard"],
  ]) {
    expect((await view.readRowWindow(id))?.rows ?? []).toHaveLength(0);
    const record = held.find(({ command }) => command.payload.id === id);
    for (const failure of [record, details.get(record.command.id)]) {
      const { title, label } = describeNotSent(failure, catalog, t);
      expect(title + " " + label).toContain("Sketches");
      expect(title + " " + label).toContain(type);
    }
  }
}, 30_000);
