// A link to a page is stored as the page's id. Its title is looked up for each reader, with the rights of that reader.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ProseMirrorNode } from "@nibloft/shared";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { eq } from "drizzle-orm";
import WebSocket from "ws";
import * as Y from "yjs";
import { writeContent, contentSearchText } from "../src/collab.js";
import { pageLinkWork, pages } from "../src/db/schema.js";
import { recordSnapshot } from "../src/history.js";
import { cleanPageLinks, createLinkCleaner } from "../src/page-links.js";
import { refreshPageTasks } from "../src/tasks.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { body, editingState, line, placesOf, storeText, text, titled } from "./stored-links.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let team: string;
/** A page Alice reads, one she doesn't, and the text that links to both. */
let open: string;
let hidden: string;
let page: string;
const connections: { destroy(): void }[] = [];

const HIDDEN = "Takeover of Acme";
const OPEN = "Opening hours";
/** What an older version kept as the title of a link: no page is called so any more. */
const STALE = "Title from before";

const links = (extra: ProseMirrorNode[] = []) =>
  body(line(text("See "), titled(open, STALE), text(" and "), titled(hidden, HIDDEN), text(" today")), line(titled(hidden, HIDDEN, "pageMention")), ...extra);

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  team = (await boris.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  await boris.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role: "editor" });
  open = await boris.createPage(team, OPEN);
  hidden = await boris.createPage(await boris.personalWorkspace(), HIDDEN);
  page = await boris.createPage(team, "Agenda");
});

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.destroy();
  await app.close();
});

function ok(response: Awaited<ReturnType<Client["get"]>>) {
  expect(response.statusCode, response.body).toBe(200);
  return response.body;
}

