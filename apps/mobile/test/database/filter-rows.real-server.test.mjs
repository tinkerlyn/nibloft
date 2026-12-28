// Filters on exact rows made on the iPad, against the real server: what it stores and shows for them, before and after
// going offline, a rename, another person's change, the trash, and for somebody who reads a part of the related database.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { offeredRows } from "../../src/database/model/filterRows";
import { describeViewFailure } from "../../src/database/view-config/notSent";
import { rowDefaults } from "../../src/database/defaults";
import { applyView, THIS_PAGE, madeExact, onlyTitled, withRelationOperator, withRowToggled } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  usePartialDatabases(false);
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function setup() {
  const f = await fixture(cleanup);
  const admin = f.browser;
  const space = ok(await admin.post("/api/workspaces", { name: "Team" })).workspace.id;
  const database = async (title) => ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title })).database;
  const add = async (db, title, values = {}) => ok(await admin.post(`/api/databases/${db}/rows`, { title, values })).row.id;
  const sprints = (await database("Sprints")).id;
  ok(await admin.post(`/api/databases/${sprints}/properties`, { name: "ID", type: "unique_id", config: { prefix: "SPR" } }));
  const { id: tasks, views } = await database("Tasks");
  const view = views[0].id;
  const sprint = ok(await admin.post(`/api/databases/${tasks}/properties`, { name: "Sprint", type: "relation", config: { databaseId: sprints } })).property.id;
  const [one, twelve, empty] = [await add(sprints, "Sprint 1"), await add(sprints, "Sprint 12"), await add(sprints, "Empty sprint")];
  for (const [title, ids] of [
    ["In 1", [one]],
    ["In 12", [twelve]],
    ["In both", [one, twelve]],
    ["In none", []],
  ])
    await add(tasks, title, { [sprint]: ids });
  const root = makeTestTempDir("nibloft-filter-rows-");
  cleanup.push(() => removeTestTempDir(root));

  /** An iPad of somebody, with the tasks open. */
  async function ipad(client, name) {
    const connection = await f.connect(client.cookie);
    const open = async () => {
      const account = await f.open(connection, join(root, name));
      const { model, engine } = account;
      const selection = { databaseId: tasks };
      const read = async () => {
        const handle = model.openView(selection, { viewId: view });
        try {
          const { rows, info } = await handle.read(0, 100);
          return { rows: rows.map(({ row }) => row.title), filters: info.view.config.filters, options: await handle.editorOptions() };
        } finally {
          handle.close();
        }
      };
      return {
        ...account,
        selection,
        read,
        rows: async () => (await read()).rows,
        /** What the filter menu saves. */
        set: (filter, named) => model.changeView(selection, { kind: "update", id: view, patch: { config: { filters: filter ? [filter] : [] } }, named }),
        sync: async () => {
          await engine.sync();
          await engine.sync();
          await model.refresh(selection);
        },
      };
    };
    const account = await open();
    expect(await account.engine.sync()).toEqual({ phase: "idle" });
    await follow(account.model, account.selection);
    return { ...account, open };
  }
  const stored = async () => ok(await admin.get(`/api/databases/${tasks}`)).database.views.find(({ id }) => id === view).config.filters;
  const evaluated = async () => ok(await admin.post(`/api/databases/${tasks}/query`, { viewId: view })).rows.map(({ title }) => title);
  const offline = (on = true) =>
    f.intercept(
      on
        ? () => {
            throw new ConnectionError("offline");
          }
        : undefined,
    );
  const blank = { propertyId: sprint, operator: "contains", value: null };
  return { f, admin, space, tasks, sprints, sprint, view, one, twelve, empty, add, ipad, stored, evaluated, offline, blank };
}
const label = (s, title) => ({ title, icon: null, databaseId: s.sprints });

