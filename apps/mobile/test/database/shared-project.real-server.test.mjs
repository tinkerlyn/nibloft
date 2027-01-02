// Work in one project of a tracker on an iPad: what somebody may do with each item, where new ones go, and what is sent.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createDatabaseRow } from "../../src/database/writes";
import { mayChangeRow } from "../../src/database/model/rights";
import { readableDatabases } from "../../src/database/schema/choices";
import { queueDiscussion } from "../../src/discussion/model";
import { readPageAccess } from "../../src/document/edit/pageAccess";
import { downloadHierarchy } from "../../src/downloads/hierarchy";
import { settingsSource } from "../../src/downloads/settingsSource";
import { importOptions } from "../../src/import/destinations";
import { DiscoveryReplica } from "../../src/library/replica";
import { searchReplica } from "../../src/search/query";
import { indexCatalog, moveDestinations } from "../../src/sidebar/model";
import { readSidebarSnapshot } from "../../src/sync/view";
import { databaseRowParent } from "../../src/shell/state";
import { ok } from "./presentation-server.mjs";
import { sharedProject } from "./shared-project-server.mjs";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));
const sorted = (titles) => [...titles].sort();
const titles = (window) => window.rows.map(({ row }) => row.title);
/** What the iPad lets somebody do with each row, and what the server answers to the same from their browser. */
async function rights(f, device, account) {
  const { page, column } = f;
  const items = { databaseId: page.items, ...(account === "S" && { rowId: page.alone }) };
  const { info, rows } = await device.window(items);
  const shown = {};
  for (const { row } of rows) {
    const browser = await f.client[account].request("PATCH", `/api/databases/${page.items}/rows/${row.id}`, { values: { [column.estimate]: 8 } });
    const here = await device.model.setCells(items, row.id, { [column.estimate]: 9 }).then(() => true, () => false);
    expect(here, `${account} ${row.title}`).toBe(browser.statusCode === 200);
    expect(mayChangeRow(info.schema, row), `${account} ${row.title}`).toBe(here);
    const access = await device.replica.readSnapshot((tx) => readPageAccess(tx, row.id));
    shown[row.title] = access.role;
  }
  return { shown, create: info.canCreate, projects: info.projects?.map(({ title }) => title) };
}

it("lets everybody change on the iPad what they may change in the browser, item by item", async () => {
  const f = await sharedProject();
  const ofA = (role) => Object.fromEntries(["Item of A", "Plain item", "Item shared alone", "Item moved to A"].map((title) => [title, role]));
  const seen = {};
  for (const account of ["E", "G", "V", "S", "T", "H"]) {
    const device = await f.ipad(account);
    await device.open({ databaseId: f.page.items, ...(account === "S" && { rowId: f.page.alone }) });
    seen[account] = await rights(f, device, account);
  }
  expect(seen.E).toEqual({ shown: ofA("editor"), create: true, projects: ["Project A", "Empty project"] });
  expect(seen.H).toEqual({ shown: ofA("editor"), create: true, projects: ["Project A"] });
  expect(seen.G).toEqual({ shown: ofA("commenter"), create: false, projects: undefined });
  expect(seen.V).toEqual({ shown: ofA("viewer"), create: false, projects: undefined });
  expect(seen.S).toEqual({ shown: { "Item shared alone": "editor" }, create: false, projects: undefined });
  expect(seen.T).toMatchObject({ shown: ofA("editor"), create: true, projects: ["Project A"] });
  expect(Object.entries(seen.T.shown).filter(([, role]) => role === "viewer")).toHaveLength(3);
}, 90_000);

