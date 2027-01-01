import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { applyUpdate, Doc } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { deletionServer } from "../../../src/account/deletion/test/server-fixture.mjs";
import { decodeCatalog } from "../../../src/connection/catalog";
import { nodeFiles, nodeSql } from "../../storage/node-driver";

/**
 * How soon the first text of a page made on this iPad is on the server: the app's own sync, sender and download queue
 * (`sync/native.ts`, `downloads/native.ts`) on a real server and real time, with what the page's plain field does
 * (`LocalDocument`).
 */

const state = vi.hoisted(() => ({ client: undefined, manager: undefined, files: undefined, journals: undefined, path: undefined, available: true }));
/** The app's module of that name as it is now: a relaunch replaces it, and a mocked module is made once. */
const current = (name) =>
  new Proxy({}, {
    get(_, key) {
      const value = state[name][key];
      return typeof value === "function" ? value.bind(state[name]) : value;
    },
  });
vi.mock("../../../modules/nibloft-core", () => ({ nibloftCore: { replicaList: async () => [], dismissDatabaseFile: async () => {} } }));
vi.mock("../../../modules/connection-keychain", () => ({
  connectionKeychain: {
    downloadNetwork: () => ({ available: state.available }),
    downloadFreeBytes: () => 1e12,
    addListener: (_event, listener) => {
      state.path.add((available) => listener({ available }));
      return { remove() {} };
    },
  },
}));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digest: async (_algorithm, bytes) => createHash("sha256").update(bytes).digest(),
  randomUUID: () => randomUUID(),
  getRandomValues: (bytes) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("../../../src/account/recovery/native", () => ({
  fileJournal: (key) => ({
    load: async () => structuredClone(state.journals.get(key) ?? null),
    save: async (intent) => void state.journals.set(key, structuredClone(intent)),
    remove: async () => void state.journals.delete(key),
  }),
}));
vi.mock("../../../src/connection/runtime", () => ({
  connection: current("client"),
  downloadNetwork: () => ({ available: state.available }),
  onConnectionPathChanged: (listener) => {
    state.path.add(listener);
    return { remove: () => state.path.delete(listener) };
  },
  partitionId: async () => "account",
}));
vi.mock("../../../src/storage/expo", () => ({ replicaStorage: current("manager"), expoReplicaFiles: current("files") }));
vi.mock("../../../src/import/native", () => ({ countUnfinishedImports: async () => 0, endImports: async () => {} }));
vi.mock("../../../src/notifications/cleanup", () => ({ retireAccountNotifications: async () => {} }));

/** The sender lets text go 2 seconds after the last key. The rest is for the requests, on a busy machine. */
const SOON = 8_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cleanup = [];
let server;
beforeAll(async () => { server = await deletionServer(); });
afterAll(() => server.close());
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });

/** The text the server stores for the page, read without a request. */
function serverText(pageId) {
  return textOf(server.db.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId)?.state);
}
function textOf(state) {
  const doc = new Doc();
  try {
    if (state?.length) applyUpdate(doc, state);
    return doc.getXmlFragment("default").toArray().map((block) => block.get(0)?.toString() ?? "").join("\n");
  } finally {
    doc.destroy();
  }
}

/** What the native transport makes of a download. */
const pictureOf = ({ url, method, headers }) => new Promise((resolve, reject) => {
  const sent = httpsRequest(url, { method, headers, ca: readFileSync(server.caPath), agent: false }, (response) => {
    const chunks = [];
    response.on("data", (chunk) => chunks.push(chunk)).on("error", reject).on("end", () => {
      const asset = { base64: Buffer.concat(chunks).toString("base64"), contentType: response.headers["content-type"], contentRange: response.headers["content-range"] };
      resolve({ status: response.statusCode, headers: response.headers, body: "", asset });
    });
  });
  sent.on("error", reject).end();
});

