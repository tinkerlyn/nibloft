import { afterEach, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../../../server/src/auth/sessions.ts";
import { createUser } from "../../../server/src/users.ts";
import { usePartialDatabases } from "../../../server/test/helpers.ts";
import { createEditSession } from "../../src/database/cells/core/editSession";
import { liveTiming } from "../../src/database/model/live";
import { fixture, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  usePartialDatabases(false);
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** What the package promises, from the browser's answer until it shows on the iPad. */
const bound = 5_000;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const viewer = () => ({ allowed: () => true, lost: () => expect.unreachable("the copy was lost") });

/** Reads what a page shows, as it does by itself, until it is right. Nothing here asks the server. */
async function shows(read, expected, within = bound) {
  const started = performance.now();
  for (;;) {
    const seen = await read();
    try {
      expect(seen).toEqual(expected);
      return performance.now() - started;
    } catch (error) {
      if (performance.now() - started > within) throw error;
    }
    await wait(25);
  }
}

/** A tracker with a board by status, opened on one iPad as a page opens it. */
async function tracker() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Items" }));
  const path = "/api/databases/" + database.id;
  const options = ["todo", "doing"].map((id) => ({ id, name: id, color: "gray" }));
  const property = async (type, name, config) => ok(await browser.post(path + "/properties", { type, name, config })).property;
  const status = await property("select", "Status", { options });
  const amount = await property("number", "Amount");
  const add = async (title, values) => ok(await browser.post(path + "/rows", { title, values })).row.id;
  const rows = [];
  for (const title of ["A", "B", "C"]) rows.push(await add(title, { [status.id]: "todo", [amount.id]: 1 }));
  const board = ok(await browser.post(path + "/views", { name: "Board", type: "board" })).view;
  ok(await browser.patch(path + "/views/" + board.id, { config: { groupBy: status.id } }));
  const selection = { databaseId: database.id };
  const credentials = await f.connect();
  const account = await f.open(credentials);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  const load = async (selection) => expect(await account.model.loadForViewing(selection, new AbortController(), () => true)).toBe("current");
  await load(selection);
  const open = (options, of = selection) => {
    const view = account.model.openView(of, options);
    cleanup.push(() => view.close());
    return view;
  };
  const watch = (of = selection) => {
    const stop = account.model.followLive(of, viewer());
    cleanup.push(stop);
    return stop;
  };
  return { f, browser, workspaceId, path, status, amount, rows, add, board, selection, credentials, ...account, load, open, watch };
}

const asked = (f) => f.requests.filter(({ path }) => path.includes("/database/") || path.endsWith("/sessions/current"));

it("shows what others change in an open database, by itself and within five seconds", async () => {
  const t = await tracker();
  const { browser, path, status, amount, rows, board } = t;
  const [a, b, c] = rows;
  const table = t.open({});
  const cards = t.open({ viewId: board.id });
  const page = t.open({ rowPageId: a });
  t.watch();
  const row = async () => (await page.readRowWindow(a)).rows[0].row;
  const titles = async (view, group) => (await view.read(0, 50, group)).rows.map(({ row }) => row.title);
  const took = {};

  ok(await browser.patch(`${path}/rows/${a}`, { values: { [amount.id]: 7 } }));
  took.cell = await shows(async () => (await row()).values[amount.id], 7);
  ok(await browser.post(path + "/rows", { title: "D", values: { [status.id]: "todo" } }));
  took.newRow = await shows(() => titles(table), ["A", "B", "C", "D"]);
  ok(await browser.delete(`/api/pages/${b}`));
  took.trashedRow = await shows(() => titles(table), ["A", "C", "D"]);
  ok(await browser.patch(`${path}/rows/${c}`, { values: { [status.id]: "doing" } }));
  took.card = await shows(async () => [await titles(cards, "todo"), await titles(cards, "doing")], [["A", "D"], ["C"]]);
  ok(await browser.patch(`${path}/rows/${a}`, { values: { [status.id]: "doing" } }));
  ok(await browser.post(`${path}/rows/${c}/move`, { before: a }));
  took.ranked = await shows(() => titles(cards, "doing"), ["C", "A"]);
  ok(await browser.patch(`${path}/views/${board.id}`, { config: { groupBy: status.id, filters: [{ propertyId: amount.id, operator: "gte", value: 7 }] } }));
  took.filter = await shows(async () => (await cards.read(0, 0)).info.count, 1);
  const options = [
    { id: "todo", name: "Next", color: "gray" },
    { id: "doing", name: "doing", color: "gray" },
  ];
  ok(await browser.patch(`${path}/properties/${status.id}`, { config: { options } }));
  took.option = await shows(async () => (await table.read(0, 0)).info.schema.properties.find(({ id }) => id === status.id).config.options[0].name, "Next");
  const section = { id: "section", kind: "properties", title: "First", folded: false, items: [{ propertyId: amount.id, show: "always" }] };
  const document = { format: 1, layouts: [{ id: "one", name: "", tabs: [{ id: "tab", name: "", main: [section], side: [] }] }], properties: {} };
  ok(await browser.put(path + "/presentation", { baseVersion: 0, document }));
  took.arrangement = await shows(async () => (await page.readRowWindow(a)).arrangement?.document, document);

  for (const [change, ms] of Object.entries(took)) expect(ms, change).toBeLessThan(bound);
  if (process.env.NIBLOFT_LIVE_TIMES) console.log(took);
}, 90_000);

it("asks only for what is on screen: not for another database it keeps, not in the background, and once on coming back", async () => {
  const t = await tracker();
  const { f, browser, path, amount, rows, selection, workspaceId } = t;
  const other = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Other" })).database;
  expect(await t.engine.sync()).toEqual({ phase: "idle" });
  await t.load({ databaseId: other.id });
  const seen = [];
  f.intercept((pathname, _body, url) => void (pathname.includes("/database/") && seen.push(new URL(url).searchParams.get("databaseId"))));
  const elsewhere = t.open({}, { databaseId: other.id });
  const page = t.open({});
  // Two panes with the same database, one of them closed soon.
  const [first, second] = [t.watch(), t.watch()];
  ok(await browser.post(`/api/databases/${other.id}/rows`, { title: "Not on screen" }));
  await wait(liveTiming.interval + 1_000);
  first();
  expect(seen).toEqual([selection.databaseId]);
  expect((await elsewhere.read(0, 10)).rows).toEqual([]);

  f.putInFront(false);
  t.model.readinessChanged();
  seen.length = 0;
  const amounts = async () => (await page.read(0, 10)).rows.map(({ row }) => row.values[amount.id]);
  ok(await browser.patch(`${path}/rows/${rows[0]}`, { values: { [amount.id]: 5 } }));
  await wait(liveTiming.interval + 1_500);
  expect(seen).toEqual([]);
  expect(await amounts()).toEqual([1, 1, 1]);
  f.putInFront(true);
  t.model.readinessChanged();
  expect(await shows(amounts, [5, 1, 1])).toBeLessThan(1_500);
  expect(seen).toEqual([selection.databaseId]);

  second();
  seen.length = 0;
  ok(await browser.patch(`${path}/rows/${rows[0]}`, { values: { [amount.id]: 6 } }));
  await wait(liveTiming.interval + 1_000);
  expect(seen).toEqual([]);
}, 60_000);

it("asks with one small request while nothing changes, and writes nothing", async () => {
  const t = await tracker();
  t.watch();
  t.f.requests.length = 0;
  const written = [];
  cleanup.push(t.replica.subscribe(({ changes }) => written.push(...changes)));
  await wait(2 * liveTiming.interval + 1_500);
  expect(asked(t.f).map(({ path }) => path)).toEqual(Array(2).fill("/api/mobile/v1/database/changes"));
  expect(written).toEqual([]);
}, 30_000);

it("keeps an edit in progress, and asks about it only when the same cell was changed", async () => {
  const t = await tracker();
  const { browser, path, amount, status, rows, selection } = t;
  const [a] = rows;
  const page = t.open({ rowPageId: a });
  t.watch();
  const cell = async (id) => (await page.readRowWindow(a)).rows[0].row.values[id];
  // As the cell's editor does it: what it started from, what was typed, and what the page shows when it is saved.
  const edit = createEditSession(await cell(amount.id));
  const save = async (value) => edit.submit(await cell(amount.id), value, (next) => t.model.setCells(selection, a, { [amount.id]: next }));
  ok(await browser.patch(`${path}/rows/${a}`, { values: { [status.id]: "doing" } }));
  await shows(() => cell(status.id), "doing");
  expect(await save(20)).toBe("saved");
  expect(await t.engine.sync()).toEqual({ phase: "idle" });
  expect(await t.engine.readNotSent()).toEqual([]);
  expect(ok(await browser.get(`${path}/rows/${a}`)).row.values).toMatchObject({ [amount.id]: 20, [status.id]: "doing" });

  const second = createEditSession(await cell(amount.id));
  ok(await browser.patch(`${path}/rows/${a}`, { values: { [amount.id]: 30 } }));
  await shows(() => cell(amount.id), 30);
  expect(await second.submit(await cell(amount.id), 40, () => expect.unreachable("written over"))).toBe("conflict");
}, 60_000);

it("doesn't take its own changes for somebody else's", async () => {
  const t = await tracker();
  const { browser, path, amount, rows, selection, workspaceId } = t;
  const places = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Places" })).database;
  const [dunes, harbour, marsh] = await Promise.all(
    ["Dunes", "Harbour", "Marsh"].map(async (title) => ok(await browser.post(`/api/databases/${places.id}/rows`, { title })).row.id),
  );
  const link = ok(await browser.post(path + "/properties", { type: "relation", name: "Place", config: { databaseId: places.id }, twoWay: true })).property.id;
  expect(await t.engine.sync()).toEqual({ phase: "idle" });
  await t.load({ databaseId: places.id });
  await t.load(selection);
  const [a] = rows;
  const page = t.open({ rowPageId: a });
  t.watch();
  t.watch({ databaseId: places.id });
  const values = async () => (await page.readRowWindow(a)).rows[0].row.values;
  const until = performance.now() + 2.5 * liveTiming.interval;
  let count = 0;
  // Typing and linking all the time, before, during and after asking. Sent every sixth time: the server takes twelve a minute.
  while (performance.now() < until) {
    count++;
    await t.model.setCells(selection, a, { [amount.id]: count });
    await t.model.setCells(selection, a, { [link]: count % 2 ? [dunes] : [dunes, harbour] });
    if (count % 6 === 0) expect(await t.engine.sync()).toEqual({ phase: "idle" });
    expect((await values())[amount.id]).toBe(count);
    await wait(200);
  }
  await t.model.setCells(selection, a, { [amount.id]: 1_000, [link]: [dunes, marsh] });
  expect((await values())[amount.id]).toBe(1_000);
  expect(await t.engine.sync()).toEqual({ phase: "idle" });
  expect(await t.engine.readNotSent()).toEqual([]);
  const row = ok(await browser.get(`${path}/rows/${a}`)).row;
  expect(row.values[amount.id]).toBe(1_000);
  expect([...row.values[link]].sort()).toEqual([dunes, marsh].sort());
  // And what was sent is let go once the copy has it.
  await shows(() => t.replica.read("SELECT id FROM sync_outbox"), []);
  expect((await values())[amount.id]).toBe(1_000);
}, 90_000);

it("says that a copy is no longer updated, doesn't ask again at once, and goes on when it can", async () => {
  const t = await tracker();
  const { f, browser, path, rows, amount, selection } = t;
  const page = t.open({});
  let copy;
  cleanup.push(t.model.observeCopy(selection, (value) => (copy = value)));
  t.watch();
  let refused = 0;
  f.intercept((pathname) => {
    if (!pathname.endsWith("/database/changes")) return;
    refused++;
    return { status: 413, headers: {}, body: '{"error":"database_projection_too_large"}' };
  });
  await shows(async () => copy?.stopped, "too_large");
  await wait(2 * liveTiming.interval);
  expect(refused).toBe(1);
  f.intercept(undefined);
  ok(await browser.patch(`${path}/rows/${rows[0]}`, { values: { [amount.id]: 9 } }));
  f.putInFront(false);
  t.model.readinessChanged();
  f.putInFront(true);
  t.model.readinessChanged();
  await shows(async () => (await page.read(0, 1)).rows[0].row.values[amount.id], 9);
  await shows(async () => copy?.stopped, undefined);
}, 60_000);

it("hides a copy whose access ended, and says so to its page", async () => {
  const t = await tracker();
  const { f, browser, path, rows, amount } = t;
  const db = f.instance.app.db;
  const { id: userId } = await createUser(db, { name: "Reader", email: "reader@example.test", password: "fixture-password", role: "member", locale: "en" });
  const shares = `/api/pages/${rows[0]}/shares`;
  ok(await browser.put(shares, { userId, role: "viewer" }));
  const reader = await f.secondDevice(SESSION_COOKIE + "=" + createSession(db, userId).token);
  expect(await reader.engine.sync()).toEqual({ phase: "idle" });
  const single = { databaseId: t.selection.databaseId, rowId: rows[0] };
  expect(await reader.model.loadForViewing(single, new AbortController(), () => true)).toBe("current");
  const page = reader.model.openView(single);
  cleanup.push(() => page.close());
  let lost = 0;
  cleanup.push(reader.model.followLive(single, { allowed: () => true, lost: () => lost++ }));
  const value = async () => (await page.readRowWindow(rows[0]))?.rows[0].row.values[amount.id];
  ok(await browser.patch(`${path}/rows/${rows[0]}`, { values: { [amount.id]: 3 } }));
  await shows(value, 3);
  ok(await browser.delete(`${shares}/${userId}`));
  await shows(value, undefined);
  await shows(async () => lost, 1);
  f.requests.length = 0;
  await wait(liveTiming.interval + 1_000);
  expect(asked(f)).toEqual([]);
}, 60_000);

it("follows what somebody may read: a project shared with them, and one they lose, while they edit", async () => {
  usePartialDatabases(true);
  const t = await tracker();
  const { f, browser, workspaceId, path, rows, amount, selection } = t;
  const [a] = rows;
  const db = f.instance.app.db;
  const projects = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Projects" })).database.id;
  const project = async (title) => ok(await browser.post(`/api/databases/${projects}/rows`, { title })).row.id;
  const [app, web] = [await project("App"), await project("Web")];
  const property = async (type, name, config) => ok(await browser.post(path + "/properties", { type, name, config })).property.id;
  const link = await property("relation", "Project", { databaseId: projects });
  const when = { propertyId: link, isAnyOf: [web] };
  const area = await property("select", "Area", {
    options: [
      { id: "all", name: "All", color: "gray" },
      { id: "web", name: "Web", color: "gray", when },
    ],
  });
  ok(await browser.patch(`${path}/rows/${a}`, { values: { [link]: [app, web] } }));
  const { id: userId } = await createUser(db, { name: "Reader", email: "reader@example.test", password: "fixture-password", role: "member", locale: "en" });
  ok(await browser.put(`/api/pages/${selection.databaseId}/shares`, { userId, role: "editor" }));
  ok(await browser.put(`/api/pages/${app}/shares`, { userId, role: "viewer" }));
  const reader = await f.secondDevice(SESSION_COOKIE + "=" + createSession(db, userId).token);
  expect(await reader.engine.sync()).toEqual({ phase: "idle" });
  expect(await reader.model.loadForViewing(selection, new AbortController(), () => true)).toBe("current");
  const page = reader.model.openView(selection, { rowPageId: a });
  cleanup.push(() => page.close());
  cleanup.push(reader.model.followLive(selection, viewer()));
  const values = async () => (await page.readRowWindow(a))?.rows[0]?.row.values;
  const seen = async () => {
    const schema = (await page.read(0, 0))?.info?.schema;
    return [(await values())?.[link], schema?.properties.find(({ id }) => id === area).config.options.map(({ id }) => id)];
  };
  expect(await seen()).toEqual([[app], ["all"]]);
  const edit = createEditSession((await values())[amount.id]);

  ok(await browser.put(`/api/pages/${web}/shares`, { userId, role: "viewer" }));
  await shows(seen, [
    [app, web],
    ["all", "web"],
  ]);
  ok(await browser.delete(`/api/pages/${web}/shares/${userId}`));
  await shows(seen, [[app], ["all"]]);
  expect(await edit.submit((await values())[amount.id], 5, (next) => reader.model.setCells(selection, a, { [amount.id]: next }))).toBe("saved");
  expect(await reader.engine.sync()).toEqual({ phase: "idle" });
  expect(await reader.engine.readNotSent()).toEqual([]);
  expect(ok(await browser.get(`${path}/rows/${a}`)).row.values).toMatchObject({ [amount.id]: 5, [link]: [app, web] });
}, 60_000);