/** The page as somebody's browser holds it while they edit. */
async function join(client: Client) {
  if (!app.server.listening) await app.listen({ port: 0, host: "127.0.0.1" });
  const { cookie } = client;
  class CookieWebSocket extends WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
  const { port } = app.server.address() as { port: number };
  const websocketProvider = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${port}/collab`, WebSocketPolyfill: CookieWebSocket });
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({ websocketProvider, name: page, document, token: "session" });
  provider.attach();
  connections.push(provider, websocketProvider);
  await expect.poll(() => provider.isSynced, { timeout: 5000 }).toBe(true);
  return document;
}
const bytes = (doc: Y.Doc) => Buffer.from(Y.encodeStateAsUpdate(doc)).toString("latin1");

describe("the title of a page somebody may not see", () => {
  it("is in no text that reaches them, however it was written", async () => {
    const reminder = {
      type: "dateMention",
      attrs: { id: "due", date: "2030-01-10", remindAt: "2030-01-10T12:00:00.000Z", remindUser: await alice.id(), reminder: 0 },
    };
    const person = { type: "userMention", attrs: { id: "mention-1", userId: await alice.id(), name: "Alice" } };
    const task = {
      type: "taskItem",
      attrs: { blockId: "task-1", checked: false },
      content: [line(text("Prepare "), titled(hidden, HIDDEN), person, reminder)],
    };
    await writeContent(app.collab, app.db, page, links([{ type: "taskList", content: [task] }]));
    recordSnapshot(app.db, page, { content: links(), authors: [await boris.id()], force: true });
    const { link } = JSON.parse(ok(await boris.put(`/api/pages/${page}/public-link`, {}))) as { link: { url?: string; token?: string } };
    const token = link.token ?? link.url!.split("/p/")[1]!.split("/")[0]!;
    const { versions } = JSON.parse(ok(await alice.get(`/api/pages/${page}/history`))) as { versions: { id: string }[] };
    expect(versions.length).toBeGreaterThan(0);
    const synced = JSON.parse(ok(await boris.post(`/api/pages/${page}/synced-blocks`, { content: [line(text("Shared "), titled(hidden, HIDDEN))] })))
      .id as string;
    const device = bearer((await signInDevice(new Client(app), alice)).access_token);

    /** Every read of the text there is, and whether it shows titles. */
    const reads: [string, () => Promise<string>, boolean][] = [
      ["JSON", async () => ok(await alice.get(`/api/pages/${page}/content`)), true],
      ["Markdown", async () => ok(await alice.get(`/api/pages/${page}/content?format=markdown`)), true],
      ["links", async () => ok(await alice.get(`/api/pages/${page}/links`)), true],
      [
        "an older version",
        async () => (await Promise.all(versions.map(async ({ id }) => ok(await alice.get(`/api/pages/${page}/history/${id}`))))).join(),
        true,
      ],
      ["backlinks", async () => ok(await alice.get(`/api/pages/${open}/backlinks`)), true],
      ["search", async () => ok(await alice.get("/api/search?q=today")), true],
      ["to-dos", async () => ok(await alice.get("/api/tasks")), false],
      ["a synced block", async () => ok(await alice.get(`/api/synced-blocks/${synced}`)), false],
      ["export", async () => (await alice.get(`/api/pages/${page}/export`)).rawPayload.toString("latin1"), false],
      ["the public page", async () => ok(await new Client(app).get(`/api/public/${token}`)), false],
      [
        "the iPad's copy",
        async () =>
          Buffer.from(
            JSON.parse(ok(await new Client(app).request("GET", `/api/mobile/v1/documents/snapshot?id=${page}`, undefined, device))).update,
            "base64url",
          ).toString("latin1"),
        false,
      ],
      ["the editing session", async () => bytes(await join(alice)), false],
    ];
    for (const [name, read, titles] of reads) {
      const answer = await read();
      expect(answer.length, name).toBeGreaterThan(0);
      expect(answer.includes("Acme"), name).toBe(false);
      expect(answer.includes(STALE), name).toBe(false);
      if (titles) expect(answer.includes(OPEN), name).toBe(true);
    }
    // Looking for the title finds nothing either, and whoever may see the page reads it.
    expect(JSON.parse(ok(await alice.get("/api/search?q=Acme"))).results).toEqual([]);
    expect(ok(await boris.get(`/api/pages/${page}/content?format=markdown`))).toContain(HIDDEN);
    expect(ok(await boris.get("/api/search?q=Acme"))).toContain(page);
    // Only the page itself holds it: its own title, and that in the search index.
    expect(placesOf(app.db.$client, "Acme").filter((place) => !/^(pages\.title|pages_fts|audit)/.test(place))).toEqual([]);
    expect(app.db.$client.prepare("SELECT page_id FROM pages_fts WHERE pages_fts MATCH 'acme'").pluck().all()).toEqual([hidden]);
  });

  it("is not kept when an editor of an older version writes it into an open page", async () => {
    ok(await boris.put(`/api/pages/${page}/content`, { content: body(line(text("Start"))) }));
    const mine = await join(boris);
    const link = new Y.XmlElement("pageLink");
    link.setAttribute("pageId", hidden);
    link.setAttribute("title", HIDDEN);
    (mine.getXmlFragment("default").get(0) as Y.XmlElement).insert(1, [link]);
    await expect
      .poll(() => app.db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, page)).get()!.json, { timeout: 8000 })
      .toMatchObject({
        content: [{ content: [{ text: "Start" }, { type: "pageLink", attrs: { pageId: hidden } }] }],
      });
    // The open page loses it as well, on every screen.
    await expect.poll(() => bytes(mine).includes("Acme"), { timeout: 5000 }).toBe(false);
    expect(bytes(await join(alice))).not.toContain("Acme");
    expect(placesOf(app.db.$client, "Acme").filter((place) => place.startsWith("pages."))).toEqual(["pages.title"]);
  });
});

describe("the titles of a text's links", () => {
  it("come in one answer, for those the reader may see", async () => {
    const trashed = await boris.createPage(team, "Old plan");
    const gone = "00000000-0000-4000-8000-000000000000";
    await writeContent(app.collab, app.db, page, links([line(titled(trashed, "Old plan"), titled(gone, "Gone"), titled(null, "Broken"), titled(open, OPEN))]));
    ok(await boris.delete(`/api/pages/${trashed}`));
    const read = async (client: Client) => {
      const { pages: known, unavailable } = JSON.parse(ok(await client.get(`/api/pages/${page}/links`))) as {
        pages: { id: string; title: string }[];
        unavailable: string[];
      };
      return { known: Object.fromEntries(known.map(({ id, title }) => [id, title])), unavailable: unavailable.sort() };
    };
    expect(await read(boris)).toEqual({ known: { [open]: OPEN, [hidden]: HIDDEN }, unavailable: [trashed, gone].sort() });
    expect(await read(alice)).toEqual({ known: { [open]: OPEN }, unavailable: [trashed, gone, hidden].sort() });
    // A page they may not read has no links to ask for.
    expect((await alice.get(`/api/pages/${hidden}/links`)).statusCode).toBe(404);
  });
});

describe("links stored with titles by an older version", () => {
  const waiting = () => app.db.$client.prepare("SELECT page_id FROM page_link_work ORDER BY page_id").pluck().all();
  const enqueue = (...ids: string[]) =>
    app.db
      .insert(pageLinkWork)
      .values(ids.map((pageId) => ({ pageId })))
      .run();
  const kept = () => app.db.$client.prepare("SELECT id, title, position, updated_at, updated_by, created_at, content_text FROM pages ORDER BY id").all();

  it("are cleaned once, and nothing else of the page changes", async () => {
    const searched = contentSearchText(links([line(titled(null, "Broken"))]));
    storeText(app.db.$client, page, links([line(titled(null, "Broken"))]), searched);
    app.db.$client
      .prepare("INSERT INTO page_snapshots (id, page_id, title, content, authors, created_at) VALUES ('version', ?, 'Agenda', ?, ?, 5)")
      .run(page, JSON.stringify(links()), JSON.stringify([await alice.id()]));
    enqueue(page);
    const before = kept();
    const versions = () => app.db.$client.prepare("SELECT id, page_id, authors, created_at FROM page_snapshots ORDER BY id").all();
    const authors = versions();
    expect(cleanPageLinks(app.db, page)).toBe(true);
    expect(kept()).toEqual(before);
    expect(versions()).toEqual(authors);
    for (const words of [STALE, "Acme"])
      expect(placesOf(app.db.$client, words).filter((place) => /content_state|content_json|page_snapshots/.test(place))).toEqual([]);
    expect(app.db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, page)).get()!.json).toEqual(
      body(
        line(text("See "), { type: "pageLink", attrs: { pageId: open } }, text(" and "), { type: "pageLink", attrs: { pageId: hidden } }, text(" today")),
        line({ type: "pageMention", attrs: { pageId: hidden } }),
        line(titled(null, "Broken")),
      ),
    );
    const cleaned = () => app.db.$client.prepare("SELECT hex(content_state), content_json FROM pages WHERE id = ?").get(page);
    const once = cleaned();
    // Twice is as good as once.
    expect(cleanPageLinks(app.db, page)).toBe(false);
    enqueue(page);
    expect(cleanPageLinks(app.db, page)).toBe(true);
    expect(cleaned()).toEqual(once);
  });

  it("are cleaned before the page is opened, whatever is still to do", async () => {
    storeText(app.db.$client, page, links());
    enqueue(page);
    expect(bytes(await join(alice))).not.toContain("Acme");
    expect(waiting()).toEqual([]);
  });

  it("are read without titles while they wait", async () => {
    storeText(app.db.$client, page, links());
    enqueue(page);
    const read = async (path: string) => {
      const answer = ok(await alice.get(path));
      expect([path, answer.includes("Acme"), answer.includes(STALE)]).toEqual([path, false, false]);
    };
    for (const path of [`/api/pages/${page}/content`, `/api/pages/${page}/content?format=markdown`]) await read(path);
    expect(waiting()).toEqual([page]);
    // The search makes the texts it needs.
    await read("/api/search?q=today");
    expect(waiting()).toEqual([]);
  });

  it("are cleaned in the background, on from where a stopped server was, and past a page that can't be read", async () => {
    const texts = await Promise.all(Array.from({ length: 12 }, (_, i) => boris.createPage(team, `Text ${i}`)));
    for (const id of texts) storeText(app.db.$client, id, links());
    const [broken] = [...texts].sort();
    app.db.$client.prepare("UPDATE pages SET content_state = CAST('pageLink' AS BLOB) WHERE id = ?").run(broken);
    enqueue(...texts);
    // The server that was stopped had done some of them.
    for (const id of texts.filter((id) => id !== broken).slice(0, 4)) cleanPageLinks(app.db, id);
    expect(waiting()).toHaveLength(8);
    const errors: unknown[] = [];
    const cleaner = createLinkCleaner(app.db, { info: () => undefined, error: (about: unknown) => void errors.push(about) } as never);
    cleaner.start();
    await expect.poll(waiting).toEqual([broken]);
    cleaner.stop();
    expect(errors).toMatchObject([{ pageId: broken }]);
    const left = app.db.$client
      .prepare("SELECT id FROM pages WHERE instr(CAST(content_state AS BLOB), CAST('Acme' AS BLOB)) OR instr(content_json, 'Acme')")
      .pluck()
      .all();
    expect(left).toEqual([broken]);
  });

  it("are cleaned in a page whose JSON holds none of the titles, and that has a button", async () => {
    const button = { type: "buttonBlock", attrs: { id: "button-1", config: { label: "Go", actions: [] } } };
    await writeContent(app.collab, app.db, page, links([button]));
    const db = app.db.$client;
    const json = () => db.prepare("SELECT content_json FROM pages WHERE id = ?").pluck().get(page);
    const versions = () => [db.prepare("SELECT * FROM mobile_action_block_hashes").all(), db.prepare("SELECT * FROM mobile_action_versions").all()];
    const [before, of] = [json(), versions()];
    expect(of[0]).toHaveLength(1);
    db.prepare("UPDATE pages SET content_state = ? WHERE id = ?").run(editingState(links()), page);
    enqueue(page);
    expect(cleanPageLinks(app.db, page)).toBe(true);
    expect(json()).toEqual(before);
    expect(versions()).toEqual(of);
    expect(placesOf(db, STALE)).toEqual([]);
    expect(bytes(await join(alice))).not.toContain("Acme");
  });

  it("don't take the to-dos of all pages away when one page can't be read", async () => {
    const broken = await boris.createPage(team, "Broken");
    const task = body({ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [line(text("Order chairs"))] }] });
    await writeContent(app.collab, app.db, page, task);
    app.db.$client.prepare("UPDATE pages SET content_state = CAST('pageLink' AS BLOB) WHERE id = ?").run(broken);
    enqueue(broken);
    app.db.$client.prepare("INSERT OR IGNORE INTO page_tasks_stale (page_id) VALUES (?), (?)").run(broken, page);
    expect(ok(await alice.get("/api/tasks"))).toContain("Order chairs");
    expect(waiting()).toEqual([broken]);
  });

  it("are no change of a row: the record of changes gets no line", async () => {
    const { database } = JSON.parse(ok(await boris.post("/api/databases", { workspaceId: team, title: "Items" }))) as { database: { id: string } };
    const { row } = JSON.parse(ok(await boris.post(`/api/databases/${database.id}/rows`, { title: "Chairs" }))) as { row: { id: string } };
    const recorded = () => app.db.$client.prepare("SELECT * FROM row_changes ORDER BY id").all();
    const before = recorded();
    expect(before).toHaveLength(1);
    storeText(app.db.$client, row.id, links());
    app.db.$client
      .prepare("INSERT INTO page_snapshots (id, page_id, title, content, created_at) VALUES ('version', ?, 'Chairs', ?, 5)")
      .run(row.id, JSON.stringify(links()));
    enqueue(row.id);
    expect(cleanPageLinks(app.db, row.id)).toBe(true);
    expect(placesOf(app.db.$client, STALE)).toEqual([]);
    expect(recorded()).toEqual(before);
  });

  it("keep a to-do's day, a reminder's line and a mention's excerpt", async () => {
    const id = await alice.id();
    const reminder = { type: "dateMention", attrs: { id: "due", date: "2030-01-10", remindAt: "2030-01-10T12:00:00.000Z", remindUser: id, reminder: 0 } };
    const person = { type: "userMention", attrs: { id: "mention-1", userId: id, name: "Alice" } };
    const task = (checked: boolean) => ({
      type: "taskItem",
      attrs: { checked },
      content: [line(text(`Prepare ${checked} `), titled(open, OPEN), person, reminder)],
    });
    const content = body({ type: "taskList", content: [task(true), task(false)] });
    await writeContent(app.collab, app.db, page, content);
    refreshPageTasks(app.db);
    const db = app.db.$client;
    const state = () => ({
      tasks: db.prepare("SELECT * FROM page_tasks WHERE page_id = ?").all(page),
      reminders: db.prepare("SELECT * FROM reminders WHERE page_id = ?").all(page),
      mentions: db.prepare("SELECT * FROM page_mentions WHERE page_id = ?").all(page),
    });
    const now = state();
    expect([now.tasks.length, now.reminders.length]).toEqual([2, 1]);
    // As 0.4 kept them: with the title in the line.
    storeText(db, page, content);
    db.prepare("UPDATE page_tasks SET text = replace(text, ?, ?) WHERE page_id = ?").run(open, OPEN, page);
    db.prepare("UPDATE reminders SET text = replace(text, ?, ?) WHERE page_id = ?").run(open, OPEN, page);
    enqueue(page);
    cleanPageLinks(app.db, page);
    expect(state()).toEqual(now);
  });
});