/** An iPad: what is on it, and the app, which a kill ends where it stands and `launch` starts again. */
async function ipad() {
  const user = await server.user();
  const browser = new Map();
  await server.send("/api/auth/login", { browser, body: { email: user.email, password: user.password } });
  const workspace = (await server.send("/api/workspaces", { method: "GET", browser })).data.workspaces[0];
  let root = makeTestTempDir("nibloft-new-page-");
  cleanup.push(async () => removeTestTempDir(root));
  let accounts = JSON.stringify({ version: 1, profiles: [], accounts: [] });
  const keychain = new Map();
  state.journals = new Map();
  state.available = true;
  const requests = [];
  let identity;

  async function launch() {
    let alive = true;
    const stops = [];
    vi.resetModules();
    state.path = new Set();
    const { ConnectionClient } = await import("../../../src/connection/client");
    const { ConnectionError } = await import("../../../src/connection/errors");
    state.client = new ConnectionClient({
      vault: {
        loadCatalog: async () => decodeCatalog(accounts),
        saveCatalog: async (value) => { if (alive) accounts = JSON.stringify({ version: 1, ...value }); },
        loadRevocations: async () => [],
        saveRevocations: async () => {},
        read: async (key) => structuredClone(keychain.get(key) ?? null),
        write: async (key, value) => void (alive && keychain.set(key, structuredClone(value))),
        remove: async (key) => void (alive && keychain.delete(key)),
      },
      transport: async (request) => {
        if (!alive) return new Promise(() => {});
        if (!state.available) throw new ConnectionError("offline");
        const response = await server.transport(request);
        const path = new URL(request.url).pathname.replace("/api/mobile/v1/", "");
        requests.push({ path, status: response.status });
        return alive ? response : new Promise(() => {});
      },
      assetTransport: async (request) => {
        if (!alive) return new Promise(() => {});
        if (!state.available) throw new ConnectionError("offline");
        return pictureOf(request);
      },
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
      },
      clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "new-page" }),
    });
    const { ReplicaManager } = await import("../../../src/storage/manager");
    state.files = nodeFiles(root);
    state.manager = new ReplicaManager(nodeSql, state.files);
    const native = await import("../../../src/sync/native");
    const { observeAccountDownloads } = await import("../../../src/downloads/native");
    const { SidebarEdits } = await import("../../../src/sidebar/edits");
    await state.client.initialize();
    stops.push(native.startAccountSync());
    if (!identity) {
      const profile = await state.client.connectServer(server.issuer);
      const authorization = await state.client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      const cookie = Array.from(browser, ([key, value]) => `${key}=${value}`).join("; ");
      identity = await state.client.completeAuthorization(authorization.handle, await server.approve(authorization.authorizeUrl, cookie));
    }
    const engine = await native.openAccountSync(identity);
    let queue;
    stops.push(observeAccountDownloads(identity, (value) => { queue = value; }));
    await vi.waitFor(() => expect(queue).toBeDefined(), { timeout: 20_000 });
    const drafts = await native.openDocumentDrafts(identity);
    const replica = await state.manager.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });
    const end = async () => {
      alive = false;
      for (const stop of stops.splice(0).reverse()) await stop();
    };
    cleanup.push(end);
    return {
      engine,
      drafts,
      synced: () => vi.waitFor(() => expect(engine.getSnapshot()).toEqual({ phase: "idle" }), { timeout: 20_000 }),
      /** "New page" in the sidebar, and the page open in its plain field, with the caret in it. */
      async newPage() {
        const id = native.nativePageId();
        await new SidebarEdits(engine).create({ id, workspaceId: workspace.id, parentId: null, title: "", pageType: "document", linkInParent: true });
        return this.open(id);
      },
      /** The database on the screen. */
      async show(databaseId) {
        const model = await native.openAccountDatabaseModel(identity);
        stops.push(await model.retainForViewing({ databaseId }));
        expect(await model.refreshForViewing({ databaseId })).toBe("current");
        stops.push(model.followLive({ databaseId }, { allowed: () => true, lost: () => {} }));
      },
      /** "New" in a database on the screen, and the row's page open in the same way. */
      async newRow(databaseId) {
        const model = await native.openAccountDatabaseModel(identity);
        const id = native.nativePageId();
        await model.createRow({ databaseId }, { id, title: "", pageType: "document" });
        return this.open(id);
      },
      /** A picture kept on the iPad, and the text of a page's body there, read without a request. */
      picture: (pageId, file) => queue.readAsset(pageId, file),
      async bodyText(pageId) {
        const [{ body }] = await replica.read("SELECT body FROM download_pages WHERE page_id = ?", [pageId]);
        return textOf(body);
      },
      async open(id) {
        void engine.sync();
        let focused = true;
        stops.push(queue.viewPage(id), drafts.retain(id, () => !focused), drafts.subscribe(id, () => void drafts.read(id).catch(() => undefined)));
        /** Each status the page showed, with whether the server had all of the text at that moment. */
        const seen = [];
        let text = "";
        stops.push(drafts.watchUnsent(id, (status, sent) => seen.push([status ?? (sent ? "sent" : "hidden"), serverText(id) === text])));
        let base = (await drafts.read(id)).base;
        return {
          id,
          seen,
          /** What the field is given to show. */
          shown: () => drafts.read(id),
          async type(typed, gap) {
            for (const key of typed) {
              text += key;
              base = await drafts.save(id, text, base);
              await sleep(gap);
            }
          },
          leave() {
            focused = false;
            void drafts.read(id);
          },
          body: async () => (await replica.read("SELECT length(body) AS size FROM download_pages WHERE page_id = ?", [id]))[0]?.size,
          handedOver: () => drafts.handedOver(id),
        };
      },
      /** Ends the app where it stands: what it stored stays, and nothing it was about to do happens. */
      kill() {
        alive = false;
        const copy = makeTestTempDir("nibloft-new-page-");
        cpSync(root, copy, { recursive: true });
        cleanup.push(async () => removeTestTempDir(copy));
        root = copy;
        return end();
      },
    };
  }
  return {
    browser,
    workspace,
    launch,
    requests,
    asked: (path) => requests.filter((request) => request.path === path),
    connect(available) {
      state.available = available;
      for (const listener of [...state.path]) listener(available);
    },
  };
}

