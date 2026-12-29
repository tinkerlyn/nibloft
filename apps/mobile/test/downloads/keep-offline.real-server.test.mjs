import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { writeContent } from "../../../server/src/collab.ts";
import { Client } from "../../../server/test/helpers.ts";
import { readerEdits } from "../../src/account/preferences/model";
import { SqlitePreferences } from "../../src/account/preferences/queue";
import { preferenceApi, preferenceCommandId, PreferenceSync } from "../../src/account/preferences/sync";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { DocumentDrafts } from "../../src/document/drafts";
import { documentUpdateWire } from "../../src/document/edit/send";
import { loadDocument } from "../../src/document/read/load";
import { downloadWire } from "../../src/downloads/wire";
import { SyncEngine } from "../../src/sync";
import { readCatalogState } from "../../src/sync/catalog";
import { uuid7 } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { typedIn } from "../document/edit/record-fixture";
import { fixture, hash } from "./fixtures";

/**
 * A large database kept offline against the real server with its real limits. Client and server share one clock, which
 * moves by itself only here: a second at a time, or by what a request is told to wait. So a test says how many minutes
 * a person waits, without waiting them.
 */

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }));
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  vi.useRealTimers();
});

const paragraph = (text) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

/**
 * A database of `rows` rows with a text each, and an iPad signed in to it. `link`: the bytes its connection carries in a
 * second. What doesn't fit in the time a request has, times out.
 */
async function setup(rows, { text = (i) => "Text of row " + i, link = Infinity } = {}) {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const root = makeTestTempDir("nibloft-keep-offline-");
  cleanup.push(() => removeTestTempDir(root));
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Items" }));
  const rowIds = [];
  for (let i = 0; i < rows; i++) {
    const { row } = ok(await browser.post(`/api/databases/${database.id}/rows`, { title: "Row " + i }));
    await writeContent(instance.app.collab, instance.app.db, row.id, paragraph(text(i)));
    rowIds.push(row.id);
  }

  let catalog = { profiles: [], accounts: [] };
  const credentials = new Map();
  /** Every request that reached the server, with the pages it asked for. */
  const log = [];
  let connected = true;
  let before;
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(credentials.get(key) ?? null),
      write: async (key, value) => {
        credentials.set(key, structuredClone(value));
      },
      remove: async (key) => {
        credentials.delete(key);
      },
    },
    transport: async (input) => {
      const url = new URL(input.url);
      const path = url.pathname.slice(mobileApiPrefix.length);
      before?.(path);
      if (!connected) throw new ConnectionError("offline");
      const at = Date.now();
      const response = await local.transport(input);
      const asked =
        path === "/documents/snapshots"
          ? JSON.parse(input.body).documents.map(({ id }) => id)
          : path === "/assets/manifest"
            ? input.body
              ? JSON.parse(input.body).pages.map(({ pageId }) => pageId)
              : [url.searchParams.get("pageId")]
            : [];
      const took = (response.body.length / link) * 1000;
      if (took) vi.setSystemTime(Date.now() + Math.min(took, input.timeoutMs));
      if (took > input.timeoutMs) {
        log.push({ at, path, status: "timeout", asked, later: [] });
        throw new ConnectionError("timeout");
      }
      const later = path === "/documents/snapshots" && response.status === 200 ? JSON.parse(response.body).later : [];
      log.push({ at, path, status: response.status, asked, later });
      return response;
    },
    // What a request is told to wait passes at once.
    delay: async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: Date.now(), wallMs: Date.now(), bootId: "keep-offline" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));

  // As the app has it: the sender, the open pages and the downloads know of each other's requests.
  let drafts;
  const requests = { take: () => drafts.requests.take() };
  const start = Date.now();
  let ticked = 0;
  const newId = () => uuid7(randomBytes(16), Date.now());
  const f = await fixture(root, {
    wire: downloadWire(client, identity, [], undefined, async (bytes) => hash(bytes), requests),
    account: { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId },
    at: start,
    newId,
  });
  cleanup.push(f.close);
  drafts = new DocumentDrafts(f.replica, () => true, newId, () => true, () => Date.now(), () => Date.now());
  const engine = SyncEngine.open(f.replica, {
    transport: connectionTransport(client, identity),
    digest: async (text) => createHash("sha256").update(text).digest(),
    randomBytes,
  });
  const model = new DatabaseModel(f.replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(client, identity) });
  f.wire.bodies.set("database", model.downloadAdapter());

  const documents = documentUpdateWire(client, identity);
  const sender = { wire: documents, online: () => connected, refresh: () => engine.sync() };
  const readiness = () => f.queue.getSnapshot().pages.get(database.id)?.readiness;
  const pass = (ms) => {
    vi.setSystemTime(Date.now() + ms);
    f.tick(Date.now() - start - ticked);
    ticked = Date.now() - start;
  };
  return {
    ...f,
    instance,
    browser,
    workspaceId,
    database,
    rowIds,
    log,
    client,
    identity,
    engine,
    drafts,
    readiness,
    pass,
    flush: () => drafts.sender.flush(sender),
    /** A second at a time until `done`; returns the seconds. The download does what it does by itself, nobody taps. */
    async until(done, atMost) {
      const from = Date.now();
      for (;;) {
        await f.queue.settled();
        if (done()) return (Date.now() - from) / 1000;
        if (Date.now() - from >= atMost * 1000) throw new Error(`Not within ${atMost} s: ${JSON.stringify(readiness())}`);
        pass(1000);
      }
    },
    async wait(seconds) {
      for (let i = 0; i < seconds; i++) {
        await f.queue.settled();
        pass(1000);
      }
      await f.queue.settled();
    },
    /** Cuts the connection, or brings it back. The app hears of it from the system, unless it is not `told` yet. */
    connect(value, told = true) {
      connected = value;
      if (told) f.network(value ? "online" : "offline");
    },
    beforeRequest: (value) => {
      before = value;
    },
    stored: async () => (await f.replica.read("SELECT count(*) AS n FROM download_pages WHERE kind = 'document' AND manifest = 1 AND version IS NOT NULL"))[0].n,
  };
}

