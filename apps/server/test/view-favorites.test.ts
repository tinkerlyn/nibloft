/** Saved views in the sidebar, below the favorite pages. */
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { FavoriteView, PageRole } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { databaseViews, pagePermissions } from "../src/db/schema.js";
import { purgeOrphanViews } from "../src/databases.js";
import { insertUser } from "../src/users.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker } from "./project-leaks-data.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
/** A space of Boris alone. */
let space: string;
let tasks: string;
let web: string;
let sprint: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const database = async (title: string, workspaceId = space) => ok(await boris.post("/api/databases", { workspaceId, title })).database.id as string;
const view = async (name: string, on = tasks, more: object = {}) => ok(await boris.post(`/api/databases/${on}/views`, { name, type: "table", ...more })).view.id as string;
const page = async (title: string, parentId: string | null = null) => boris.createPage(space, title, parentId);
const linked = (name: string, pageId: string) => view(name, tasks, { owner: { pageId, blockId: `block-${name}` } });
const mark = (who: Client, viewId: string) => who.put(`/api/favorite-views/${viewId}`, {});
const listed = async (who: Client) => ok<{ views: FavoriteView[] }>(await who.get("/api/favorite-views")).views;
const names = async (who: Client) => (await listed(who)).map(({ name }) => name);
const share = async (pageId: string, who: Client, role: PageRole = "viewer") => ok(await boris.put(`/api/pages/${pageId}/shares`, { userId: await who.id(), role }));
const unshare = async (pageId: string, who: Client) => ok(await boris.delete(`/api/pages/${pageId}/shares/${await who.id()}`));
const trash = async (id: string) => ok(await boris.delete(`/api/pages/${id}`));
const restore = async (id: string) => ok(await boris.post(`/api/pages/${id}/restore`));
const stored = () => app.db.$client.prepare("SELECT count(*) FROM favorite_views").pluck().get() as number;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  space = await boris.personalWorkspace();
  tasks = await database("Tasks");
  [web, sprint] = [await view("Web board"), await view("Sprint table")];
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