it("opens a shared project by its database, with its fields and its items, and again without a connection", async () => {
  const f = await sharedProject();
  const { page, column } = f;
  const { host, section, viewId, within } = await f.arrange();
  for (const account of ["E", "V"]) {
    const device = await f.ipad(account);
    await device.connected();
    const { tree } = await readSidebarSnapshot(device.replica);
    // What the app opens when somebody taps the project in the sidebar: nobody tells it more.
    const databaseId = databaseRowParent({ type: "page", id: page.a }, indexCatalog(tree).pages.get(page.a));
    expect(databaseId, account).toBe(page.projects);
    const project = { databaseId, rowId: page.a };
    const items = { databaseId: page.items };
    await device.open(project);
    await device.open(items);
    const shown = () => new Promise((done) => void device.model.sectionViews.observe(page.items, viewId, { page: page.a, within }, done));
    expect(await shown(), account).toMatchObject({ title: "Items", made: true, columnGone: false });
    expect(await device.model.sectionViews.ask(page.items, viewId, { host, page: page.a, section }, new AbortController().signal)).toBe(true);
    for (const offline of [false, true]) {
      device.setOffline(offline);
      const { info, rows } = await device.window(project);
      expect(titles({ rows }), account).toEqual(["Project A"]);
      expect(info.schema.properties.map(({ name }) => name), account).toEqual(expect.arrayContaining(["Key", "Items"]));
      const { view } = await shown();
      expect(view, account).toMatchObject({ id: "", type: "table" });
      const inside = await device.window(items, { viewId, section: { page: page.a, within, view } });
      expect(sorted(titles(inside)), account).toEqual(["Item moved to A", "Item of A", "Item shared alone", "Plain item"]);
      expect(inside.rows.every(({ row }) => row.values[column.project].includes(page.a))).toBe(true);
    }
  }
}, 60_000);

it("makes a new item in a project that the person may add to, and nowhere else", async () => {
  const f = await sharedProject();
  const { page, column, ids } = f;
  const e = await f.ipad("E");
  const items = { databaseId: page.items };
  await e.open(items);
  e.setOffline(true);
  const { info, rows } = await e.window(items);
  const make = (options = {}, where = info) => createDatabaseRow(e.model, items, where, ids.E, 1, randomUUID, options);
  const projectOf = async (id) => (await e.window(items)).rows.find(({ row }) => row.id === id)?.row.values[column.project];
  const asked = [];
  const ask = (answer) => async (name, projects) => (asked.push([name, projects.map(({ title }) => title)]), answer);

  // Several projects, and nothing names one: the person is asked.
  const chosen = await make({ ask: ask(page.empty) });
  expect(await projectOf(chosen)).toEqual([page.empty]);
  expect(asked).toEqual([["Project", ["Project A", "Empty project"]]]);
  expect(await make({ ask: ask(undefined) })).toBeUndefined();
  // Named: by the row it goes below, by the cells it is made with, by the view.
  asked.length = 0;
  const plain = rows.find(({ row }) => row.id === page.plain).row;
  expect(await projectOf(await make({ ask: ask(), near: plain, after: plain.id }))).toEqual([page.a]);
  expect(await projectOf(await make({ ask: ask(), values: { [column.project]: [page.empty] } }))).toEqual([page.empty]);
  const view = { ...info, view: { ...info.view, config: { ...info.view?.config, filters: [{ propertyId: column.project, operator: "contains", value: page.a }] } } };
  expect(await projectOf(await make({ ask: ask() }, view))).toEqual([page.a]);
  expect(asked).toEqual([]);
  // Nowhere else, whatever a caller says.
  const unsent = async () => (await e.replica.read("SELECT count(*) AS n FROM sync_outbox"))[0].n;
  const before = await unsent();
  const refused = { label: "mobileDatabase.noNewRowHere" };
  for (const project of [[page.b], [], [page.a, page.b]]) {
    await expect(e.model.createRow(items, { id: randomUUID(), values: { [column.project]: project } })).rejects.toMatchObject(refused);
  }
  await expect(e.model.createRow(items, { id: randomUUID(), values: {} })).rejects.toMatchObject(refused);
  // Nor can one be taken out of its project into another that isn't theirs.
  await expect(e.model.setCells(items, page.plain, { [column.project]: [page.b] })).rejects.toThrow();
  expect(await unsent()).toBe(before);

  e.setOffline(false);
  await e.connected([items]);
  expect(await e.unsent()).toEqual({ shown: [], recovery: [], files: [], locked: false });
  const stored = f.app.db.$client.prepare("SELECT props FROM pages WHERE id = ?");
  expect(JSON.parse(stored.get(chosen).props)[column.project]).toEqual([page.empty]);
}, 60_000);

