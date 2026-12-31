import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import * as Y from "yjs";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";

let app: FastifyInstance;
let base = "";
const open: (() => void)[] = [];
const soon = { timeout: 5_000, interval: 10 };
const listen = async () => {
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `127.0.0.1:${(app.server.address() as { port: number }).port}`;
};
const close = async () => {
  for (const leave of open.splice(0)) leave();
  await expect.poll(() => app.collab.documents.size, soon).toBe(0);
};
const write = (doc: Y.Doc, text: string) => {
  const line = new Y.XmlElement("paragraph");
  line.insert(0, [new Y.XmlText(text)]);
  const body = doc.getXmlFragment("default");
  body.insert(body.length, [line]);
};
const textOf = (doc: Y.Doc) => doc.getXmlFragment("default").toString();
const stored = (id: string) => (app.db.$client.prepare("SELECT content_text FROM pages WHERE id = ?").pluck().get(id) as string | null) ?? "";

async function session(client: Client, name: string) {
  const state = { closed: false };
  class Socket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie: client.cookie } });
      this.on("error", () => {});
      this.on("close", () => (state.closed = true));
    }
  }
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: `ws://${base}/collab`,
    WebSocketPolyfill: Socket,
    delay: 1000,
    minDelay: 1000,
    jitter: false,
  });
  const provider = new HocuspocusProvider({ websocketProvider, name, document: new Y.Doc(), token: "session" });
  provider.attach();
  const leave = () => (provider.destroy(), websocketProvider.destroy());
  open.push(leave);
  await expect.poll(() => provider.isSynced, soon).toBe(true);
  return { doc: provider.document, state, leave };
}

describe("as released, without access to a part of a database", () => {
  beforeAll(async () => {
    app = await makeApp(undefined, { RATE_LIMIT: "false" });
    await listen();
  }, 60_000);
  afterAll(() => app.close());

  it("keeps the last words of somebody whose right stays, and who closes the page while everybody has to connect again", async () => {
    const owner = await setupAdmin(app);
    const writer = await inviteUser(app, owner, { name: "Writer", email: "w@example.com", password: "motdepasse-w" });
    const space = (await owner.post("/api/workspaces", { name: "Team" })).json().workspace.id as string;
    const page = await owner.createPage(space, "Page");
    const share = async (role: string) => expect((await owner.put(`/api/pages/${page}/shares`, { userId: await writer.id(), role })).statusCode).toBe(200);
    await share("editor");
    const keeps = await session(writer, page);
    app.collab.revalidateAll();
    write(keeps.doc, "Last words");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await close();
    expect(stored(page)).toContain("Last words");
    // And nothing of somebody whose right ended.
    const loses = await session(writer, page);
    app.db.$client.prepare("UPDATE page_permissions SET role = 'commenter' WHERE page_id = ?").run(page);
    app.collab.revalidateAll();
    write(loses.doc, "Too late");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await close();
    expect(stored(page)).not.toContain("Too late");
    // Nor of an account that is closed, though its share is still there.
    await share("editor");
    const gone = await session(writer, page);
    app.db.$client.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(await writer.id());
    app.collab.revalidateAll();
    write(gone.doc, "Too late too");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await close();
    expect(stored(page)).not.toContain("Too late");
    // Nor of a guest, once no guests are allowed any more.
    app.db.$client.prepare("UPDATE users SET disabled = 0, role = 'guest' WHERE email = 'w@example.com'").run();
    const guest = await session(writer, page);
    write(guest.doc, "While allowed");
    await expect.poll(() => stored(page), soon).toContain("While allowed");
    expect((await owner.put("/api/admin/settings", { allowGuests: false })).statusCode).toBe(200);
    write(guest.doc, "Too late as a guest");
    await new Promise((resolve) => setTimeout(resolve, 100));
    await close();
    expect(stored(page)).not.toContain("Too late");
  });
});

describe("with access to a part of a database", () => {
  let tracker: LeakTracker;
  beforeEach(() => usePartialDatabases());
  afterAll(async () => {
    for (const leave of open.splice(0)) leave();
    usePartialDatabases(false);
    await app.close();
  });

  it("ends the session of an item that is deleted at once, without the trash", async () => {
    app = await makeApp(undefined, { RATE_LIMIT: "false" });
    tracker = await makeLeakTracker(app);
    await tracker.followProjects();
    await listen();
    const { page, client } = tracker;
    const [writer, keeper] = await Promise.all([session(client.E, page.plain), session(client.O, page.plain)]);
    app.db.$client.prepare("DELETE FROM pages WHERE id = ?").run(page.plain);
    write(writer.doc, "After");
    await expect.poll(() => writer.state.closed, { timeout: 1_000, interval: 10 }).toBe(true);
    expect(textOf(keeper.doc)).not.toContain("After");
  }, 60_000);

  it("doesn't tell of a column that is worked out from one they aren't sent", async () => {
    const { page, column, client } = tracker;
    const at = `/api/databases/${page.items}`;
    const make = async (body: object) => (await client.O.post(`${at}/properties`, body)).json().property.id as string;
    const titleOf = (await client.O.get(`/api/databases/${page.sprints}/properties`)).json().properties[0].id as string;
    // Only for B by the layout. The rollup over it has no such condition of its own.
    const relation = await make({ name: "HIDDEN relation", type: "relation", config: { databaseId: page.sprints } });
    const { version, document } = (await client.O.get(`${at}/presentation`)).json();
    document.properties[relation] = document.properties[column.ofB];
    expect((await client.O.put(`${at}/presentation`, { baseVersion: version, document })).statusCode).toBe(200);
    const windows = (["G", "E", "V", "H"] as const).map((account) => tracker.stream(account));
    const all = tracker.stream("O");
    const rollup = await make({
      name: "HIDDEN rollup",
      type: "rollup",
      config: { relationPropertyId: relation, targetPropertyId: titleOf, rollupFunction: "count_all" },
    });
    expect(all.heard()).toHaveLength(1);
    expect((await client.O.patch(`${at}/properties/${rollup}`, { name: "HIDDEN rollup, renamed" })).statusCode).toBe(200);
    expect(all.heard()).toHaveLength(1);
    expect((await client.O.delete(`${at}/properties/${rollup}`)).statusCode).toBe(200);
    expect(all.heard()).toHaveLength(1);
    expect(windows.map((window) => window.heard())).toEqual([[], [], [], []]);
    for (const window of [...windows, all]) window.connection.disconnect();
  });
});
