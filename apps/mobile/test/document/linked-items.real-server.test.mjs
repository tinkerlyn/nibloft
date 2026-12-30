// Links to items on the iPad against the real server: a key written offline becomes the link the web stores, the item lists
// the page, and what a link shows and opens is what the server lets this reader see.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { pagePermissions } from "../../../server/src/db/schema.ts";
import { inviteUser } from "../../../server/test/helpers.ts";
import { DocumentDrafts } from "../../src/document/drafts";
import { itemSearch } from "../../src/document/edit/items";
import { pageLink } from "../../src/document/edit/mentions";
import { documentRemoteWire } from "../../src/document/edit/remote";
import { documentUpdateWire } from "../../src/document/edit/send";
import { DocumentSessions } from "../../src/document/edit/session";
import { atom, blockText } from "../../src/document/input/protocol";
import { linkedPagesOnServer } from "../../src/document/servedLinks";
import { DownloadQueue } from "../../src/downloads/queue";
import { downloadWire } from "../../src/downloads/wire";
import { uuid7 } from "../../src/sync/outbox";
import { nodeFiles } from "../storage/node-driver";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";
import { ViewModel } from "./edit/view";

vi.setConfig({ testTimeout: 60_000 });

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function world() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const space = ok(await browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const tasks = ok(await browser.post("/api/databases", { workspaceId: space, parentId: null, title: "Work" })).database.id;
  ok(await browser.post(`/api/databases/${tasks}/properties`, { name: "ID", type: "unique_id", config: { prefix: "WEB" } }));
  const item = ok(await browser.post(`/api/databases/${tasks}/rows`, { title: "Fix login" })).row.id;
  const page = await browser.createPage(space, "Notes");
  ok(await browser.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Today" }] }] } }));
  const root = makeTestTempDir("nibloft-linked-items-");
  cleanup.push(() => removeTestTempDir(root));

  /** An iPad with the editor of one page open. */
  async function ipad(client, name) {
    const connection = await f.connect(client.cookie);
    const account = await f.open(connection, join(root, name));
    const { engine, replica } = account;
    const { identity } = connection;
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const files = nodeFiles(join(root, name + "-bodies"));
    const newId = () => uuid7(createHash("sha256").update(randomUUID()).digest().subarray(0, 16), Date.now());
    let online = true;
    const drafts = new DocumentDrafts(replica, () => true, newId, () => true, () => Date.now(), () => performance.now());
    const queue = new DownloadQueue(replica, {
      wire: downloadWire(connection.client, identity),
      now: () => Date.now(),
      freeBytes: async () => 8 * 1024 ** 3,
      network: () => (online ? "online" : "offline"),
      account: () => true,
      randomId: files.randomId,
      digest: files.digest,
    });
    cleanup.push(async () => {
      queue.stop();
      await queue.settled().catch(() => undefined);
    });
    const refresh = async () => void (await engine.sync());
    const sessions = new DocumentSessions({
      replica,
      drafts,
      downloads: queue,
      wire: documentRemoteWire(connection.client, identity),
      available: () => true,
      active: () => online,
      newId,
      tracking: { user: { id: identity.userId, name: "Writer" }, now: () => Date.now() },
      refresh,
    });
    cleanup.push(async () => sessions.destroy());
    let view;
    const acks = [];
    const pane = sessions.open(page, (delivery) => {
      if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
      else view?.receive(delivery);
      if (delivery.type === "acks") acks.push(...delivery.acks);
    });
    await vi.waitFor(() => expect(sessions.session(page)?.state).toEqual({ status: "open", readOnly: null }), 10_000);
    let sequence = 0;
    return {
      ...account,
      text: () => view.blocks.map(blockText),
      edit(make) {
        pane.receive({ type: "edits", revision: view.revision, edits: [{ sequence: ++sequence, edit: make(view.blocks[0].ref) }] });
        return acks.at(-1);
      },
      offline(value) {
        online = !value;
        f.instance.setOffline(value);
      },
      send: async () => {
        await drafts.journal.settled();
        await drafts.sender.flush({ wire: documentUpdateWire(connection.client, identity), online: () => online, refresh });
      },
      links: (ids) => linkedPagesOnServer(connection.client, identity, page, ids),
    };
  }
  const stored = () => {
    const doc = new Doc();
    applyUpdate(doc, f.instance.app.db.$client.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(page).state);
    const xml = doc.getXmlFragment("default").toString();
    doc.destroy();
    return xml;
  };
  return { f, browser, space, tasks, item, page, ipad, stored };
}

it("makes a key written without a connection the link the web stores, and the item lists the page once it is sent", async () => {
  const w = await world();
  const me = await w.ipad(w.browser, "me");
  await follow(me.model, { databaseId: w.tasks });
  me.offline(true);
  expect(me.edit((block) => ({ type: "insert", at: { block, offset: 5 }, text: " WEB-1" }))).toMatchObject({ status: "applied" });
  const search = itemSearch(async () => me.model);
  const [found] = await search.keyed("WEB-1");
  expect(found).toMatchObject({ id: w.item, title: "Fix login", database: "Work", item: { key: "WEB-1" } });
  expect((await search.named("login")).map(({ id }) => id)).toEqual([w.item]);
  const range = (block) => ({ from: { block, offset: 6 }, to: { block, offset: 11 } });
  expect(me.edit((block) => ({ type: "insertInline", range: range(block), expected: "WEB-1", inline: JSON.stringify(pageLink(found.id)) }))).toMatchObject({ status: "applied" });
  expect(me.text()).toEqual([`Today ${atom}`]);
  expect(w.stored()).not.toContain(w.item);

  me.offline(false);
  await me.send();
  await me.send();
  expect(w.stored().split(`<pagelink pageId="${w.item}"></pagelink>`)).toHaveLength(2);
  expect(w.stored()).not.toMatch(/WEB-1|Fix login/);
  await vi.waitFor(async () => {
    const { pages } = ok(await w.browser.get(`/api/pages/${w.item}/backlinks`));
    expect(pages.map(({ id }) => id)).toEqual([w.page]);
  }, 10_000);
  // The browser shows it as any other link to the item.
  expect(ok(await w.browser.get(`/api/pages/${w.page}/links`)).items).toMatchObject({ [w.item]: { key: "WEB-1" } });
});

it("tells of an item what the browser tells the same person: one that is hidden looks like one that never was", async () => {
  const w = await world();
  const ada = await inviteUser(w.f.instance.app, w.browser, { name: "Ada", email: "ada@example.test", password: "keys-passphrase" });
  const share = async (pageId, role) => w.f.instance.app.db.insert(pagePermissions).values({ pageId, userId: await ada.id(), role }).run();
  await share(w.page, "editor");
  const [me, reader] = [await w.ipad(w.browser, "me"), await w.ipad(ada, "ada")];
  const nobody = randomUUID();
  const ids = [w.item, nobody];
  expect([...(await me.links(ids))]).toEqual([
    [w.item, { title: "Fix login", databaseId: w.tasks, item: expect.objectContaining({ key: "WEB-1" }) }],
    [nobody, null],
  ]);
  expect([...(await reader.links(ids))]).toEqual([
    [w.item, null],
    [nobody, null],
  ]);
  // Nor does their copy know it by its key or its title.
  const search = itemSearch(async () => reader.model);
  expect([await search.keyed("WEB-1"), await search.named("login"), await reader.model.readLinkedItems([w.item])]).toEqual([[], [], new Map()]);
});
