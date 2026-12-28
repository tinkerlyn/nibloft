// A browser loads a page ahead when the pointer rests on its link, and keeps one that was just left for a moment
// (apps/web/src/editor/document-pool.ts). Such a connection says that nobody looks at the page there ("aside").
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ServerResponse } from "node:http";
import WebSocket from "ws";
import * as Y from "yjs";
import { eq } from "drizzle-orm";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { contentSearchText, encodeContent } from "../src/collab.js";
import { pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let base: string;
let boris: Client;
let alice: Client;
let page: string;
const connections: { close(): void }[] = [];

beforeEach(async () => {
  app = await makeApp();
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = `127.0.0.1:${(app.server.address() as { port: number }).port}`;
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  page = await boris.createPage(await boris.personalWorkspace(), "Notes");
  await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "viewer" });
});

afterEach(async () => {
  for (const c of connections.splice(0)) c.close();
  await app.close();
});

async function connect(client: Client, token: "session" | "aside") {
  const { cookie } = client;
  class CookieWebSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
  const websocketProvider = new HocuspocusProviderWebsocket({ url: `ws://${base}/collab`, WebSocketPolyfill: CookieWebSocket });
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({ websocketProvider, name: page, document: doc, token });
  provider.attach();
  const close = () => {
    provider.destroy();
    websocketProvider.destroy();
  };
  connections.push({ close });
  await expect.poll(() => provider.isSynced, { timeout: 5000 }).toBe(true);
  return { doc, provider, close, say: (word: "open" | "aside") => provider.sendStateless(word) };
}

/** Text the server stored without a version of it, as an import or an old server left it. */
function storeWithoutVersion(text: string) {
  const doc = new Y.Doc();
  write(doc, text);
  const { state, json } = encodeContent(doc);
  const contentText = contentSearchText(app.db, json);
  app.db.update(pages).set({ contentState: state, contentJson: json, contentText }).where(eq(pages.id, page)).run();
}

function write(doc: Y.Doc, text: string) {
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.insert(0, [new Y.XmlText(text)]);
  const body = doc.getXmlFragment("default");
  body.insert(body.length, [paragraph]);
}

/** Every row of every table, once the link index has read the pages waiting for it. */
async function everything() {
  const { $client } = app.db;
  const waiting = $client.prepare("SELECT count(*) FROM mobile_library_link_work").pluck();
  await expect.poll(() => waiting.get(), { timeout: 10000 }).toBe(0);
  const tables = $client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[];
  return Object.fromEntries(tables.map(({ name }) => [name, $client.prepare(`SELECT * FROM "${name}"`).all()]));
}

function tab(userId: string) {
  const got: unknown[] = [];
  app.liveEvents.connect(userId, { write: (chunk: string) => void got.push(chunk), end() {} } as unknown as ServerResponse);
  return got;
}

const history = () =>
  (app.db.$client.prepare("SELECT content FROM page_snapshots WHERE page_id = ? ORDER BY created_at, rowid").all(page) as { content: string }[]).map(
    ({ content }) => [...String(content).matchAll(/"text":"([^"]*)"/g)].map(([, text]) => text).join(" "),
  );
