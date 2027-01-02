// Changes made on the iPad in a project in which the person may not work any more: they stay locked, and go out once they may again.
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { queueDiscussion } from "../../src/discussion/model";
import { searchReplica } from "../../src/search/query";
import { ok } from "./presentation-server.mjs";
import { changed, locked, offlineChanges, onServer, places, sharedProject, unchanged } from "./shared-project-server.mjs";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));
const unlocked = { ...locked, locked: false };

/** An account with the tracker and two items on its iPad, one of each kind of change made there, and no connection. */
async function setup(as = "E", prepare = () => undefined) {
  const f = await sharedProject();
  const { page } = f;
  await prepare(f);
  const e = await f.ipad(as);
  const items = { databaseId: page.items };
  for (const selection of [items, { databaseId: page.projects, ...(as === "E" && { rowId: page.a }) }]) await e.open(selection);
  for (const id of [page.inA, page.plain]) {
    await e.keep(id);
    await e.engine.refreshDiscussion(id);
  }
  await e.connected();
  const all = { ...f, as, e, items };
  const { made } = await offlineChanges(all);
  const role = (name) => {
    f.unshare(as, page.a);
    if (name) f.share(as, page.a, name);
  };
  return { ...all, made, role };
}
const estimate = async ({ e, items, page, column }) => (await e.window(items))?.rows.find(({ row }) => row.id === page.plain)?.row.values[column.estimate];

it("keeps what was changed in a lost project locked, says so in one sentence, and sends it once the share is back", async () => {
  const f = await setup();
  const { page, e, made } = f;
  f.unshare("E", page.a);
  e.setOffline(false);
  e.posts.length = 0;
  await e.connected([f.items]);
  expect(await onServer(f, made)).toEqual(unchanged);
  expect(await e.unsent()).toEqual(locked);
  expect((await e.window(f.items)).rows).toEqual([]);
  expect(await searchReplica(e.replica, "offline")).toEqual([]);

  f.share("E", page.a, "editor");
  // The list of pages says nothing of the items. Their copy does, and the iPad asks for it by itself.
  e.later(10_000);
  vi.setSystemTime(Date.now() + 10_000);
  await e.engine.sync();
  expect((await e.unsent()).locked).toBe(true);
  await e.model.refreshFollowed();
  expect((await e.unsent()).locked).toBe(false);
  expect(await estimate(f)).toBe(42);
  await e.connected();
  await e.connected();
  expect(await onServer(f, made)).toEqual(changed(page));
  expect(await e.unsent()).toEqual(unlocked);
});

it("doesn't send it where the person may only read, nor into another project", async () => {
  const f = await setup();
  const { page, column, e, made } = f;
  f.unshare("E", page.a);
  e.setOffline(false);
  await e.connected([f.items]);
  f.share("E", page.b, "editor");
  await e.connected([f.items]);
  expect(await onServer(f, made)).toEqual(unchanged);
  expect(await e.unsent()).toEqual(locked);

  f.share("E", page.a, "viewer");
  await e.connected([f.items]);
  await e.connected([f.items]);
  expect(await onServer(f, made)).toEqual(unchanged);
  expect(await e.unsent()).toEqual(locked);
  // What the server has is there to read, without the changes.
  const { rows } = await e.window(f.items);
  expect(rows.find(({ row }) => row.id === page.plain).row.values[column.estimate]).toBe(3);
  expect(rows.some(({ row }) => row.id === made)).toBe(false);

  f.unshare("E", page.a);
  f.share("E", page.a, "editor");
  await e.connected([f.items]);
  await e.connected([f.items]);
  expect(await onServer(f, made)).toEqual(changed(page));
  expect(await e.unsent()).toEqual(unlocked);
});

it("sends nothing into a project that an item went to meanwhile", async () => {
  const f = await setup();
  const { page, e, made } = f;
  await f.move(page.plain, page.b);
  await f.move(page.inA, page.b);
  e.setOffline(false);
  await e.connected([f.items]);
  await e.connected([f.items]);
  const server = await onServer(f, made);
  expect(server).toEqual({ ...unchanged, made: [[[page.a], 11]] });
  const { shown, recovery } = await e.unsent();
  expect(JSON.stringify([shown, recovery])).not.toMatch(/Plain item|Item of A|HIDDEN/);
});

/** Who loses the right to edit project A and goes on reading it, and what they have beside it. */
const readers = [
  ["somebody with this project", "E", () => undefined],
  ["somebody who reads the whole tracker", "T", () => undefined],
  ["a member of the space who may only read there", "H", (f) => {
    f.app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')").run(f.workspaceId, f.ids.H);
    f.app.db.$client.prepare("DELETE FROM page_group_permissions WHERE page_id = ?").run(f.page.a);
    f.share("H", f.page.a, "editor");
  }],
];
it.each(readers)("locks what was changed by %s who may only read the project from now on, and sends it once they may edit again", async (_who, as, prepare) => {
  const f = await setup(as, prepare);
  const { page, e, made, role } = f;
  role("viewer");
  e.setOffline(false);
  e.posts.length = 0;
  // Nobody opens the tracker, neither now nor later.
  await e.connected();
  expect(await e.unsent()).toEqual(locked);
  expect(e.posts).toEqual([]);
  expect(await onServer(f, made)).toEqual(unchanged);
  expect((await estimate(f)) ?? 3).toBe(3);

  role("editor");
  await e.connected();
  await e.connected();
  expect(await onServer(f, made)).toEqual(changed(page));
  expect(await e.unsent()).toEqual(unlocked);
}, 60_000);