/** Waits until the server has the text, and says how long that took. */
async function arrives(id, text, since = performance.now()) {
  await vi.waitFor(() => expect(serverText(id)).toBe(text), { timeout: 60_000, interval: 25 });
  const took = performance.now() - since;
  console.info(`new page: ${Array.from(text).length} characters on the server after ${(took / 1000).toFixed(1)} s`);
  return took;
}

/** Waits until the server has the new page, and the app knows that it has. */
async function created(app, id) {
  await vi.waitFor(() => expect(server.db.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toBeDefined(), { timeout: 10_000 });
  await app.synced();
  await vi.waitFor(() => expect(app.drafts["unconfirmed"].has(id)).toBe(false), { timeout: 10_000 });
}

/**
 * From now on the app starts no send of these kinds: "now", which takes everything along, as when the account's sync
 * ends or a page is confirmed, and "scheduled", 2 seconds after the last key. The end of the sync that made the page
 * comes at a moment of its own, on a busy computer among the first keys. A send that is under way ends first.
 */
async function holdSends(app, ...kinds) {
  const sender = app.drafts["sender"];
  const flush = sender.flush.bind(sender);
  sender.flush = (context, mode = "now") => (kinds.includes(mode) ? Promise.resolve() : flush(context, mode));
  await sender.settled();
}

const note = "Meet Anna on Tuesday.\nBring the contract.";

it("is on the server seconds after it is typed, with a connection, and the page goes over to the editor once left", async () => {
  const device = await ipad();
  const app = await device.launch();
  await app.synced();
  const page = await app.newPage();
  await created(app, page.id);
  // Without it the first keys can leave in a request of their own.
  await holdSends(app, "now");
  await page.type(note, 120);
  expect(await arrives(page.id, note)).toBeLessThan(SOON);
  await vi.waitFor(async () => expect(await app.drafts["unsentRows"](page.id)).toBeNull());
  // One request carries the text, and the open page asks for its body as typing starts and once it is all there.
  expect(device.asked("documents/updates")).toEqual([{ path: "documents/updates", status: 200 }]);
  page.leave();
  await vi.waitFor(() => expect(page.handedOver()).toBe(true), { timeout: 20_000 });
  expect(await page.body()).toBeGreaterThan(0);
  expect(device.asked("documents/changes").length).toBeLessThanOrEqual(3);
  expect(device.requests.filter(({ status }) => status === 429)).toEqual([]);
  // Nothing was late, so nothing was said.
  expect(page.seen).toEqual([]);
}, 60_000);

it("is on the server seconds after the connection is back, made and typed without one, and the page says so until then", async () => {
  const device = await ipad();
  const app = await device.launch();
  await app.synced();
  device.connect(false);
  const page = await app.newPage();
  await page.type(note, 20);
  await vi.waitFor(() => expect(page.seen).toEqual([["offline", false]]), { timeout: 10_000 });
  expect(serverText(page.id)).toBe("");
  device.connect(true);
  expect(await arrives(page.id, note)).toBeLessThan(SOON);
  await vi.waitFor(() => expect(page.seen.at(-1)).toEqual(["sent", true]));
  // It never said that all was sent while the server lacked any of it.
  expect(page.seen.filter(([status]) => status === "sent")).toHaveLength(1);
}, 60_000);

it.each([
  ["made without a connection", false],
  ["whose creation the server has", true],
])("is on the server seconds after a relaunch when the app was killed before it sent any text of a page %s", async (_name, online) => {
  const device = await ipad();
  const first = await device.launch();
  await first.synced();
  device.connect(online);
  const page = await first.newPage();
  if (online) await created(first, page.id);
  // The kill comes before the app starts any send, however long the typing takes.
  await holdSends(first, "now", "scheduled");
  await page.type(note, 5);
  expect(await first.drafts["unsentRows"](page.id)).not.toBeNull();
  await first.kill();
  expect(device.asked("documents/updates")).toEqual([]);
  device.connect(true);
  const launched = performance.now();
  const second = await device.launch();
  expect(await arrives(page.id, note, launched)).toBeLessThan(SOON);
  await vi.waitFor(async () => expect(await second.drafts["unsentRows"](page.id)).toBeNull());
  expect(serverText(page.id)).toBe(note);
}, 60_000);

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** A database whose default template has a heading, a line of text and a picture, or what `markdown` says. */
async function templated({ browser, workspace }, markdown) {
  const call = async (path, method, body, headers) => {
    const response = await server.send(path, { method, browser, body, headers });
    expect(response.status, JSON.stringify(response.data)).toBe(200);
    return response.data;
  };
  const { database } = await call("/api/databases", "POST", { workspaceId: workspace.id, title: "Items" });
  const { template } = await call(`/api/databases/${database.id}/templates`, "POST", {});
  const picture = randomUUID();
  const { user } = await call("/api/auth/me", "GET");
  const { fileStore } = await import("../../../../server/src/files.ts");
  await fileStore(server.dataDir).putBuffer(picture, png, "image/png");
  server.db.prepare("INSERT INTO attachments (id, page_id, filename, mime_type, size, created_by) VALUES (?, ?, 'plan.png', 'image/png', ?, ?)")
    .run(picture, template.id, png.length, user.id);
  await call(`/api/pages/${template.id}/content`, "PUT", { markdown: markdown ?? `## Steps\n\nOpen the page\n\n![Plan](/api/attachments/${picture})` });
  await call(`/api/databases/${database.id}/default-template`, "PUT", { templateId: template.id });
  return database.id;
}
const fromTemplate = "Steps\nOpen the page\n";
const exists = (id) => vi.waitFor(() => expect(server.db.prepare("SELECT id FROM pages WHERE id = ?").get(id)).toBeDefined(), { timeout: 10_000, interval: 1 });

it("keeps the field as it is when the template's text comes while somebody types on a new row, and the page has both", async () => {
  const device = await ipad();
  const database = await templated(device);
  const app = await device.launch();
  await app.synced();
  await app.show(database);
  const page = await app.newRow(database);
  // The server makes the row before the first key: the page was still empty for it.
  await exists(page.id);
  expect(serverText(page.id)).toBe(fromTemplate);
  const typed = "Typed while it came";
  const typing = page.type(typed, 120);
  await vi.waitFor(async () => expect(await page.body()).toBeGreaterThan(0), { timeout: 10_000, interval: 20 });
  const meanwhile = await page.shown();
  expect(meanwhile.issue).toBeUndefined();
  expect(meanwhile.text).toBe(typed.slice(0, meanwhile.text.length));
  await typing;
  expect(await page.shown()).toMatchObject({ text: typed, issue: undefined });
  await vi.waitFor(() => expect(serverText(page.id).split("\n").sort()).toEqual(["", "Open the page", "Steps", typed].sort()), { timeout: 15_000 });
  // Still in the field: nothing moves under the caret. Once it is left, the editor shows all of the page.
  expect(await page.shown()).toMatchObject({ text: typed, issue: undefined });
  page.leave();
  await vi.waitFor(async () => {
    await page.shown();
    expect(page.handedOver()).toBe(true);
  }, { timeout: 20_000 });
}, 60_000);

it.each([["formatted", undefined, fromTemplate], ["plain", "Open the page", "Open the page"]])(
  "leaves the empty field to whoever is in it as %s text comes from the template, and the first key stands beside that",
  async (_name, markdown, text) => {
    const device = await ipad();
    const database = await templated(device, markdown);
    const app = await device.launch();
    await app.synced();
    await app.show(database);
    const page = await app.newRow(database);
    const { base } = await page.shown();
    await vi.waitFor(async () => expect(await page.body()).toBeGreaterThan(0), { timeout: 10_000, interval: 20 });
    // A key can be on its way from the native view while this is read: it must not meet the template's text.
    const shown = await page.shown();
    expect(shown).toMatchObject({ text: "", issue: undefined });
    expect(shown.base).toEqual(base);
    await app.drafts.save(page.id, "H", shown.base);
    await vi.waitFor(() => expect(serverText(page.id).split("\n").sort()).toEqual([...text.split("\n"), "H"].sort()), { timeout: 15_000 });
    page.leave();
    await vi.waitFor(async () => {
      await page.shown();
      expect(page.handedOver()).toBe(true);
    }, { timeout: 20_000 });
  },
  60_000,
);

it("shows the page again when somebody else takes out the line that is typed beside the template's text", async () => {
  const device = await ipad();
  const database = await templated(device);
  const app = await device.launch();
  await app.synced();
  await app.show(database);
  const page = await app.newRow(database);
  await exists(page.id);
  await page.type("Mine", 20);
  await vi.waitFor(() => expect(serverText(page.id)).toContain("Mine"), { timeout: 15_000 });
  await vi.waitFor(async () => expect(await page.body()).toBeGreaterThan(0), { timeout: 10_000 });
  expect(await page.shown()).toMatchObject({ text: "Mine" });
  const { status } = await server.send(`/api/pages/${page.id}/content`, { method: "PUT", browser: device.browser, body: { markdown: "Rewritten" } });
  expect(status).toBe(200);
  // What is typed from here on would go into a line that is nowhere.
  await vi.waitFor(async () => expect(await page.shown()).toMatchObject({ text: "Rewritten", issue: undefined }), { timeout: 30_000, interval: 200 });
}, 60_000);

it("brings the template's text and picture to a row made without a connection, and shows them without one after a relaunch", async () => {
  const device = await ipad();
  const database = await templated(device);
  const app = await device.launch();
  await app.synced();
  await app.show(database);
  device.connect(false);
  const page = await app.newRow(database);
  expect(await page.shown()).toMatchObject({ text: "" });
  page.leave();
  device.connect(true);
  await exists(page.id);
  expect(serverText(page.id)).toBe(fromTemplate);
  await vi.waitFor(async () => {
    await page.shown();
    expect(page.handedOver()).toBe(true);
  }, { timeout: 20_000 });
  const copy = server.db.prepare("SELECT id FROM attachments WHERE page_id = ?").get(page.id).id;
  await vi.waitFor(async () => expect(await app.picture(page.id, copy)).toBeTruthy(), { timeout: 20_000 });
  device.connect(false);
  await app.kill();
  const again = await device.launch();
  expect(await again.picture(page.id, copy)).toBeTruthy();
  expect(await again.bodyText(page.id)).toBe(fromTemplate);
}, 60_000);

it("leaves a row alone that was written on without a connection", async () => {
  const device = await ipad();
  const database = await templated(device);
  const app = await device.launch();
  await app.synced();
  await app.show(database);
  device.connect(false);
  const page = await app.newRow(database);
  await page.type(note, 5);
  device.connect(true);
  await arrives(page.id, note);
  expect(await page.shown()).toMatchObject({ text: note, issue: undefined });
}, 60_000);