const storedText = () => app.db.select({ text: pages.contentText }).from(pages).where(eq(pages.id, page)).get()!.text;
const unloaded = () => expect.poll(() => app.collab.documents.has(page), { timeout: 5000 }).toBe(false);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a page loaded ahead", { timeout: 20000 }, () => {
  it.each([
    ["an editor", () => boris],
    ["a reader", () => alice],
  ])("leaves the page, its history and its events untouched when %s goes on without opening it", async (_who, client) => {
    storeWithoutVersion("Stored");
    app.liveEvents.flush();
    const events = [tab(await boris.id()), tab(await alice.id())];
    const looking = await connect(boris, "session");
    looking.close();
    await unloaded();
    // The visit above made the page's first version: this is what a visit does, and what a warm must not do.
    expect(history()).toEqual(["Stored"]);
    app.db.$client.prepare("DELETE FROM page_snapshots").run();
    const before = await everything();

    const ahead = await connect(client(), "aside");
    expect(ahead.doc.getXmlFragment("default").toString()).toContain("Stored");
    await wait(200);
    ahead.close();
    await unloaded();
    await wait(1700);
    app.liveEvents.flush();
    expect(await everything()).toEqual(before);
    expect(events).toEqual([[], []]);
  });

  it("shows nobody there to those who have the page open", async () => {
    const looking = await connect(alice, "session");
    looking.provider.setAwarenessField("user", { name: "Alice" });
    const ahead = await connect(boris, "aside");
    ahead.provider.awareness!.setLocalState(null);
    await wait(300);
    expect([...looking.provider.awareness!.getStates().keys()]).toEqual([looking.doc.clientID]);
  });

  it("is refused as opening it is", async () => {
    const eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password" });
    await expect(connect(eve, "aside")).rejects.toThrow();
    expect(app.collab.documents.has(page)).toBe(false);
  });

  it("gives a reader no way to write", async () => {
    storeWithoutVersion("Stored");
    const ahead = await connect(alice, "aside");
    expect(ahead.provider.authorizedScope).toBe("readonly");
    ahead.say("open");
    write(ahead.doc, "Mine");
    await wait(300);
    expect(app.collab.documents.get(page)!.getXmlFragment("default").toString()).not.toContain("Mine");
  });

  it("keeps the text as it was before the first edit once the page is opened", async () => {
    storeWithoutVersion("Before");
    const ahead = await connect(boris, "aside");
    expect(history()).toEqual([]);
    ahead.say("open");
    await expect.poll(history).toEqual(["Before"]);
    write(ahead.doc, "After");
    await wait(100);
    ahead.close();
    await unloaded();
    expect(history()).toEqual(["Before", "Before After"]);
  });

  it("does not make a version of what an iPad stored meanwhile", async () => {
    storeWithoutVersion("Before");
    const ahead = await connect(boris, "aside");
    const theirs = new Y.Doc();
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ahead.doc));
    write(theirs, "Theirs");
    app.collab.publishStoredDocument(page, Y.encodeStateAsUpdate(theirs), 100, false, await alice.id());
    await expect.poll(() => ahead.doc.getXmlFragment("default").toString()).toContain("Theirs");
    ahead.close();
    await unloaded();
    expect(history()).toEqual([]);
  });
});

describe("a page that was just left", { timeout: 20000 }, () => {
  it("is stored and versioned at once, and only once", async () => {
    const kept = await connect(boris, "session");
    write(kept.doc, "Typed");
    kept.say("aside");
    // Well before the 1.5 seconds after which typing is stored.
    await expect.poll(history, { timeout: 1000 }).toEqual(["Typed"]);
    expect(storedText()).toBe("Typed");
    expect(app.collab.documents.has(page)).toBe(true);
    const before = await everything();
    kept.say("open");
    kept.say("aside");
    await wait(300);
    kept.close();
    await unloaded();
    expect(await everything()).toEqual(before);
  });

  it("goes on receiving what others type, and leaves their versions to them", async () => {
    await boris.put(`/api/pages/${page}/shares`, { userId: await alice.id(), role: "editor" });
    const kept = await connect(boris, "session");
    const other = await connect(alice, "session");
    kept.say("aside");
    write(other.doc, "Theirs");
    await expect.poll(() => kept.doc.getXmlFragment("default").toString()).toContain("Theirs");
    expect(history()).toEqual([]);
    // The last one who looks at it leaves, by closing the tab: as if nobody were connected any more.
    other.close();
    await expect.poll(history, { timeout: 1000 }).toEqual(["Theirs"]);
    expect(storedText()).toBe("Theirs");
  });

  it("still stores what arrives late", async () => {
    const kept = await connect(boris, "session");
    kept.say("aside");
    await wait(100);
    write(kept.doc, "Late");
    await wait(100);
    kept.close();
    await unloaded();
    expect(storedText()).toBe("Late");
    // The empty page it was when it was left, as on every visit, and what came after.
    expect(history()).toEqual(["", "Late"]);
  });
});