describe("favorite views", () => {
  it("are kept for each person, in the order chosen", async () => {
    for (const id of [web, sprint]) ok(await mark(boris, id));
    // Marking twice changes nothing.
    ok(await mark(boris, web));
    expect(await listed(boris)).toEqual([
      { id: web, name: "Web board", type: "table", database: { id: tasks, title: "Tasks", icon: null, workspaceId: space }, page: null },
      expect.objectContaining({ id: sprint, name: "Sprint table" }),
    ]);
    expect(await names(alice)).toEqual([]);

    // The same views, starred by somebody else: ordering and unmarking them moves only their own stars.
    await share(tasks, alice);
    for (const id of [web, sprint]) ok(await mark(alice, id));
    ok(await alice.post("/api/favorite-views/order", { viewIds: [sprint, web] }));
    ok(await alice.delete(`/api/favorite-views/${web}`));
    expect(await names(alice)).toEqual(["Sprint table"]);
    expect(await names(boris)).toEqual(["Web board", "Sprint table"]);

    ok(await boris.post("/api/favorite-views/order", { viewIds: [sprint, web] }));
    expect(await names(boris)).toEqual(["Sprint table", "Web board"]);
    ok(await boris.delete(`/api/favorite-views/${sprint}`));
    expect(await names(boris)).toEqual(["Web board"]);
  });

  it("answers a view that can't be opened like one that doesn't exist, and counts none", async () => {
    const unknown = await mark(alice, randomUUID());
    expect(unknown.statusCode).toBe(404);
    const hidden = await mark(alice, web);
    expect([hidden.statusCode, hidden.body]).toEqual([404, unknown.body]);
    expect(stored()).toBe(0);
    // Unmarking and ordering say the same about one that is there and one that isn't.
    for (const id of [web, randomUUID()]) {
      expect(ok(await alice.delete(`/api/favorite-views/${id}`))).toEqual({ ok: true });
      expect(ok(await alice.post("/api/favorite-views/order", { viewIds: [id] }))).toEqual({ ok: true });
    }
  });

  it("go with the access to them and come back with it, and touch nobody else's", async () => {
    const other = await database("Other");
    const theirs = await view("Theirs", other);
    await share(tasks, alice);
    await share(other, alice);
    for (const id of [web, theirs, sprint]) ok(await mark(alice, id));
    ok(await mark(boris, web));
    await unshare(tasks, alice);
    // Neither in the list, nor as a gap in it.
    expect(await names(alice)).toEqual(["Theirs"]);
    expect((await mark(alice, web)).statusCode).toBe(404);
    // What she orders or unmarks is hers alone.
    ok(await alice.post("/api/favorite-views/order", { viewIds: [theirs] }));
    ok(await alice.delete(`/api/favorite-views/${theirs}`));
    expect(await names(boris)).toEqual(["Web board"]);
    await share(tasks, alice);
    expect(await names(alice)).toEqual(["Web board", "Sprint table"]);
  });

  it("are left out while their database is in the trash, and gone with a view, a database or an account", async () => {
    const other = await database("Other");
    const theirs = await view("Theirs", other);
    await share(tasks, alice);
    for (const id of [web, sprint, theirs]) ok(await mark(boris, id));
    ok(await mark(alice, web));

    await trash(tasks);
    expect(await names(boris)).toEqual(["Theirs"]);
    expect((await mark(boris, web)).statusCode).toBe(404);
    await restore(tasks);
    expect(await names(boris)).toEqual(["Web board", "Sprint table", "Theirs"]);

    ok(await boris.delete(`/api/databases/${tasks}/views/${sprint}`));
    expect(stored()).toBe(3);

    ok(await boris.request("DELETE", `/api/admin/users/${await alice.id()}`, { email: "alice@example.com", teams: [] }));
    expect(stored()).toBe(2);

    await trash(tasks);
    ok(await boris.delete(`/api/pages/${tasks}/permanent`));
    expect(stored()).toBe(1);
    expect(await names(boris)).toEqual(["Theirs"]);
  });

  it("of a linked view name its page, and are for whoever can open both", async () => {
    const host = await page("Mine");
    const inPage = await linked("On a page", host);
    const inBlock = await view("In a synced block", tasks, { owner: { pageId: ok(await boris.post(`/api/pages/${host}/synced-blocks`, { content: [{ type: "paragraph" }] })).id, blockId: "b" } });
    // The view of a section of a layout is on no page alone.
    const section = await view("Of a layout", tasks, { owner: { pageId: tasks, blockId: "section" } });
    app.db.update(databaseViews).set({ orphanedAt: null }).where(eq(databaseViews.id, section)).run();
    for (const id of [inBlock, section]) expect((await mark(boris, id)).statusCode, id).toBe(404);

    // Alice reads the database, not the page.
    await share(tasks, alice);
    expect((await mark(alice, inPage)).statusCode).toBe(404);
    await share(host, alice);
    ok(await mark(alice, inPage));
    expect(await listed(alice)).toEqual([expect.objectContaining({ id: inPage, page: { id: host, title: "Mine", workspaceId: space } })]);
    await unshare(host, alice);
    expect(await names(alice)).toEqual([]);
    await share(host, alice);

    // Its page in the trash, or its block taken out of the page: gone until that is undone.
    await trash(host);
    expect(await names(alice)).toEqual([]);
    await restore(host);
    await share(host, alice);
    expect(await names(alice)).toEqual(["On a page"]);
    app.db.update(databaseViews).set({ orphanedAt: 1 }).where(eq(databaseViews.id, inPage)).run();
    expect(await names(alice)).toEqual([]);
    expect((await mark(alice, inPage)).statusCode).toBe(404);
    purgeOrphanViews(app.db);
    expect(stored()).toBe(0);
  });
});

