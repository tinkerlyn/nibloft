// Keys of rows (WEB-12) on the iPad against the real server: a project set offline, a row that moves and comes back, what a
// reader may know of the keys before, opening an item by its address, and "Number per project" switched on from the iPad.
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { pagePermissions } from "../../../server/src/db/schema.ts";
import { inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { findItemsByKey, querySearch } from "../../src/search/query";
import { findItems, itemsOnServer, ofCopy } from "../../src/search/itemLinks";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

vi.setConfig({ testTimeout: 60_000 });

const cleanup = [];
afterEach(async () => {
  usePartialDatabases(false);
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function world({ numbered = true } = {}) {
  const f = await fixture(cleanup);
  const { browser } = f;
  const space = ok(await browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId: space, parentId: null, title })).database.id;
  const column = async (id, body) => ok(await browser.post(`/api/databases/${id}/properties`, body)).property.id;
  const add = async (id, title, values = {}) => ok(await browser.post(`/api/databases/${id}/rows`, { title, values })).row.id;
  const [projects, tasks] = [await database("Projects"), await database("Tasks")];
  const key = await column(projects, { name: "Key", type: "text" });
  const ref = await column(tasks, { name: "ID", type: "unique_id", config: { prefix: "TASK" } });
  const project = await column(tasks, { name: "Project", type: "relation", config: { databaseId: projects } });
  const web = await add(projects, "Website", { [key]: "WEB" });
  const app = await add(projects, "App", { [key]: "APP" });
  const by = { relationPropertyId: project, keyPropertyId: key };
  if (numbered) ok(await browser.put(`/api/databases/${tasks}/properties/${ref}/meaning`, { numberBy: by }));
  const root = makeTestTempDir("nibloft-row-keys-");
  cleanup.push(() => removeTestTempDir(root));
  const selection = { databaseId: tasks };

  async function ipad(client, name, ...selections) {
    const connection = await f.connect(client.cookie);
    const account = await f.open(connection, join(root, name));
    const { engine, model, replica } = account;
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await follow(model, ...selections);
    const view = async (read) => {
      const handle = model.openView(selection);
      try {
        return await read(handle);
      } finally {
        handle.close();
      }
    };
    return {
      ...account,
      ...connection,
      /** The key a row shows, and whether it can be edited. */
      shown: (id) => view(async (handle) => (await handle.readRowWindow(id)).rows[0]?.row.keys?.[ref]),
      set: (id, values) => model.setCells(selection, id, values, { checkAdvancedChoices: true }),
      find: async (text) => (await querySearch(replica, text)).hits.map((hit) => [hit.title, hit.key]),
      byKey: async (text) => (await findItemsByKey(replica, text)).map(({ title, key }) => [title, key]),
      sync: async () => {
        await engine.sync();
        await engine.sync();
        await model.refresh(selection);
      },
    };
  }
  return { f, browser, space, projects, tasks, key, ref, project, web, app, by, add, ipad, selection };
}

it("gives a key to a row whose project was set offline, once it is sent, and finds it from then on", async () => {
  const w = await world();
  const row = await w.add(w.tasks, "Header");
  const me = await w.ipad(w.browser, "me", w.selection, { databaseId: w.projects });
  w.f.instance.setOffline(true);
  await me.set(row, { [w.project]: [w.web] });
  // Never a key made up here; and the row stays editable.
  expect(await me.shown(row)).toBeUndefined();
  expect(await me.byKey("WEB-1")).toEqual([]);
  w.f.instance.setOffline(false);
  await me.sync();
  expect(await me.engine.readNotSent()).toEqual([]);
  expect(await me.shown(row)).toBe("WEB-1");
  w.f.instance.setOffline(true);
  expect((await me.byKey("web-1")).map(([, key]) => key)).toEqual(["WEB-1"]);
});

it("finds a row that went to another project and back by both keys, and tells a reader only those of projects they may see", async () => {
  const w = await world();
  const row = await w.add(w.tasks, "Header", { [w.project]: [w.web] });
  const ada = await inviteUser(w.f.instance.app, w.browser, { name: "Ada", email: "ada@example.test", password: "keys-passphrase" });
  const share = async (pageId) => w.f.instance.app.db.insert(pagePermissions).values({ pageId, userId: await ada.id(), role: "viewer" }).run();
  // Only the item and the project it is in, not the whole database: its readers may know every key of it.
  await share(row);
  await share(w.web);
  usePartialDatabases();
  const me = await w.ipad(w.browser, "me", w.selection);
  const shared = { databaseId: w.tasks, rowId: row };
  const reader = await w.ipad(ada, "ada", shared);
  const move = async (to) => ok(await w.browser.patch(`/api/databases/${w.tasks}/rows/${row}`, { values: { [w.project]: [to] } }));
  await move(w.app);
  await me.sync();
  expect(await me.shown(row)).toBe("APP-1");
  await move(w.web);
  await me.sync();
  await reader.engine.sync();
  await reader.model.refresh(shared);
  // The copies know what the browser tells the same person.
  const inBrowser = async (client, key) => {
    const answer = await client.get(`/api/items/by-key/${key}`);
    return answer.statusCode === 404 ? [] : ok(answer).matches.map(({ title, shown }) => [title, shown]);
  };
  for (const [device, client] of [
    [me, w.browser],
    [reader, ada],
  ])
    for (const key of ["WEB-1", "APP-1", "APP-2", "TASK-1"]) expect(await device.byKey(key), key).toEqual(await inBrowser(client, key));
  w.f.instance.setOffline(true);
  expect(await me.shown(row)).toBe("WEB-1");
  for (const key of ["WEB-1", "app-1"]) expect(await me.byKey(key), key).toEqual([["Header", "WEB-1"]]);
  expect((await me.find("app-1"))[0]).toEqual(["Header", "WEB-1"]);
  // The app's project isn't theirs: its key answers as one that never was.
  expect(await reader.byKey("WEB-1")).toEqual([["Header", "WEB-1"]]);
  expect(await reader.byKey("APP-1")).toEqual([]);
  expect(await reader.find("APP-1")).toEqual([]);
  const held = await reader.replica.read("SELECT (SELECT group_concat(prefix || '-' || number) FROM database_row_keys) AS keys, (SELECT group_concat(body) FROM database_frames) AS frames");
  expect(held[0].keys).not.toContain("APP");
  expect(held[0].frames).not.toContain("APP-1");
});

it("opens an item by its address: from the server while it answers, from the copy without it, and the same for hidden and unknown", async () => {
  const w = await world();
  await w.add(w.tasks, "Header", { [w.project]: [w.web] });
  const ada = await inviteUser(w.f.instance.app, w.browser, { name: "Ada", email: "ada@example.test", password: "keys-passphrase" });
  const me = await w.ipad(w.browser, "me", w.selection);
  const stranger = await w.ipad(ada, "ada");
  const open = (device, key, online = true) =>
    findItems(key, {
      here: async (wanted) => (await device.engine.itemsByKey(wanted)).map(ofCopy),
      ask: online ? (wanted, signal) => itemsOnServer(device.client, device.identity, wanted, signal) : undefined,
      pause: 30_000,
    });
  expect(await open(me, "web-1")).toMatchObject({ matches: [{ databaseId: w.tasks, shown: "WEB-1", title: "Header", path: ["Tasks"] }] });
  expect(await open(me, "WEB-99")).toEqual({ matches: [] });
  expect(await open(stranger, "WEB-1")).toEqual(await open(stranger, "WEB-99"));
  w.f.intercept((path) => {
    if (path.startsWith("/api/items/")) throw new ConnectionError("offline");
  });
  expect(await open(me, "WEB-1")).toMatchObject({ partial: true, matches: [{ databaseId: w.tasks, shown: "WEB-1", path: ["Tasks"] }] });
  expect(await open(me, "WEB-99", false)).toEqual({ partial: true, matches: [] });
});

it("switches numbering by project on from the iPad, with a next number, once even if the answer is lost", async () => {
  const w = await world({ numbered: false });
  const [first, second, loose] = [
    await w.add(w.tasks, "First", { [w.project]: [w.web] }),
    await w.add(w.tasks, "Second", { [w.project]: [w.web] }),
    await w.add(w.tasks, "Loose"),
  ];
  const me = await w.ipad(w.browser, "me", w.selection, { databaseId: w.projects });
  const { numbering } = me.model;
  expect(numbering.supported()).toBe(true);
  const preview = await numbering.preview(w.tasks, w.ref, w.by);
  expect(preview).toMatchObject({ several: 0, total: 2, without: { items: 1 } });
  expect(preview.projects[0]).toMatchObject({ id: w.web, key: "WEB", items: 2, given: 2, next: 1 });

  const change = { numberBy: { ...w.by, prefix: "TASK" }, next: { [w.web]: 40 } };
  // Done on the server, and the answer lost on the way.
  let lose = true;
  const { transport } = numbering;
  const setMeaning = transport.setMeaning.bind(transport);
  transport.setMeaning = async (...args) => {
    await setMeaning(...args);
    if (lose) {
      lose = false;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
  };
  await expect(numbering.save(w.tasks, w.ref, change)).rejects.toMatchObject({ code: "timeout" });
  await numbering.save(w.tasks, w.ref, change);
  await me.sync();
  expect([await me.shown(first), await me.shown(second), await me.shown(loose)]).toEqual(["WEB-40", "WEB-41", "TASK-3"]);
  expect(await me.byKey("TASK-1")).toEqual([["First", "WEB-40"]]);
  const columns = await me.model.readColumns(w.selection);
  expect(columns.properties.find(({ id }) => id === w.ref).config.numberBy).toEqual(change.numberBy);

  // Refusals carry what the settings show.
  await expect(numbering.save(w.tasks, w.ref, { numberBy: change.numberBy, next: { [w.web]: 3 } })).rejects.toMatchObject({
    details: { serverCode: "next_number_low", refusal: expect.stringContaining("WEB") },
  });
  await numbering.save(w.tasks, w.ref, { numberBy: null });
  await w.add(w.projects, "Copy", { [w.key]: "WEB" }).catch(() => undefined);
  await me.sync();
  expect(await me.shown(first)).toBeUndefined();
  const refusal = await numbering.save(w.tasks, w.ref, { numberBy: w.by }).catch((error) => error.details);
  expect(refusal).toMatchObject({ serverCode: "project_keys_unfit", unfitKeys: { rows: expect.arrayContaining([expect.objectContaining({ key: "WEB", problem: "taken" })]) } });
});

it("refuses the setting to people who may not change the structure, as in the browser", async () => {
  const w = await world({ numbered: false });
  const ada = await inviteUser(w.f.instance.app, w.browser, { name: "Ada", email: "ada@example.test", password: "keys-passphrase" });
  for (const pageId of [w.tasks, w.projects])
    w.f.instance.app.db.insert(pagePermissions).values({ pageId, userId: await ada.id(), role: "viewer" }).run();
  const reader = await w.ipad(ada, "ada", w.selection);
  const stranger = await inviteUser(w.f.instance.app, w.browser, { name: "Eve", email: "eve@example.test", password: "keys-passphrase" });
  const eve = await w.ipad(stranger, "eve");
  const column = `/api/databases/${w.tasks}/properties/${w.ref}`;
  for (const [device, browser] of [
    [reader, ada],
    [eve, stranger],
  ]) {
    const refused = async (request) => (await request.catch((error) => error)).details;
    const preview = await browser.get(`${column}/numbering?${new URLSearchParams(w.by)}`);
    expect(await refused(device.model.numbering.preview(w.tasks, w.ref, w.by))).toMatchObject({ status: preview.statusCode, serverCode: preview.json().error });
    const saved = await browser.put(`${column}/meaning`, { numberBy: w.by });
    expect(await refused(device.model.numbering.save(w.tasks, w.ref, { numberBy: w.by }))).toMatchObject({ status: saved.statusCode, serverCode: saved.json().error });
    for (const { statusCode } of [preview, saved]) expect([403, 404]).toContain(statusCode);
  }
});
