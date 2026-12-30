// The activity of an item on the iPad against the real server: what the browser of the same person is told, kept for reading
// without a connection, and gone with the access.
import { afterEach, expect, it, vi } from "vitest";
import { told } from "../../../server/test/activity-text.ts";
import { inviteUser } from "../../../server/test/helpers.ts";
import { ActivityFeed } from "../../src/database/model/rowActivity";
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
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId: space, parentId: null, title })).database.id;
  const [items, projects] = [await database("Items"), await database("Projects")];
  const column = async (name, type, config = {}) => ok(await browser.post(`/api/databases/${items}/properties`, { name, type, config })).property.id;
  const status = await column("Status", "select", { options: ["Open", "Closed"].map((name) => ({ id: name.toLowerCase(), name })) });
  const project = await column("Project", "relation", { databaseId: projects });
  const when = await column("When", "date");
  const row = async (id, title) => ok(await browser.post(`/api/databases/${id}/rows`, { title })).row.id;
  const [item, other, web] = [await row(items, "Fix login"), await row(items, "Other"), await row(projects, "Web")];
  const edit = async (values, id = item) => ok(await browser.patch(`/api/databases/${items}/rows/${id}`, { values }));
  const share = async (page, person, role) => ok(await browser.put(`/api/pages/${page}/shares`, { userId: await person.id(), role }));

  const ipad = async (person) => {
    const connection = await f.connect(person.cookie);
    const account = await f.open(connection, `${f.instance.dataDir}/ipad-${connection.identity.userId}`);
    expect(await account.engine.sync()).toEqual({ phase: "idle" });
    const feed = (selection, online = true) => {
      const opened = new ActivityFeed(account.model.activity, selection, item);
      cleanup.push(() => opened.close());
      opened.setOnline(online);
      return opened;
    };
    return { ...account, feed, kept: () => account.replica.read("SELECT row_id FROM database_row_activity") };
  };
  const asked = () => f.requests.filter(({ path }) => path.endsWith("/activity")).length;
  const onWeb = async (person, query = "") => ok(await person.get(`/api/pages/${item}/activity${query}`));
  return { f, browser, items, projects, item, other, web, status, project, when, edit, share, ipad, asked, onWeb };
}
const settled = (feed) => vi.waitFor(() => expect(feed.getSnapshot()).toMatchObject({ loading: false, failed: false, list: expect.anything() }), 10_000);

it("is what the browser of the same person is told: the owner, a viewer, and a guest with this item alone", async () => {
  const w = await world();
  const person = (name) => inviteUser(w.f.instance.app, w.browser, { name, email: `${name.toLowerCase()}@example.test`, password: "activity-passphrase" });
  const [vera, gil, sam] = [await person("Vera"), await person("Gil"), await person("Sam")];
  await w.share(w.items, vera, "viewer");
  await w.edit({ [w.status]: "open" });
  await w.edit({ [w.status]: "closed", [w.when]: { start: "2026-12-30", end: null } });
  await w.edit({ [w.project]: [w.web] });
  await w.share(w.item, gil, "viewer");
  ok(await w.browser.post(`/api/pages/${w.item}/comments`, { body: "Is this **done**?" }));

  const lists = {};
  for (const [name, client, selection] of [
    ["owner", w.browser, { databaseId: w.items }],
    ["viewer", vera, { databaseId: w.items }],
    ["guest", gil, { databaseId: w.items, rowId: w.item }],
  ]) {
    const me = await w.ipad(client);
    await follow(me.model, selection);
    const feed = me.feed(selection);
    await settled(feed);
    const { entries, next, unrecorded } = feed.getSnapshot().list;
    expect({ entries, next, unrecorded }, name).toEqual(await w.onWeb(client));
    lists[name] = entries.map(told);
    for (const filter of ["comments", "changes"]) {
      feed.setFilter(filter);
      await settled(feed);
      expect(feed.getSnapshot().list.entries, `${name}: ${filter}`).toEqual((await w.onWeb(client, `?filter=${filter}`)).entries);
    }
  }
  expect(lists.owner[1]).toMatch(/ added Web to Project$/);
  // Neither reads the projects.
  for (const name of ["viewer", "guest"]) expect(lists[name].join(), name).not.toContain("Web");

  // Somebody without access has no copy to ask from, and the route itself says no more than of a page that isn't there.
  const connection = await w.f.connect(sam.cookie);
  const account = await connection.client.pinAccount(connection.identity);
  await expect(account.request(`/api/pages/${w.item}/activity`)).rejects.toMatchObject({ details: { status: 404 } });
});

it("follows a change that the page hears of, and is there without a connection", async () => {
  const w = await world();
  const me = await w.ipad(w.browser);
  const selection = { databaseId: w.items };
  await follow(me.model, selection);
  const feed = me.feed(selection);
  await settled(feed);
  expect(w.asked()).toBe(1);
  await w.edit({ [w.status]: "open" }, w.other);
  expect(await me.model.refresh(selection)).toBe("current");
  await w.edit({ [w.status]: "open" });
  expect(await me.model.refresh(selection)).toBe("current");
  await vi.waitFor(() => expect(feed.getSnapshot().list.entries).toHaveLength(2), 10_000);
  // Once for the change of this row, not for the other's.
  expect(w.asked()).toBe(2);
  const before = feed.getSnapshot().list.entries;
  feed.close();

  w.f.instance.setOffline(true);
  const offline = me.feed(selection, false);
  await vi.waitFor(() => expect(offline.getSnapshot().list?.entries).toEqual(before), 10_000);
  expect(offline.getSnapshot().oldFrom).toEqual(expect.any(Number));
  expect(w.asked()).toBe(2);
});

it("is gone from the iPad once the access to the item has ended", async () => {
  const w = await world();
  const gil = await inviteUser(w.f.instance.app, w.browser, { name: "Gil", email: "gil@example.test", password: "activity-passphrase" });
  await w.share(w.item, gil, "viewer");
  const me = await w.ipad(gil);
  const selection = { databaseId: w.items, rowId: w.item };
  await follow(me.model, selection);
  const feed = me.feed(selection);
  await settled(feed);
  expect(await me.kept()).toEqual([{ row_id: w.item }]);
  ok(await w.browser.delete(`/api/pages/${w.item}/shares/${await gil.id()}`));
  await me.engine.sync();
  await me.model.refresh(selection).catch(() => undefined);
  await vi.waitFor(async () => expect(await me.kept()).toEqual([]), 10_000);
  await vi.waitFor(() => expect(feed.getSnapshot().list).toBeUndefined(), 10_000);
});
