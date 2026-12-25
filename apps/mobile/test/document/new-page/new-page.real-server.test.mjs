import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync } from "node:fs";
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
  const row = server.db.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId);
  const doc = new Doc();
  try {
    if (row?.state?.length) applyUpdate(doc, row.state);
    return doc.getXmlFragment("default").toArray().map((block) => block.get(0)?.toString() ?? "").join("\n");
  } finally {
    doc.destroy();
  }
}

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