it("offers for a person cell who can open the item, as the browser does", async () => {
  const f = await sharedProject();
  const { page, client, ids } = f;
  const e = await f.ipad("E");
  const items = { databaseId: page.items };
  await e.open(items);
  const named = await e.model.people.ofRow(items, page.plain);
  expect(named).toEqual(ok(await client.E.get(`/api/databases/${page.items}/rows/${page.plain}/people`)).people);
  expect(named.map(({ id }) => id)).toEqual(expect.arrayContaining([ids.E, ids.G, ids.V, ids.T]));
  expect(named.map(({ id }) => id)).not.toContain(ids.S);
  // Kept for when there is no connection: everybody they know of.
  await e.model.people.refresh(items);
  e.setOffline(true);
  expect((await e.model.people.read(items)).users.map(({ id }) => id)).toContain(ids.S);
  e.setOffline(false);
  // Where everybody can be named, nobody is asked about the row.
  const whole = { databaseId: page.reports };
  await e.open(whole);
  expect(await e.model.people.ofRow(whole, page.report)).toBeUndefined();
}, 60_000);

it("offers what the server takes in the cells that link, and says why it doesn't take the others", async () => {
  const f = await sharedProject();
  const { page, column, client } = f;
  // T reads all projects and items, and edits those of project A.
  const t = await f.ipad("T");
  const items = { databaseId: page.items };
  await t.open({ databaseId: page.projects });
  await t.open(items);
  for (const [cell, barred] of [[column.project, "error.projectNeeded"], [column.blocks, "error.linkNeedsEditor"]]) {
    const { rows } = await t.model.readRelationChoices(items, cell);
    expect(rows.length).toBeGreaterThan(3);
    for (const row of rows.filter(({ id }) => id !== page.plain)) {
      const { statusCode } = await client.T.request("PATCH", `/api/databases/${page.items}/rows/${page.plain}`, { values: { [cell]: [row.id] } });
      expect(row.barred, row.title).toBe(statusCode === 200 ? undefined : barred);
      if (row.barred) await expect(t.model.setCells(items, page.plain, { [cell]: [row.id] }, { checkAdvancedChoices: true }), row.title).rejects.toMatchObject({ label: barred });
    }
    expect(rows.some((row) => row.barred)).toBe(true);
  }
  // A new item can only be theirs, a new project can't.
  expect((await t.model.readRelationChoices(items, column.blocks)).canCreate).toBe(true);
  expect((await t.model.readRelationChoices(items, column.project)).canCreate).toBe(false);
}, 60_000);

it("moves an item into any of their projects, also one that has no items yet", async () => {
  const f = await sharedProject();
  const { page, column } = f;
  const items = { databaseId: page.items };
  const e = await f.ipad("E");
  await e.open(items);
  const named = async (query) => (await e.model.readRelationChoices(items, column.project, query))?.rows.map(({ title, barred }) => [title, barred]);
  const both = [["Empty project", undefined], ["Project A", undefined]];
  expect(sorted((await named()).map(String))).toEqual(both.map(String));
  expect(await named({ text: "empt" })).toEqual([both[0]]);
  expect(await named({ text: "hidden" })).toEqual([]);
  expect(await named({ ids: [page.empty, page.a, page.b] })).toHaveLength(2);
  // Once that project itself is on the iPad, it is offered once.
  await e.open({ databaseId: page.projects, rowId: page.empty });
  expect(await named()).toHaveLength(2);
  // Who adds items nowhere is offered no project for it.
  const v = await f.ipad("V");
  await v.open(items);
  const { rows } = await v.model.readRelationChoices(items, column.project);
  expect(rows.map(({ title }) => title)).toEqual(["Project A"]);
  e.setOffline(true);
  await e.model.setCells(items, page.plain, { [column.project]: [page.empty] }, { checkAdvancedChoices: true });
  await expect(e.model.setCells(items, page.inA, { [column.project]: [page.b] }, { checkAdvancedChoices: true })).rejects.toThrow();
  e.setOffline(false);
  await e.connected([items]);
  expect(await e.unsent()).toEqual({ shown: [], recovery: [], files: [], locked: false });
  expect(JSON.parse(f.app.db.$client.prepare("SELECT props FROM pages WHERE id = ?").get(page.plain).props)[column.project]).toEqual([page.empty]);
  f.unshare("E", page.empty);
  await e.connected([items]);
  expect((await named()).map(([title]) => title)).toEqual(["Project A"]);
}, 60_000);

