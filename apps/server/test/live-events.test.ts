import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ServerResponse } from "node:http";
import { accessReads, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let eve: Client;
let space: string;

/** A fake open tab: keeps what it is sent. */
function tab(userId: string) {
  const got: unknown[] = [];
  const res = { write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as unknown as ServerResponse;
  app.liveEvents.connect(userId, res);
  return got;
}

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password" });
  space = (await boris.post("/api/workspaces", { name: "Famille" })).json().workspace.id;
  await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" });
  app.liveEvents.flush();
});
afterEach(() => app.close());

describe("live events", () => {
  it("tells the members of a space when its page tree changes, and no one else", async () => {
    const aliceTab = tab(await alice.id());
    const eveTab = tab(await eve.id());
    const page = await boris.createPage(space, "Vacances");
    app.liveEvents.flush();
    expect(aliceTab).toEqual([{ type: "pages", workspaceId: space }]);
    expect(eveTab).toEqual([]);

    // A rename, a move to the trash.
    await boris.patch(`/api/pages/${page}`, { title: "Vacances 2027" });
    await boris.delete(`/api/pages/${page}`);
    app.liveEvents.flush();
    expect(aliceTab).toHaveLength(2);
  });

  it("tells somebody with one shared page of its part of the space only", async () => {
    const guest = await inviteUser(app, boris, { name: "Gina", email: "gina@example.com", password: "gina-password" });
    app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await guest.id());
    const top = await boris.createPage(space, "Clients");
    const shared = await boris.createPage(space, "Projet", top);
    const inside = await boris.createPage(space, "Notes", shared);
    const secret = await boris.createPage(space, "Interne");
    const database = (await boris.post("/api/databases", { workspaceId: space, title: "Tâches" })).json().database.id;
    const row = async () => (await boris.post(`/api/databases/${database}/rows`, {})).json().row.id as string;
    const [sharedRow, secretRow] = [await row(), await row()];
    const tabs: unknown[][] = [];
    for (const person of [eve, guest]) {
      const userId = await person.id();
      for (const page of [shared, sharedRow]) expect((await boris.put(`/api/pages/${page}/shares`, { userId, role: "viewer" })).statusCode).toBe(200);
      app.liveEvents.flush();
      tabs.push(tab(userId));
    }
    const member = tab(await alice.id());
    const told = async (change: () => Promise<unknown>) => {
      for (const events of [...tabs, member]) events.length = 0;
      await change();
      app.liveEvents.flush();
      expect(member).toEqual([{ type: "pages", workspaceId: space }]);
      expect(tabs[1]).toEqual(tabs[0]);
      return tabs[0]!.length ? [...tabs[0]!] : null;
    };
    const yes = [{ type: "pages", workspaceId: space }];
    const rename = (id: string) => async () => expect((await boris.patch(`/api/pages/${id}`, { title: "Autre nom" })).statusCode).toBe(200);
    const move = (id: string, parentId: string | null) => async () =>
      expect((await boris.post(`/api/pages/${id}/move`, { parentId, workspaceId: space })).statusCode).toBe(200);

    // Elsewhere in the space: a new subpage, a name, a place, the trash.
    let hidden = "";
    expect(await told(async () => (hidden = await boris.createPage(space, "Sous-page", secret)))).toBeNull();
    expect(await told(() => boris.createPage(space, "À la racine"))).toBeNull();
    expect(await told(() => boris.createPage(space, "Dans une ligne", secretRow))).toBeNull();
    expect(await told(rename(hidden))).toBeNull();
    expect(await told(rename(top))).toBeNull();
    expect(await told(move(hidden, null))).toBeNull();
    expect(await told(() => boris.delete(`/api/pages/${secret}`))).toBeNull();
    expect(await told(() => boris.post(`/api/pages/${secret}/restore`))).toBeNull();

    // In what is shared with them.
    expect(await told(() => boris.createPage(space, "Sous-page", inside))).toEqual(yes);
    expect(await told(() => boris.createPage(space, "Dans une ligne", sharedRow))).toEqual(yes);
    expect(await told(rename(shared))).toEqual(yes);
    // Moved in and out again: the old place counts as much as the new one.
    expect(await told(move(hidden, inside))).toEqual(yes);
    expect(await told(rename(hidden))).toEqual(yes);
    expect(await told(move(hidden, secret))).toEqual(yes);
    expect(await told(rename(hidden))).toBeNull();
    // A page they can't open takes the shared one with it to the trash, and back.
    expect(await told(() => boris.delete(`/api/pages/${top}`))).toEqual(yes);
    expect(await told(() => boris.post(`/api/pages/${top}/restore`))).toEqual(yes);
    expect(await told(() => boris.delete(`/api/pages/${inside}`))).toEqual(yes);
    expect(await told(() => boris.delete(`/api/pages/${inside}/permanent`))).toEqual(yes);
  });

  it("tells the reader of a shared page nothing of a new order of the pages beside it", async () => {
    const top = await boris.createPage(space, "Clients");
    const shared = await boris.createPage(space, "Projet", top);
    const others = [await boris.createPage(space, "Autre", top), await boris.createPage(space, "Encore un", top)];
    const inside = [await boris.createPage(space, "Un", shared), await boris.createPage(space, "Deux", shared)];
    const group = (await boris.post("/api/admin/groups", { name: "Équipe" })).json().group.id;
    const outsider = await inviteUser(app, boris, { name: "Otto", email: "otto@example.com", password: "otto-password" });
    await boris.put(`/api/admin/groups/${group}/members`, { userId: await outsider.id() });
    await boris.put(`/api/pages/${shared}/group-shares`, { groupId: group, role: "viewer" });
    await boris.put(`/api/pages/${shared}/shares`, { userId: await eve.id(), role: "viewer" });
    app.liveEvents.flush();
    const member = tab(await alice.id());
    const readers = [tab(await eve.id()), tab(await outsider.id())];
    const first = async (id: string, parentId: string) => {
      for (const events of [member, ...readers]) events.length = 0;
      const position = () => app.db.$client.prepare("SELECT position FROM pages WHERE id = ?").pluck().get(id);
      expect((await boris.post(`/api/pages/${id}/move`, { parentId, workspaceId: space, index: 0 })).statusCode).toBe(200);
      expect(position()).toBe(0);
      app.liveEvents.flush();
      expect(member).toEqual([{ type: "pages", workspaceId: space }]);
    };
    const place = () => app.db.$client.prepare("SELECT position FROM pages WHERE id = ?").pluck().get(shared);
    const before = place();
    await first(others[1]!, top);
    // The shared page has another place now, but nothing of it changed that they were not told of.
    expect(place()).not.toBe(before);
    expect(readers).toEqual([[], []]);
    await first(inside[1]!, shared);
    expect(readers).toEqual([[{ type: "pages", workspaceId: space }], [{ type: "pages", workspaceId: space }]]);
  });

  it("checks a batch of new pages once per place, not once per page", async () => {
    const top = await boris.createPage(space, "Import");
    const shared = await boris.createPage(space, "Projet");
    await boris.put(`/api/pages/${shared}/shares`, { userId: await eve.id(), role: "viewer" });
    app.liveEvents.flush();
    const eveTab = tab(await eve.id());
    const queries = async (count: number) => {
      for (let i = 0; i < count; i++) await boris.createPage(space, `Page ${i}`, top);
      const prepare = vi.spyOn(app.db.$client, "prepare");
      const reads = await accessReads(app.db, () => app.liveEvents.flush());
      const { length } = prepare.mock.calls;
      prepare.mockRestore();
      return { length, reads };
    };
    // Of the statements that are prepared once and kept, only the reads of rights are counted.
    await queries(1);
    const one = await queries(1);
    expect(await queries(25)).toEqual(one);
    expect(eveTab).toEqual([]);
  });

  it("says of a new database row only that its database changed, and tells people of new access", async () => {
    const eveId = await eve.id();
    const eveTab = tab(eveId);
    const db = (await boris.post("/api/databases", { workspaceId: space, parentId: null, title: "Tâches" })).json().database.id;
    await boris.put(`/api/pages/${db}/shares`, { userId: eveId, role: "viewer" });
    app.liveEvents.flush();
    expect(eveTab).toContainEqual({ type: "access" });
    eveTab.length = 0;
    expect((await boris.post(`/api/databases/${db}/rows`, {})).statusCode).toBe(200);
    app.liveEvents.flush();
    expect(eveTab).toEqual([{ type: "database", pageId: db }]);
  });

  it("lets a new tab in when a person already has many streams open, and closes the oldest", async () => {
    const userId = await alice.id();
    const ended: number[] = [];
    const tabs = Array.from({ length: 33 }, (_, i) => {
      const got: unknown[] = [];
      const res = {
        write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))),
        end: () => void ended.push(i),
      } as unknown as ServerResponse;
      app.liveEvents.connect(userId, res);
      return got;
    });
    expect(ended).toEqual([0]);
    await boris.createPage(space, "Courses");
    app.liveEvents.flush();
    expect(tabs[0]).toEqual([]);
    expect(tabs[1]).toEqual([{ type: "pages", workspaceId: space }]);
    expect(tabs[32]).toEqual([{ type: "pages", workspaceId: space }]);
  });

  it("streams the events to the signed-in person", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { cookie: alice.cookie } });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    // Whose stream it is, for a tab that believes someone else is signed in.
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(`"account":"${await alice.id()}"`);
    await boris.createPage(space, "Courses");
    app.liveEvents.flush();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain(`"workspaceId":"${space}"`);
    await reader.cancel();
    expect((await fetch(`http://127.0.0.1:${port}/api/events`)).status).toBe(401);
  });
});
