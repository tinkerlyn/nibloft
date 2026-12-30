// A view as a section of an item's page on the iPad against the real server: the rows that the browser of the same person gets
// in the same section, moved and made without a connection too, and nothing for who can't open the shown database.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { inviteUser } from "../../../server/test/helpers.ts";
import { rowDefaults } from "../../src/database/defaults";
import { cardMoveWrites } from "../../src/database/model/board";
import { commitRowMove } from "../../src/database/writes";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

vi.setConfig({ testTimeout: 60_000 });

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function world() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const space = ok(await browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId: space, parentId: null, title })).database;
  const [projects, items] = [(await database("Projects")).id, await database("Items")];
  const column = async (name, type, config = {}) => ok(await browser.post(`/api/databases/${items.id}/properties`, { name, type, config })).property;
  const status = await column("Status", "select", { options: ["Open", "Closed"].map((name) => ({ id: name.toLowerCase(), name })) });
  const project = await column("Project", "relation", { databaseId: projects });
  const row = async (id, title, values = {}) => ok(await browser.post(`/api/databases/${id}/rows`, { title, values })).row.id;
  const [web, shop] = [await row(projects, "Website"), await row(projects, "Shop")];
  const ids = {};
  for (const [title, of, state] of [
    ["Menu", [web], "open"],
    ["Stock", [shop], "open"],
    ["Logo", [shop, web], "closed"],
    ["Loose", [], "open"],
  ])
    ids[title] = await row(items.id, title, { [project.id]: of, [status.id]: state });
  const own = items.views[0].id;
  const made = ok(
    await browser.post(`/api/databases/${items.id}/views`, {
      name: "For the page",
      type: "board",
      owner: { pageId: projects, blockId: "made" },
    }),
  ).view.id;
  const sorts = [{ propertyId: items.properties[0].id, direction: "desc" }];
  ok(await browser.patch(`/api/databases/${items.id}/views/${made}`, { config: { groupBy: status.id, sorts } }));
  const view = (id, viewId, within) => ({ id, kind: "view", title: "", folded: false, databaseId: items.id, viewId, ...(within && { within }) });
  const sections = [view("own", own, project.id), view("made", made, project.id), view("all", own)];
  const document = { format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: sections, side: [] }] }], properties: {} };
  const arrange = async (next, baseVersion) => ok(await browser.put(`/api/databases/${projects}/presentation`, { baseVersion, document: next }));
  await arrange(document, 0);
  const share = async (page, person, role) => ok(await browser.put(`/api/pages/${page}/shares`, { userId: await person.id(), role }));
  const person = (name) => inviteUser(f.instance.app, browser, { name, email: `${name.toLowerCase()}@example.test`, password: "sections-passphrase" });

  /** The rows that the browser's section holds, by the server's own reckoning: its file of them. */
  const onWeb = async ({ id, viewId }, page, client = browser) => {
    const file = await client.get(`/api/databases/${items.id}/export?${new URLSearchParams({ viewId, page, section: id })}`);
    expect(file.statusCode, file.body).toBe(200);
    return file.body.trim().split(/\r?\n/).slice(1).map((line) => line.split(",")[0].replaceAll('"', ""));
  };
  const ipad = async (client) => {
    const connection = await f.connect(client.cookie);
    const account = await f.open(connection, join(f.instance.dataDir, `ipad-${connection.identity.userId}`));
    expect(await account.engine.sync()).toEqual({ phase: "idle" });
    const { model } = account;
    const selection = { databaseId: items.id };
    /** The section as the page has it: with the view of the copy, or else the one that the server told of. */
    const place = async ({ viewId, within }, page) => {
      let shown;
      const stop = model.sectionViews.observe(items.id, viewId, { page, within }, (next) => (shown = next));
      await vi.waitFor(() => expect(shown).toBeDefined(), 10_000);
      stop();
      return { page, within, view: shown.made ? shown.view : undefined };
    };
    const read = async (section, page, group) => {
      const handle = model.openView(selection, { viewId: section.viewId, section: await place(section, page) });
      try {
        return await handle.read(0, 100, group);
      } finally {
        handle.close();
      }
    };
    return {
      ...account,
      selection,
      read,
      titles: async (...given) => (await read(...given))?.rows.map(({ row }) => row.title),
      ask: ({ id, viewId }, page) => model.sectionViews.ask(items.id, viewId, { host: projects, page, section: id }, new AbortController().signal),
    };
  };
  return { f, browser, projects, items: items.id, status, project, web, shop, ids, sections, document, arrange, share, person, onWeb, ipad, made };
}