it("finishes long texts on a slow connection, with fewer in a request", async () => {
  // 40 texts of 60 KB at a quarter of a megabit: a full request would need a minute and a half.
  const f = await setup(40, { text: (i) => ("row " + i + " ").repeat(9_000).slice(0, 60_000), link: 31_000 });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  f.log.length = 0;
  await f.queue.pin({ kind: "page", id: f.database.id }, true);
  const seconds = await f.until(() => f.readiness()?.status === "ready", 600);
  const texts = f.log.filter(({ path }) => path === "/documents/snapshots");
  console.info(`40 long texts, slow connection: ${seconds} s, requests for ${texts.map(({ asked, status }) => `${asked.length} (${status})`).join(", ")}`);
  expect(texts.filter(({ status }) => status === "timeout").length).toBeLessThanOrEqual(2);
  expect(await f.stored()).toBeGreaterThanOrEqual(40);
}, 180_000);

const refusals = (log) => log.filter(({ status }) => status === 429);
/** How often each page was asked for on a route. */
function times(log, path) {
  const asked = new Map();
  for (const entry of log.filter((entry) => entry.path === path)) {
    for (const id of entry.asked) if (!entry.later.includes(id)) asked.set(id, (asked.get(id) ?? 0) + 1);
  }
  return asked;
}
function busiestMinute(log) {
  return Math.max(...log.map(({ at }) => log.filter((other) => other.at >= at && other.at < at + 60_000).length));
}

