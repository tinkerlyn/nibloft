// The tracker of the server's tests of access by project, with iPads of the people in it: E edits project A, G comments there, V
// reads it, S has one item of it, T reads all items and edits project A, O has everything.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { writeContent } from "../../../server/src/collab.ts";
import { makeLeakTracker } from "../../../server/test/project-leaks-data.ts";
import { usePartialDatabases } from "../../../server/test/helpers.ts";
import { DocumentDrafts } from "../../src/document/drafts";
import { documentUpdateWire } from "../../src/document/edit/send";
import { queueDiscussion } from "../../src/discussion/model";
import { linksOnServer } from "../../src/pageLinks/wire";
import { DownloadQueue } from "../../src/downloads/queue";
import { surfaceDownloaders } from "../../src/downloads/surfaces";
import { downloadWire } from "../../src/downloads/wire";
import { readCatalogState } from "../../src/sync/catalog";
import { uuid7 } from "../../src/sync/outbox";
import { readSidebarSnapshot } from "../../src/sync/view";
import { indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { tIn } from "../../src/reuse/i18n";
import { startConnectionServers } from "../connection/real-server.mjs";
import { typedIn } from "../document/edit/record-fixture";
import { nodeFiles } from "../storage/node-driver";
import { cleanup, idle, ipad, ok } from "./presentation-server.mjs";

afterEach(() => {
  usePartialDatabases(false);
  vi.useRealTimers();
});

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const paragraph = (text) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

/** The iPad with what the app has beside the copies of databases: the download queue and the sender of typed text. */
function whole(device) {
  const { replica, connection, identity, model, engine } = device;
  const files = nodeFiles(replica.accountDirectory);
  const newId = () => uuid7(randomBytes(16), Date.now());
  let online = true;
  const drafts = new DocumentDrafts(replica, () => true, newId, () => true, device.now, device.now);
  const queue = new DownloadQueue(replica, {
    wire: downloadWire(connection, identity, [model.downloadAdapter(), ...surfaceDownloaders(replica, connection, identity)], undefined, async (bytes) => sha(bytes), drafts.requests),
    now: device.now,
    freeBytes: async () => 8 * 1024 ** 3,
    network: () => (online ? "online" : "offline"),
    account: () => true,
    randomId: files.randomId,
    digest: (path) => files.digest(path),
    fingerprint: files.fingerprint,
    newId,
  });
  cleanup.push(async () => {
    queue.stop();
    await queue.settled();
  });
  const sender = { wire: documentUpdateWire(connection, identity), online: () => online, refresh: () => engine.sync() };
  return {
    ...device,
    queue,
    drafts,
    /** What the app shows of changes that aren't sent: each with its words, and whether some are locked, which one sentence says. */
    async unsent() {
      const { tree } = await readSidebarSnapshot(replica);
      const catalog = indexCatalog(tree);
      const shown = (await engine.readNotSent()).map((record) => describeNotSent(record, catalog, (key, values) => tIn("en", key, values)));
      return { shown, recovery: tree.documentRecovery ?? [], files: tree.fileCreates ?? [], locked: await engine.readChangesLocked() };
    },
    setOffline(value) {
      online = !value;
      device.setOffline(value);
      queue.environmentChanged();
    },
    /** The text and the drawings of a page, kept offline. */
    async keep(id) {
      await queue.pin({ kind: "page", id }, true);
      await queue.settled();
      expect(queue.getSnapshot().pages.get(id)?.readiness, id).toEqual({ status: "ready" });
    },
    async type(pageId, text) {
      const doc = new Doc();
      const block = new XmlElement("paragraph");
      block.insert(0, [new XmlText(text)]);
      doc.getXmlFragment("default").insert(0, [block]);
      const update = encodeStateAsUpdate(doc);
      doc.destroy();
      const { session, watermark } = await replica.readSnapshot(readCatalogState);
      await drafts.journal.queue({ pageId, session, generation: watermark.incarnation, update, typed: text, record: typedIn(update, text) });
    },
    /** The section "Links" of a page, read as when the page is opened. */
    askLinks: (pageId) => engine.askPageLinks(pageId, (id) => linksOnServer(connection, identity, id)),
    linkPage: (id, targetId, title, kind = "row") =>
      engine.queuePageLink({ type: "pageLink.add", payload: { id, targetId }, target: { id: targetId, title, icon: null, kind, pageType: "document" } }),
    /** What the app does by itself after a while with a connection. */
    async connected(selections = []) {
      let state;
      // Some answers say to come again a little later.
      for (let round = 0; round < 3 || (state.phase === "retry" && round < 6); round++) {
        // For the server too, which takes so many requests a minute and no more.
        device.later(10_000);
        vi.setSystemTime(Date.now() + 10_000);
        state = await engine.sync();
        if (state.phase === "idle") await model.refreshFollowed();
        for (const selection of selections) await model.refresh(selection).catch(() => undefined);
        queue.wake();
        await queue.settled();
        await drafts.sender.flush(sender).catch(() => undefined);
      }
      expect(state).toEqual(idle);
    },
    async window(selection, options = {}) {
      const view = model.openView(selection, options);
      try {
        return await view.read(0, 200);
      } finally {
        view.close();
      }
    },
  };
}

export async function sharedProject() {
  const local = await startConnectionServers({ fresh: true });
  cleanup.push(local.close);
  const [instance] = local.instances;
  const tracker = await makeLeakTracker(instance.app);
  await tracker.followProjects();
  const { client, page, app } = tracker;
  const views = ok(await client.O.get(`/api/databases/${page.items}`)).database.views;
  return {
    ...tracker,
    local,
    instance,
    views,
    ipad: async (account) => whole(await ipad(local, instance, client[account])),
    /** The page of a project shows its items, as the templates for trackers arrange it. */
    async arrange() {
      const fields = ok(await client.O.get(`/api/databases/${page.projects}/properties`)).properties.filter(({ type }) => type !== "title").map(({ id }) => ({ propertyId: id, show: "always" }));
      const { version } = ok(await client.O.get(`/api/databases/${page.projects}/presentation`));
      const main = [
        { id: "fields", kind: "properties", title: "", folded: false, items: fields },
        { id: "items", kind: "view", title: "Items", folded: false, databaseId: page.items, viewId: views[0].id, within: tracker.column.project },
        { id: "text", kind: "text", title: "", folded: false },
      ];
      const document = { format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main, side: [] }] }], properties: {} };
      ok(await client.O.put(`/api/databases/${page.projects}/presentation`, { baseVersion: version, document }));
      return { host: page.projects, section: "items", viewId: views[0].id, within: tracker.column.project };
    },
    write: (id, text) => writeContent(app.collab, app.db, id, paragraph(text)),
    move: async (id, project) => ok(await client.O.request("PATCH", `/api/databases/${page.items}/rows/${id}`, { values: { [tracker.column.project]: project ? [project] : [] } })),
    /** A notebook of project A with a stroke in it. */
    async notebook(title, stroke) {
      ok(await client.O.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
      const { row } = ok(await client.O.post(`/api/databases/${page.items}/rows`, { title, pageType: "notebook", values: { [tracker.column.project]: [page.a] } }));
      const path = `/api/pages/${row.id}/surface`;
      const { epoch, seq, scopes } = ok(await client.O.get(path));
      const item = { id: randomUUID(), scopeId: scopes[0].id, type: "stroke", order: "a1", payload: { data: stroke } };
      const { results } = ok(await client.O.post(path + "/ops", { operations: [{ opId: randomUUID(), ...epoch, baseSeq: seq, mutations: [{ op: "create", item }] }] }));
      expect(results[0]).toMatchObject({ outcome: "applied" });
      return { id: row.id, stroke: item.id };
    },
  };
}