it("has the rows that the browser of the same person gets, on each page: the owner and a viewer of both databases", async () => {
  const w = await world();
  const vera = await w.person("Vera");
  for (const id of [w.projects, w.items]) await w.share(id, vera, "viewer");
  const [own, made, all] = w.sections;
  for (const client of [w.browser, vera]) {
    const me = await w.ipad(client);
    await follow(me.model, me.selection);
    expect(await me.titles(made, w.web)).toBeUndefined();
    expect(await me.ask(made, w.web)).toBe(true);
    for (const page of [w.web, w.shop])
      for (const section of [own, made, all]) expect(await me.titles(section, page), section.id).toEqual(await w.onWeb(section, page, client));
    expect(await me.titles(own, w.web)).toEqual(["Menu", "Logo"]);
    expect(await me.titles(made, w.web, "closed")).toEqual(["Logo"]);
    expect(await me.titles(all, w.web)).toHaveLength(4);
  }
});

it("moves a card and makes one without a connection, and the browser has both after", async () => {
  const w = await world();
  const [, made] = w.sections;
  const me = await w.ipad(w.browser);
  await follow(me.model, me.selection);
  await me.ask(made, w.web);
  w.f.instance.setOffline(true);
  const { info, rows } = await me.read(made, w.web);
  const { row } = rows.find(({ row }) => row.title === "Menu");
  const prop = info.schema.properties.find(({ id }) => id === w.status.id);
  const writes = cardMoveWrites(row, { prop, from: "open", to: "closed" }, undefined, info.schema.properties);
  await commitRowMove(me.model, me.selection, info, true, { rowId: row.id, writes });
  expect(await me.titles(made, w.web, "closed")).toEqual(["Menu", "Logo"]);
  expect(await me.titles(made, w.web, "open")).toEqual([]);
  await me.model.createRow(me.selection, { id: randomUUID(), title: "Search", ...rowDefaults(info, "me", 1, "open") });
  expect(await me.titles(made, w.web, "open")).toEqual(["Search"]);
  expect(await me.titles(made, w.shop, "open")).toEqual(["Stock"]);

  w.f.instance.setOffline(false);
  await vi.waitFor(async () => {
    await me.engine.sync();
    expect(await w.onWeb(made, w.web)).toEqual(["Search", "Menu", "Logo"]);
  }, 30_000);
  const { database } = ok(await w.browser.get(`/api/databases/${w.items}`));
  expect(database.rows.find(({ title }) => title === "Menu").values[w.status.id]).toBe("closed");
});

it("hears that its view was changed or deleted, and is nothing for who loses the database", async () => {
  const w = await world();
  const [own, made] = w.sections;
  const vera = await w.person("Vera");
  for (const id of [w.projects, w.items]) await w.share(id, vera, "viewer");
  const me = await w.ipad(vera);
  await follow(me.model, me.selection);
  await me.ask(made, w.web);
  ok(await w.browser.patch(`/api/databases/${w.items}/views/${w.made}`, { config: { groupBy: w.status.id } }));
  await me.ask(made, w.web);
  expect(await me.titles(made, w.web)).toEqual(await w.onWeb(made, w.web, vera));
  // The last one of a section stays.
  const owner = { pageId: w.projects, blockId: "made" };
  ok(await w.browser.post(`/api/databases/${w.items}/views`, { name: "Another", type: "table", owner }));
  ok(await w.browser.delete(`/api/databases/${w.items}/views/${w.made}`));
  let shown;
  cleanup.push(me.model.sectionViews.observe(w.items, w.made, { page: w.web, within: w.project.id }, (next) => (shown = next)));
  expect(await me.ask(made, w.web)).toBe(true);
  await vi.waitFor(() => expect(shown).toMatchObject({ made: true, view: null }), 10_000);

  ok(await w.browser.delete(`/api/pages/${w.items}/shares/${await vera.id()}`));
  // Before this iPad has heard of it, the server says no more than of a section that isn't there.
  expect(await me.ask(own, w.web)).toBe(false);
  await me.engine.sync();
  await vi.waitFor(async () => expect(await me.replica.read("SELECT view_id FROM database_section_views")).toEqual([]), 10_000);
  await vi.waitFor(() => expect(shown).toBeUndefined(), 10_000);
});

it("is refused to who has the page alone, and to a device that asks for a database it can't open", async () => {
  const w = await world();
  const gil = await w.person("Gil");
  await w.share(w.web, gil, "editor");
  const connection = await w.f.connect(gil.cookie);
  const account = await connection.client.pinAccount(connection.identity);
  const ask = (section, database = w.items) =>
    account.request(`/api/mobile/v1/database/section?${new URLSearchParams({ databaseId: database, page: w.web, section })}`).then(
      () => "answered",
      ({ details }) => [details.status, details.serverCode],
    );
  const refused = await ask("own");
  expect(refused[0]).toBe(404);
  expect([await ask("made"), await ask("nothing"), await ask("own", w.web)]).toEqual([refused, refused, refused]);
});