describe("favorite views of somebody who has one project", () => {
  it("are those they can open on a page: never the database's own, and no linked view of a page they can't read", async () => {
    // The tracker sets up an instance of its own.
    await app.close();
    app = await makeApp();
    const tracker = await makeLeakTracker(app);
    await tracker.followProjects();
    const { page: at, client } = tracker;
    const owner = client.O;
    const items = `/api/databases/${at.items}`;
    const made = async (name: string, body: object = {}) => ok(await owner.post(`${items}/views`, { name, type: "table", ...body })).view.id as string;
    const own = await made("Own");
    const onProject = await made("On the project", { owner: { pageId: at.a, blockId: "mine" } });
    const elsewhere = await made("On another project", { owner: { pageId: at.b, blockId: "theirs" } });
    // On a page the guest reads, with a condition that names the project they don't.
    const naming = await made("Naming another project", { owner: { pageId: at.a, blockId: "naming" } });
    ok(await owner.patch(`${items}/views/${naming}`, { config: { filters: [{ id: "f", propertyId: tracker.column.project, operator: "contains", value: at.b }] } }));
    // On a page outside the database.
    const host = await owner.createPage(tracker.workspaceId, "Notes of a meeting");
    const outside = await made("On a page outside", { owner: { pageId: host, blockId: "outside" } });
    const person = (name: string, shares: [string, PageRole][]) => {
      const { id } = app.db.transaction((tx) => insertUser(tx, { name, email: `${name}@example.test`, role: "member", locale: "en", passwordHash: "fixture" }));
      const guest = new Client(app);
      guest.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
      for (const [pageId, role] of shares) app.db.insert(pagePermissions).values({ pageId, userId: id, role }).run();
      return guest;
    };
    const guest = person("guest", [[at.a, "viewer"]]);
    // Only an item: the database doesn't open, also where a view of it lies on a page they can read.
    const alone = person("alone", [[at.inA, "editor"], [host, "viewer"]]);
    const unknown = (await mark(guest, randomUUID())).body;
    for (const [who, id] of [[guest, own], [guest, elsewhere], [guest, naming], [guest, outside], [alone, onProject], [alone, own], [alone, outside]] as const) {
      const answer = await mark(who, id);
      expect([answer.statusCode, answer.body]).toEqual([404, unknown]);
    }
    ok(await mark(guest, onProject));
    expect(await listed(guest)).toEqual([expect.objectContaining({ name: "On the project", page: expect.objectContaining({ id: at.a }) })]);
    app.db.delete(pagePermissions).where(eq(pagePermissions.userId, await guest.id())).run();
    expect(await names(guest)).toEqual([]);
  });
});

describe("the open tabs", () => {
  const tab = async (who: Client) => {
    let got = 0;
    app.liveEvents.connect(await who.id(), {
      write: (chunk: string) => void (chunk.includes('"type":"favorite-views"') && got++),
      end() {},
    } as unknown as ServerResponse);
    /** How often it was told since it was last asked. */
    return () => {
      app.liveEvents.flush();
      const told = got;
      got = 0;
      return told;
    };
  };

  it("are told of one's own favorite views, and of nobody else's", async () => {
    await share(tasks, alice);
    const carl = await inviteUser(app, boris, { name: "Carl", email: "carl@example.com", password: "carl-password" });
    await share(tasks, carl);
    const [mine, second, hers, his] = [await tab(boris), await tab(boris), await tab(alice), await tab(carl)];
    for (const read of [mine, second, hers, his]) read();
    const told = () => [mine(), second(), hers(), his()];

    ok(await mark(boris, web));
    expect(told()).toEqual([1, 1, 0, 0]);
    ok(await mark(boris, sprint));
    told();
    ok(await boris.post("/api/favorite-views/order", { viewIds: [sprint, web] }));
    expect(told()).toEqual([1, 1, 0, 0]);
    ok(await boris.delete(`/api/favorite-views/${sprint}`));
    expect(told()).toEqual([1, 1, 0, 0]);

    // A change of a view: to those who starred it.
    ok(await mark(alice, web));
    told();
    ok(await boris.patch(`/api/databases/${tasks}/views/${web}`, { name: "Renamed" }));
    expect(told()).toEqual([1, 1, 1, 0]);
    ok(await boris.patch(`/api/databases/${tasks}/views/${web}`, { type: "board" }));
    expect(told()).toEqual([1, 1, 1, 0]);
    // Nothing of it is in what the sidebar shows.
    ok(await boris.patch(`/api/databases/${tasks}/views/${web}`, { config: { sorts: [] } }));
    expect(told()).toEqual([0, 0, 0, 0]);

    // Whoever lost access learns nothing of what becomes of the view.
    await unshare(tasks, alice);
    told();
    ok(await boris.patch(`/api/databases/${tasks}/views/${web}`, { name: "Secret name" }));
    expect(told()).toEqual([1, 1, 0, 0]);
    ok(await boris.delete(`/api/databases/${tasks}/views/${web}`));
    expect(told()).toEqual([1, 1, 0, 0]);
    expect(stored()).toBe(0);
  });

  it("of a linked view: only while they can read its page", async () => {
    const host = await page("Mine");
    const inPage = await linked("On a page", host);
    await share(tasks, alice);
    await share(host, alice);
    ok(await mark(alice, inPage));
    const hers = await tab(alice);
    hers();
    ok(await boris.patch(`/api/databases/${tasks}/views/${inPage}`, { name: "Renamed" }));
    expect(hers()).toBe(1);
    await unshare(host, alice);
    hers();
    ok(await boris.patch(`/api/databases/${tasks}/views/${inPage}`, { name: "Secret name" }));
    expect(hers()).toBe(0);
  });
});