it("sends what was made, edited, linked and said offline in the project", async () => {
  const f = await sharedProject();
  const { page, column, ids, client } = f;
  const e = await f.ipad("E");
  const items = { databaseId: page.items };
  const project = { databaseId: page.projects, rowId: page.a };
  await e.open(items);
  await e.open(project);
  await e.keep(page.plain);
  await e.engine.refreshDiscussion(page.plain);
  e.setOffline(true);
  // The project and its items are there without a connection.
  expect(titles(await e.window(project))).toEqual(["Project A"]);
  expect(sorted(titles(await e.window(items)))).toEqual(["Item moved to A", "Item of A", "Item shared alone", "Plain item"]);
  const made = randomUUID();
  await e.model.createRow(items, { id: made, values: { [column.project]: [page.a] }, title: "Made offline" });
  await e.model.setCells(items, made, { [column.estimate]: 21 });
  await e.model.setCells(items, page.plain, { [column.estimate]: 13, [column.blockedBy]: [made] });
  await e.type(page.plain, "Typed offline");
  await queueDiscussion(e.engine, page.plain, "", "Account E", { type: "comment.create", body: "Said offline" }, ids.E);
  e.setOffline(false);
  await e.connected([items]);
  expect(await e.unsent()).toEqual({ shown: [], recovery: [], files: [], locked: false });
  const read = (id) => f.app.db.$client.prepare("SELECT title, props, content_text AS text FROM pages WHERE id = ?").get(id);
  expect(JSON.parse(read(page.plain).props)).toMatchObject({ [column.estimate]: 13, [column.blockedBy]: [made] });
  expect(read(page.plain).text).toContain("Typed offline");
  expect(read(made).title).toBe("Made offline");
  expect(JSON.parse(read(made).props)).toMatchObject({ [column.project]: [page.a], [column.estimate]: 21 });
  expect(ok(await client.O.get(`/api/pages/${page.plain}/comments`)).threads.flatMap(({ comments }) => comments.map(({ body }) => body))).toEqual(["Said offline"]);
}, 60_000);

it("puts a tracker of which somebody has a project in no list of places", async () => {
  const f = await sharedProject();
  const { page } = f;
  const t = (key) => key;
  const places = async (account) => {
    const device = await f.ipad(account);
    await device.open({ databaseId: page.items });
    await device.keep(page.plain);
    const { replica, queue } = device;
    const { tree } = await readSidebarSnapshot(replica);
    const catalog = indexCatalog(tree);
    const shown = (nodes) => nodes.flatMap((node) => [node.page.id, ...shown(node.children)]);
    const source = settingsSource(replica, () => true);
    const stop = source.subscribe(() => undefined);
    await vi.waitFor(() => expect(source.getSnapshot()).toHaveProperty("rows"));
    const { nodes } = downloadHierarchy(source.getSnapshot(), queue.getSnapshot(), account === "E", t);
    stop();
    const library = await new DiscoveryReplica(replica, () => true, () => () => undefined).catalog();
    const own = ok(await f.client[account].get("/api/pages/" + page.plain)).page;
    return {
      sidebar: [...shown(tree.spaces.flatMap(({ roots }) => roots)), ...[...tree.shared, ...tree.favorites, ...tree.recents].map((entry) => (entry.page ?? entry).id)],
      databases: (await replica.readSnapshot(readableDatabases)).map(({ id }) => id),
      library: JSON.stringify(library),
      imports: JSON.stringify(importOptions(tree, "member", true)),
      moves: JSON.stringify(moveDestinations(catalog, { ...own, kind: "page", workspaceId: f.workspaceId }, "", t)),
      search: (await searchReplica(replica, "items")).map(({ id, pageId }) => pageId ?? id),
      downloads: [...nodes.values()].flatMap(({ target }) => (target?.kind === "page" ? [target.id] : [])),
    };
  };
  const e = await places("E");
  for (const list of ["sidebar", "databases", "library", "imports", "moves", "search", "downloads"]) expect(e[list], list).not.toContain(page.items);
  expect(e.sidebar).toContain(page.a);
  expect(e.databases).toContain(page.reports);
  // What is kept of its items can be given up, each by itself.
  expect(e.downloads).toContain(page.plain);
  // For somebody who has all of it, it is in them.
  const t2 = await places("T");
  for (const list of ["databases", "search", "downloads"]) expect(t2[list], list).toContain(page.items);
}, 60_000);