/** Everything that stands on the iPad, in each table and file, by its place. */
export async function everything({ replica }) {
  const found = new Map();
  const say = (value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") + Buffer.from(value).toString("utf8") : String(value));
  for (const { name } of await replica.read("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite%'")) {
    const rows = await replica.read(`SELECT * FROM "${name}"`);
    if (rows.length) found.set(name, rows.map((row) => Object.values(row).map(say).join("\u0000")));
  }
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      // The database itself was read above, and holds freed pages.
      else if (!/\.(db|sqlite)(-\w+)?$/.test(name)) found.set("file " + path.slice(replica.accountDirectory.length), [path + "\u0000" + say(readFileSync(path))]);
    }
  };
  walk(replica.accountDirectory);
  return found;
}

/** The places that hold one of these texts, with the texts. */
export async function places(device, texts) {
  const held = [];
  for (const [place, rows] of await everything(device)) {
    const names = texts.filter((text) => rows.some((row) => row.includes(text)));
    if (names.length) held.push([place, names]);
  }
  return Object.fromEntries(held);
}

/** One of each kind of change, made without a connection in project A. */
export async function offlineChanges(f) {
  const { page, column, e, items, ids, as = "E" } = f;
  e.setOffline(true);
  const made = randomUUID();
  await e.model.setCells(items, page.plain, { [column.estimate]: 42 });
  await e.model.createRow(items, { id: made, values: { [column.project]: [page.a], [column.estimate]: 11 }, title: "Made offline" });
  await e.type(page.inA, "Typed offline");
  await queueDiscussion(e.engine, page.plain, "", `Account ${as}`, { type: "comment.create", body: "Commented offline" }, ids[as]);
  await e.engine.queuePageLink({ type: "webLink.add", payload: { id: page.plain, linkId: randomUUID(), url: "https://offline.invalid/" } });
  await e.linkPage(page.plain, page.inA, "Item of A");
  return { made };
}
export const onServer = async (f, made) => {
  const { page, column, client, app } = f;
  const stored = (id) => app.db.$client.prepare("SELECT props, content_text AS text FROM pages WHERE id = ?").get(id);
  const cells = (id) => JSON.parse(stored(id).props);
  return {
    estimate: cells(page.plain)[column.estimate],
    made: stored(made) ? [[cells(made)[column.project], cells(made)[column.estimate]]] : [],
    typed: !!stored(page.inA).text?.includes("Typed offline"),
    comments: ok(await client.O.get(`/api/pages/${page.plain}/comments`)).threads.flatMap(({ comments }) => comments.map(({ body }) => body)),
    links: [
      ...ok(await client.O.get(`/api/pages/${page.plain}/web-links`)).links.map(({ url }) => url),
      ...ok(await client.O.get(`/api/pages/${page.plain}/page-links`)).links.map(({ title }) => title),
    ],
  };
};
export const unchanged = { estimate: 3, made: [], typed: false, comments: [], links: [] };
/** What `offlineChanges` comes to on the server. */
export const changed = (page) => ({ estimate: 42, made: [[[page.a], 11]], typed: true, comments: ["Commented offline"], links: ["https://offline.invalid/", "Item of A"] });
/** What the app says of changes that are locked. */
export const locked = { shown: [], recovery: [], files: [], locked: true };
