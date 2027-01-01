import { afterEach, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../../../server/src/auth/sessions.ts";
import { createUser } from "../../../server/src/users.ts";
import { cells, fixture, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

it("retires a deleted row-only snapshot when the database is first loaded, even across catalog sync and parent eviction", async () => {
  const { browser, connect, open } = await fixture(cleanup);
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Accounts" }));
  const path = "/api/databases/" + database.id;
  const { row } = ok(await browser.post(path + "/rows", { title: "October invoice" }));
  const parent = { databaseId: database.id };
  const single = { ...parent, rowId: row.id };
  const { engine, model } = await open(await connect());
  const load = (selection) => model.loadForViewing(selection, new AbortController(), () => true);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await load(single)).toBe("current");
  const view = model.openView(single);
  cleanup.push(() => view.close());
  expect((await view.readRowWindow(row.id)).rows[0].row.title).toBe(row.title);
  ok(await browser.post(path + "/rows/delete", { ids: [row.id] }));
  expect(await load(parent)).toBe("current");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await model.unfollow(parent);
  expect(await view.readRowWindow(row.id)).toBeUndefined();
}, 30_000);

it("keeps the database editor grant for Date writes when the row also grants full access", async () => {
  const { browser, connect, open, instance } = await fixture(cleanup);
  const db = instance.app.db;
  const { id: userId } = await createUser(db, { name: "Editor", email: "editor@example.test", password: "fixture-password", role: "member", locale: "en" });
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Accounts" }));
  const path = "/api/databases/" + database.id;
  const { property } = ok(await browser.post(path + "/properties", { type: "date", name: "Due" }));
  const { row } = ok(await browser.post(path + "/rows", { title: "October invoice" }));
  ok(await browser.put("/api/pages/" + database.id + "/shares", { userId, role: "editor" }));
  ok(await browser.put("/api/pages/" + row.id + "/shares", { userId, role: "full" }));
  const { engine, model, replica } = await open(await connect(SESSION_COOKIE + "=" + createSession(db, userId).token));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const parent = { databaseId: database.id };
  const single = { ...parent, rowId: row.id };
  const page = model.openView(parent, { rowPageId: row.id });
  const direct = model.openView(single);
  cleanup.push(() => page.close(), () => direct.close());
  for (const selection of [parent, single, parent]) {
    expect(await model.loadForViewing(selection, new AbortController(), () => true)).toBe("current");
  }
  const checkpoints = await replica.read("SELECT state->>'$.watermark.seq' AS seq FROM database_selections WHERE database_id = ?", [database.id]);
  expect(checkpoints).toHaveLength(2);
  // Nothing changed between the two: the number tells which was loaded later.
  expect(checkpoints[0].seq).not.toBe(checkpoints[1].seq);
  const window = await page.readRowWindow(row.id);
  expect((await direct.readRowWindow(row.id)).info.schema.role).toBe("full");
  await model.setCells(parent, row.id, { [property.id]: { start: "2026-10-25" } }, { checkAdvancedChoices: true });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await browser.get(path + "/rows/" + row.id)).row.values[property.id]).toMatchObject({ start: "2026-10-25" });
  expect(window.rowOrigin.individual).toBe(false);
  expect(window.info.schema.role).toBe("editor");
}, 30_000);

it("keeps the database editor for an unchanged filtered row across divergent server checkpoints", async () => {
  const { browser, connect, open } = await fixture(cleanup);
  const workspaceId = await browser.personalWorkspace();
  const make = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database;
  const database = await make("Accounts");
  const other = await make("Notes");
  const path = "/api/databases/" + database.id;
  const { property } = ok(await browser.post(path + "/properties", { type: "date", name: "Due" }));
  const filters = [{ propertyId: "$pageType", operator: "is", value: "notebook" }];
  ok(await browser.patch(path + "/views/" + database.views[0].id, { config: { filters } }));
  ok(await browser.post(path + "/rows", { title: "First" }));
  const { row } = ok(await browser.post(path + "/rows", { title: "October invoice" }));
  const parent = { databaseId: database.id };
  const single = { ...parent, rowId: row.id };
  const { engine, model, replica } = await open(await connect());
  const load = (selection) => model.loadForViewing(selection, new AbortController(), () => true);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await load(parent)).toBe("current");
  const grid = model.openView(parent);
  const page = model.openView(parent, { rowPageId: row.id });
  cleanup.push(() => grid.close(), () => page.close());
  expect((await grid.read()).rows).toHaveLength(0);
  ok(await browser.post("/api/databases/" + other.id + "/rows", { title: "Unrelated" }));
  expect(await load(single)).toBe("current");
  expect(await load(parent)).toBe("current");
  const [source, individual] = await replica.read(
    "SELECT state->>'$.watermark.seq' AS seq FROM database_selections WHERE database_id = ? ORDER BY row_scope",
    [database.id],
  );
  expect(BigInt(source.seq)).toBeLessThan(BigInt(individual.seq));
  const window = await page.readRowWindow(row.id);
  expect(window.rowOrigin).toMatchObject({ individual: false, databaseHasRow: true });
  expect(window.rows[0].row.title).toBe(row.title);
  await model.setCells(parent, row.id, { [property.id]: { start: "2026-10-25" } }, { checkAdvancedChoices: true });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await browser.get(path + "/rows/" + row.id)).row.values[property.id]).toMatchObject({ start: "2026-10-25" });
}, 30_000);

it.each([true, false])("preserves offline row edits across a lost reply, restart and separate projection coverage (legacy %s)", async (legacy) => {
  const { f, credentials, engine, model, replica, selection, row, kinds, route } = await cells(cleanup, { legacy });
  const single = { ...selection, rowId: row.id };
  const key = kinds.number[0].id;
  expect(await model.loadForViewing(single, new AbortController(), () => true)).toBe("current");
  f.instance.setOffline(true);
  const first = await model.setCells(single, row.id, { [key]: 1 });
  f.instance.setOffline(false);
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  f.instance.setOffline(true);
  const second = await model.setCells(selection, row.id, { [key]: 2 });
  await replica.close();
  const next = await f.open(credentials);
  const page = next.model.openView(selection, { rowPageId: row.id });
  cleanup.push(() => page.close());
  const amount = async () => (await page.readRowWindow(row.id)).rows[0].row.values[key];
  expect(await amount()).toBe(2);
  f.instance.setOffline(false);
  f.skew(30_000);
  expect(await next.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[1]).toEqual(f.calls[0]);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ id }) => id))).toEqual([first, first, second]);
  expect(await next.model.loadForViewing(single, new AbortController(), () => true)).toBe("current");
  expect(await amount()).toBe(2);
  expect(await next.replica.read("SELECT id FROM sync_outbox WHERE state = 'applied'")).toHaveLength(2);
  await next.model.refreshFollowed();
  expect(await next.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect(await next.replica.read("SELECT id FROM download_pins")).toEqual([]);
  expect(await amount()).toBe(2);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(2);
}, 60_000);