it("keeps a database of 600 rows with texts offline in a few minutes, asks for nothing twice, and holds up nothing a person does", async () => {
  const f = await setup(600);
  const elsewhere = [];
  for (const title of ["Not on the iPad", "Not on the iPad either"]) {
    const id = await f.browser.createPage(f.workspaceId, title);
    await writeContent(f.instance.app.collab, f.instance.app.db, id, paragraph(title));
    elsewhere.push(id);
  }
  const written = [await f.browser.createPage(f.workspaceId, "Journal"), await f.browser.createPage(f.workspaceId, "Diary")];
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const api = preferenceApi(async (path, options) => (await f.client.pinAccount(f.identity)).request(path, options));
  const preferences = new SqlitePreferences(f.replica, () => preferenceCommandId(Date.now(), randomBytes(16)));
  const preferenceSync = new PreferenceSync(preferences, api);
  await preferenceSync.run();

  /** Text typed on a page while there was no connection. */
  async function typeOffline(pageId, text) {
    const doc = new Doc();
    const block = new XmlElement("paragraph");
    block.insert(0, [new XmlText(text)]);
    doc.getXmlFragment("default").insert(0, [block]);
    const update = encodeStateAsUpdate(doc);
    doc.destroy();
    const { session, watermark } = await f.replica.readSnapshot(readCatalogState);
    await f.drafts.journal.queue({ pageId, session, generation: watermark.incarnation, update, typed: text, record: typedIn(update, text) });
  }
  const sent = (pageId, text) => f.instance.app.db.$client.prepare("SELECT content_text AS text FROM pages WHERE id = ?").get(pageId).text?.includes(text);

  /** Not `vi.waitFor`, which moves a faked clock. */
  async function opened(pageId) {
    const from = performance.now();
    while (!(await f.queue.readDocument(pageId))) {
      if (performance.now() - from > 30_000) throw new Error("The page did not open");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  /** What a person does while the download runs. Each has to be through while the clock stands still. */
  async function meanwhile(round) {
    const at = Date.now();
    const pane = f.queue.openReader(elsewhere[round]);
    pane.load();
    const color = ["blue", "green"][round];
    for (const edit of readerEdits({ defaultColor: color })) await preferences.enqueue(preferenceCommandId(Date.now(), randomBytes(16)), edit);
    await Promise.all([
      f.flush(),
      preferenceSync.run(),
      f.engine.sync().then((state) => expect(state).toEqual({ phase: "idle" })),
      f.client.pinAccount(f.identity).then((account) => account.request(`${mobileApiPrefix}/sessions/current`)),
      opened(elsewhere[round]),
    ]);
    expect(sent(written[round], "Typed offline")).toBe(true);
    expect(ok(await f.browser.get("/api/me/reader-settings")).settings).toMatchObject({ defaultColor: color });
    expect(Date.now()).toBe(at);
    pane.close();
  }

  // The connection comes back, and with it everything starts at once.
  f.connect(false);
  await f.queue.pin({ kind: "page", id: f.database.id }, true);
  for (const id of written) await typeOffline(id, "Typed offline");
  f.log.length = 0;
  const start = Date.now();
  f.connect(true);
  await meanwhile(0);
  expect(f.readiness().status).not.toBe("ready");
  const problems = [];
  const watch = f.queue.subscribe(() => f.readiness()?.status === "incomplete" && problems.push(f.readiness()));
  await f.wait(60);
  const between = await f.stored();
  expect(between).toBeGreaterThan(200);
  expect(between).toBeLessThan(600);
  await typeOffline(written[1], "Typed offline");
  // The next minute's share of the download begins now.
  f.pass(1000);
  await meanwhile(1);
  await f.until(() => f.readiness()?.status === "ready", 300);
  watch();
  const seconds = (Date.now() - start) / 1000;

  expect(await f.stored()).toBeGreaterThanOrEqual(600);
  for (const [i, id] of [0, 299, 599].map((i) => [i, f.rowIds[i]])) {
    expect(f.queue.getStatuses().get(id)).toBe("ready");
    expect((await loadDocument(f.queue, id)).blocks).toMatchObject([{ kind: "paragraph", prose: { spans: [{ text: "Text of row " + i }] } }]);
  }
  const download = f.log.filter(({ path }) => path === "/documents/snapshots" || path === "/assets/manifest");
  console.info(`600 rows offline: ${seconds} s, ${f.log.length} requests (${download.length} of the download), ${refusals(f.log).length} refused, at most ${busiestMinute(f.log)} in a minute`);
  expect(refusals(f.log)).toEqual([]);
  expect(problems).toEqual([]);
  expect(seconds).toBeLessThan(240);
  expect(download.length).toBeLessThan(100);
  for (const path of ["/documents/snapshots", "/assets/manifest"]) {
    const asked = times(f.log, path);
    expect(f.rowIds.filter((id) => asked.get(id) !== 1)).toEqual([]);
  }
  // Complete, it is quiet: a later look at the clock asks for no page again.
  const after = f.log.length;
  await f.wait(60);
  expect(f.log.slice(after).filter(({ asked }) => asked.length)).toEqual([]);
}, 240_000);

it("goes on by itself after the connection was cut in the middle, and waits as long as a server that refuses says", async () => {
  const f = await setup(200);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  f.log.length = 0;
  let bulk = 0;
  f.beforeRequest((path) => {
    // The third request for texts is on its way when the connection goes.
    if (path === "/documents/snapshots" && ++bulk === 3) f.connect(false);
  });
  await f.queue.pin({ kind: "page", id: f.database.id }, true);
  await f.queue.settled();
  const sent = f.log.length;
  expect(f.readiness()).toMatchObject({ paused: "offline" });
  await f.wait(20 * 60);
  // Nothing is tried without a connection.
  expect(f.log).toHaveLength(sent);

  // It comes back to a server that is busy: another client of this sign-in used up the minute of the bulk route.
  const account = await f.client.pinAccount(f.identity);
  f.connect(true, false);
  f.beforeRequest(undefined);
  const { watermark } = await f.replica.readSnapshot(readCatalogState);
  for (let i = 0; i < 20; i++)
    await account
      .request(`${mobileApiPrefix}/documents/snapshots`, { method: "POST", body: { incarnation: watermark.incarnation, documents: [{ id: f.rowIds[0] }] } })
      .catch((error) => expect(error).toBeInstanceOf(ConnectionError));
  const own = f.log.length;
  f.connect(true);
  const seconds = await f.until(() => f.readiness()?.status === "ready", 300);
  const rest = f.log.slice(own);
  console.info(`200 rows after a cut: ${seconds} s more, ${rest.length} requests, ${refusals(rest).length} refused`);
  // One refusal tells it to wait. It doesn't ask again before its time.
  expect(refusals(rest).length).toBeLessThanOrEqual(2);
  expect(seconds).toBeLessThan(200);
  expect(await f.stored()).toBeGreaterThanOrEqual(200);
  for (const id of f.rowIds) expect(f.queue.getStatuses().get(id)).toBe("ready");
}, 180_000);