/** What somebody can add to an item, and nothing else waits with it. Each: the role that it needs, how it is made and what the server has of it. */
const additions = [
  ["a comment", "commenter", ({ e, page, ids }, as) => queueDiscussion(e.engine, page.plain, "", `Account ${as}`, { type: "comment.create", body: "Commented offline" }, ids[as]),
    async ({ client, page }) => ok(await client.O.get(`/api/pages/${page.plain}/comments`)).threads.flatMap(({ comments }) => comments.map(({ body }) => body)), ["Commented offline"]],
  ["a link", "editor", ({ e, page }) => e.linkPage(page.plain, page.inA, "Item of A"),
    async ({ client, page }) => ok(await client.O.get(`/api/pages/${page.plain}/page-links`)).links.map(({ title }) => title), ["Item of A"]],
];
/** An account with the tracker on its iPad that has added this to an item. */
async function adding(as, role, add) {
  const f = await sharedProject();
  const { page } = f;
  if (as === "T") f.unshare(as, page.a);
  if (as === "T") f.share(as, page.a, role);
  const e = await f.ipad(as);
  await e.open({ databaseId: page.items });
  await e.engine.refreshDiscussion(page.plain);
  e.setOffline(true);
  await add({ ...f, e }, as);
  return { ...f, e };
}

it.each(additions)("locks %s once somebody may only read the project, and sends it once they may add it again", async (_what, role, add, added, all) => {
  const f = await adding("T", role, add);
  const { page, e } = f;
  f.unshare("T", page.a);
  e.setOffline(false);
  await e.connected();
  expect(await e.unsent()).toEqual(locked);
  f.share("T", page.a, role);
  e.later(10_000);
  vi.setSystemTime(Date.now() + 10_000);
  await e.engine.sync();
  await e.model.refreshFollowed();
  // With the copy, and not only with the next change of the list of pages.
  expect(await e.unsent()).toEqual(unlocked);
  await e.connected();
  expect(await e.unsent()).toEqual(unlocked);
  expect(await added(f)).toEqual(all);
});

it("sends a link as soon as the item is theirs again", async () => {
  const [, role, add, added, all] = additions[1];
  const f = await adding("E", role, add);
  const { page, e } = f;
  await f.move(page.plain, page.b);
  f.unshare("E", page.a);
  e.setOffline(false);
  await e.connected();
  f.share("E", page.a, "editor");
  await e.connected();
  expect(await e.unsent()).toEqual(locked);
  expect(await added(f)).toEqual([]);
  // The server is asked about the item itself, so nobody waits for a copy.
  await f.move(page.plain, page.a);
  await e.connected();
  await e.connected();
  expect(await added(f)).toEqual(all);
  expect(await e.unsent()).toEqual(unlocked);
});

it("asks for the copy that a locked comment waits for once, and after a while again", async () => {
  const [, role, add, added, all] = additions[0];
  const f = await adding("E", role, add);
  const { page, e } = f;
  f.unshare("E", page.a);
  e.setOffline(false);
  await e.connected();
  await f.move(page.plain, page.b);
  f.share("E", page.a, "editor");
  await e.connected();
  expect(await e.unsent()).toEqual(locked);
  e.requests.length = 0;
  const asked = () => e.requests.filter((url) => url.includes(page.items)).length;
  // Nothing in the list of pages says that the item is theirs again.
  await f.move(page.plain, page.a);
  await e.connected();
  expect(asked()).toBe(0);
  expect(await e.unsent()).toEqual(locked);
  e.later(15 * 60_000);
  vi.setSystemTime(Date.now() + 15 * 60_000);
  await e.connected();
  await e.connected();
  expect(asked()).toBe(1);
  expect(await added(f)).toEqual(all);
  expect(await e.unsent()).toEqual(unlocked);
});

it("says nothing of an item that a page of their own was linked to, once the project is lost", async () => {
  const f = await sharedProject();
  const { page, client } = f;
  const own = await client.E.createPage(await client.E.personalWorkspace(), "My page");
  const e = await f.ipad("E");
  await e.open({ databaseId: page.items });
  e.setOffline(true);
  await e.linkPage(own, page.plain, "Plain item");
  expect((await e.engine.readPageLinks(own)).links.map(({ title }) => title)).toEqual(["Plain item"]);
  f.unshare("E", page.a);
  e.setOffline(false);
  await e.connected();
  expect(ok(await client.E.get(`/api/pages/${own}/page-links`)).links).toEqual([]);
  expect((await e.engine.readPageLinks(own)).links).toEqual([]);
  // That the page was linked to something is theirs to know.
  const { shown, locked: held } = await e.unsent();
  expect(shown.map(({ title }) => title)).toEqual(["My page"]);
  expect(held).toBe(false);
  expect(await places(e, ["Plain item"])).toEqual({});
});

it("sends by itself what was made in a project they still have when another one ends", async () => {
  const f = await sharedProject();
  const { page, column, client } = f;
  const { row } = ok(await client.O.post(`/api/databases/${page.items}/rows`, { title: "There already", values: { [column.project]: [page.empty], [column.estimate]: 5 } }));
  const e = await f.ipad("E");
  const items = { databaseId: page.items };
  await e.open(items);
  e.setOffline(true);
  const made = randomUUID();
  await e.model.createRow(items, { id: made, values: { [column.project]: [page.empty] }, title: "Made offline" });
  await e.model.setCells(items, row.id, { [column.estimate]: 42 });
  f.unshare("E", page.a);
  e.setOffline(false);
  await e.connected();
  await e.connected();
  expect(await e.unsent()).toEqual(unlocked);
  const stored = (id) => JSON.parse(f.app.db.$client.prepare("SELECT props FROM pages WHERE id = ?").get(id).props);
  expect(stored(made)[column.project]).toEqual([page.empty]);
  expect(stored(row.id)[column.estimate]).toBe(42);
});