it("stores what the menu makes and shows the same rows as the server, also after a rename and set offline", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  const is = withRowToggled(s.blank, s.one);
  await device.set(is);
  await device.sync();
  expect(await s.stored()).toEqual([{ propertyId: s.sprint, operator: "contains", rowIds: [s.one] }]);
  expect(await s.evaluated()).toEqual(["In 1", "In both"]);
  expect(await device.rows()).toEqual(["In 1", "In both"]);

  ok(await s.admin.patch(`/api/pages/${s.one}`, { title: "Autumn" }));
  await device.sync();
  expect(await s.evaluated()).toEqual(["In 1", "In both"]);
  const { rows, options } = await device.read();
  expect([rows, options.related[s.one].title]).toEqual([["In 1", "In both"], "Autumn"]);

  // Two edits without a connection: the last one stands on both sides.
  s.offline();
  await device.set(withRowToggled(is, s.twelve));
  expect(await device.rows()).toEqual(["In 1", "In 12", "In both"]);
  await device.set(withRelationOperator(is, "is_not"));
  expect(await device.rows()).toEqual(["In 12", "In none"]);
  await device.engine.sync().catch(() => undefined);
  expect(await s.stored()).toEqual([is]);
  s.offline(false);
  // The failed sync would wait before it tries again.
  await device.engine.signedIn();
  await device.sync();
  expect(await s.evaluated()).toEqual(["In 12", "In none"]);
  expect(await device.rows()).toEqual(["In 12", "In none"]);
  expect(await s.stored()).toEqual([{ propertyId: s.sprint, operator: "not_contains", rowIds: [s.one] }]);
  await device.set(undefined);
  await device.sync();
  expect([await s.stored(), (await device.rows()).length]).toEqual([[], 4]);
});

it("chooses a row that isn't on the iPad, and still names it after a restart without a connection", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  // No task is in the empty sprint, and the sprints were never opened here.
  const here = await device.model.readFilterRows(device.selection, s.sprint);
  expect(here).toMatchObject({ complete: false });
  expect(here.rows.map(({ key, title }) => `${key} ${title}`)).toEqual(["SPR-1 Sprint 1", "SPR-2 Sprint 12"]);
  expect(offeredRows(here, "spr-2").rows.map(({ title }) => title)).toEqual(["Sprint 12"]);
  expect(device.model.rowSearch.supported()).toBe(true);
  for (const text of ["", "empty", "SPR-3", "sprint 1", "nothing"]) {
    const browser = ok(await s.admin.get(`/api/databases/${s.sprints}/rows/search?${new URLSearchParams({ q: text })}`));
    expect(await device.model.rowSearch.find(s.sprints, text)).toEqual({ ...browser, text });
  }
  const answer = await device.model.rowSearch.find(s.sprints, "empty");
  const found = onlyTitled(offeredRows(here, "empty", [], answer).rows, "empty");
  expect(found).toMatchObject({ id: s.empty, key: "SPR-3" });
  const filter = madeExact({ propertyId: s.sprint, operator: "not_contains", value: "empty" }, found.id);

  // Chosen with a connection, saved without one, and the app is started again before it is sent.
  s.offline();
  await device.set(filter, { [s.empty]: label(s, "Empty sprint") });
  await device.replica.close();
  const again = await device.open();
  let shown = await again.read();
  expect([shown.rows.length, shown.options.related[s.empty].title]).toEqual([4, "Empty sprint"]);
  s.offline(false);
  await again.sync();
  expect(await s.stored()).toEqual([filter]);
  await again.replica.close();

  // Sent: the copy itself has the title now, and offers the row.
  s.offline();
  const last = await device.open();
  shown = await last.read();
  expect(shown.options.related[s.empty].title).toBe("Empty sprint");
  expect(shown.options.hiddenRows).toEqual([]);
  expect(offeredRows(await last.model.readFilterRows(last.selection, s.sprint), "spr-3").rows).toMatchObject([{ id: s.empty, key: "SPR-3" }]);
});

it("loses neither side when the filter was changed on the web meanwhile", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  const [mine, theirs] = [withRowToggled(s.blank, s.empty), withRowToggled(s.blank, s.twelve)];
  s.offline();
  await device.set(mine, { [s.empty]: label(s, "Empty sprint") });
  ok(await s.admin.patch(`/api/databases/${s.tasks}/views/${s.view}`, { config: { filters: [theirs] } }));
  s.offline(false);
  await device.sync();
  // The web's stays, and the iPad's is there to be applied again.
  expect(await s.stored()).toEqual([theirs]);
  expect(await device.rows()).toEqual(["In 12", "In both"]);
  const [held] = await device.engine.readNotSent();
  expect(held).toMatchObject({ reason: "conflicted", values: { "config:filters": { intent: { value: [mine] }, current: { value: [theirs] } } } });
  const failure = describeViewFailure(held, held.command, "Tasks", (key, args) => tIn("en", key, args));
  expect(failure).toMatchObject({ label: "Filter", intent: "Empty sprint", message: tIn("en", "mobileView.conflict"), canRetry: true });
  await device.model.reapplyView(held.command.id);
  // The title it was chosen by is kept with the new edit.
  expect((await device.read()).options.related[s.empty].title).toBe("Empty sprint");
  await device.sync();
  expect(await s.stored()).toEqual([mine]);
  expect(await device.engine.readNotSent()).toEqual([]);
  expect([await s.evaluated(), await device.rows()]).toEqual([[], []]);
});

it("names every chosen row when the second of two refused edits is applied again", async () => {
  const s = await setup();
  const winter = await s.add(s.sprints, "Winter");
  const device = await s.ipad(s.admin, "ipad");
  const theirs = withRowToggled(s.blank, s.twelve);
  const first = withRowToggled(s.blank, s.empty);
  const both = withRowToggled(first, winter);
  s.offline();
  // The menu gives each edit only the titles of the rows chosen in it.
  await device.set(first, { [s.empty]: label(s, "Empty sprint") });
  await device.set(both, { [winter]: label(s, "Winter") });
  ok(await s.admin.patch(`/api/databases/${s.tasks}/views/${s.view}`, { config: { filters: [theirs] } }));
  s.offline(false);
  await device.sync();
  expect(await s.stored()).toEqual([theirs]);
  const held = await device.engine.readNotSent();
  expect(held).toHaveLength(2);
  const second = held.find(({ command }) => command.payload.config.filters[0].rowIds.length === 2);
  expect(describeViewFailure(second, second.command, "Tasks", (key, args) => tIn("en", key, args)).intent).toBe("Empty sprint, Winter");
  await device.model.reapplyView(second.command.id);
  const { related } = (await device.read()).options;
  expect([related[s.empty]?.title, related[winter]?.title]).toEqual(["Empty sprint", "Winter"]);
  await device.sync();
  expect(await s.stored()).toEqual([both]);
});

it("sends a filter whose row went to the trash meanwhile, and then says no more than the web", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  s.offline();
  await device.set(withRowToggled(withRowToggled(s.blank, s.one), s.empty), { [s.empty]: label(s, "Empty sprint") });
  ok(await s.admin.delete(`/api/pages/${s.empty}`));
  s.offline(false);
  await device.sync();
  expect(await device.engine.readNotSent()).toEqual([]);
  expect(await s.stored()).toEqual([withRowToggled(withRowToggled(s.blank, s.one), s.empty)]);
  expect([await s.evaluated(), await device.rows()]).toEqual([
    ["In 1", "In both"],
    ["In 1", "In both"],
  ]);
  const { options } = await device.read();
  expect([options.related[s.empty], options.hiddenRows]).toEqual([undefined, [s.empty]]);
  expect((await device.model.readFilterRows(device.selection, s.sprint)).rows.map(({ id }) => id)).not.toContain(s.empty);
});

it("offers somebody only the related rows they can read, from the copy and from the server", async () => {
  const s = await setup();
  usePartialDatabases();
  const ada = await inviteUser(s.f.instance.app, s.admin, { name: "Ada", email: "ada@example.test", password: "filter-passphrase" });
  const userId = await ada.id();
  ok(await s.admin.put(`/api/pages/${s.tasks}/shares`, { userId, role: "editor" }));
  ok(await s.admin.put(`/api/pages/${s.one}/shares`, { userId, role: "viewer" }));
  const device = await s.ipad(ada, "theirs");
  const titles = async () => (await device.model.readFilterRows(device.selection, s.sprint)).rows.map(({ title }) => title);
  expect(await titles()).toEqual(["Sprint 1"]);
  expect((await device.model.rowSearch.find(s.sprints, "sprint")).rows.map(({ id }) => id)).toEqual([s.one]);
  const kept = JSON.stringify(await device.replica.read("SELECT body FROM database_frames"));
  for (const hidden of [s.twelve, s.empty, "Sprint 12", "Empty sprint"]) expect(kept).not.toContain(hidden);

  await device.set(withRowToggled(s.blank, s.one));
  await device.sync();
  expect(await device.rows()).toEqual(["In 1", "In both"]);
  // The share ends: neither the copy nor the server offers the row, or names it.
  ok(await s.admin.delete(`/api/pages/${s.one}/shares/${userId}`));
  await expect(device.model.rowSearch.find(s.sprints, "sprint")).rejects.toMatchObject({ details: { status: 404 } });
  await device.engine.sync();
  await follow(device.model, device.selection);
  expect(await titles()).toEqual([]);
  const { options } = await device.read();
  expect([options.related[s.one], options.hiddenRows]).toEqual([undefined, [s.one]]);
  expect(JSON.stringify(await device.replica.read("SELECT body FROM database_frames"))).not.toContain("Sprint 1");
  expect(JSON.stringify(await device.replica.read("SELECT effect FROM sync_outbox"))).not.toContain("Sprint 1");
});

it("links a new row to the row its view is filtered on, and to the page of a view that is filtered on this page", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  const made = async (selection, view, title) => {
    const handle = device.model.openView(selection, { viewId: view });
    const { info } = await handle.read(0, 1);
    handle.close();
    await device.model.createRow(selection, { id: randomUUID(), title, ...rowDefaults(info, "me", 1) });
    await device.sync();
    return ok(await s.admin.get(`/api/databases/${s.tasks}`)).database.rows.find((row) => row.title === title).values[s.sprint] ?? null;
  };
  await device.set(withRowToggled(s.blank, s.empty), { [s.empty]: label(s, "Empty sprint") });
  expect(await made(device.selection, s.view, "Chosen")).toEqual([s.empty]);
  expect(await device.rows()).toEqual(["Chosen"]);
  // Several rows are named: none is guessed.
  await device.set(withRowToggled(withRowToggled(s.blank, s.empty), s.one));
  expect(await made(device.selection, s.view, "Not guessed")).toBeNull();

  // A view that lies on the page of a sprint. No screen of the iPad shows one yet; the model can read and change it.
  const owner = { pageId: s.twelve, blockId: "block" };
  const place = `/api/databases/${s.tasks}?page=${s.twelve}&block=block`;
  ok(await s.admin.get(place));
  const here = ok(await s.admin.post(`/api/databases/${s.tasks}/views`, { name: "Here", type: "table", owner })).view.id;
  const placed = { databaseId: s.tasks, owner };
  await follow(device.model, placed);
  const filters = [withRowToggled(s.blank, THIS_PAGE)];
  await device.model.changeView(placed, { kind: "update", id: here, patch: { config: { filters } } });
  await device.sync();
  await device.model.refresh(placed);
  expect(await made(placed, here, "From the page")).toEqual([s.twelve]);
  await device.model.refresh(placed);
  const data = ok(await s.admin.get(place)).database;
  const saved = data.views.find(({ id }) => id === here).config;
  expect(saved.filters).toEqual(filters);
  const rows = applyView({ ...data, page: data.linked.pageId }, saved).map(({ title }) => title);
  expect(rows).toEqual(["In 12", "In both", "From the page"]);
  const handle = device.model.openView(placed, { viewId: here });
  expect((await handle.read(0, 100)).rows.map(({ row }) => row.title)).toEqual(rows);
  handle.close();
});

it("offers the whole related database from its own copy, without asking", async () => {
  const s = await setup();
  const device = await s.ipad(s.admin, "ipad");
  await follow(device.model, { databaseId: s.sprints });
  s.offline();
  const rows = await device.model.readFilterRows(device.selection, s.sprint);
  expect(rows).toMatchObject({ complete: true });
  expect(rows.rows.map(({ key, title }) => `${key} ${title}`)).toEqual(["SPR-1 Sprint 1", "SPR-2 Sprint 12", "SPR-3 Empty sprint"]);
  await device.set(withRowToggled(s.blank, s.empty));
  expect((await device.read()).options.related[s.empty].title).toBe("Empty sprint");
});
