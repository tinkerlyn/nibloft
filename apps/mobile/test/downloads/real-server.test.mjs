import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { attachments, filePageBodies, pages } from "../../../server/src/db/schema.ts";
import { fileStore } from "../../../server/src/files.ts";
import { inkTransports } from "../../src/ink/sync/transport";
import { deliverDetached, newInkChannel, registerInkChannel } from "../../src/ink/channel";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { writeContent } from "../../../server/src/collab.ts";
import { Client } from "../../../server/test/helpers.ts";
import { createUser } from "../../../server/src/users.ts";
import { ConnectionClient } from "../../src/connection/client";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { loadDocument } from "../../src/document/read/load";
import { pdfDownloader } from "../../src/downloads/pdf";
import { surfaceDownloaders } from "../../src/downloads/surfaces";
import { SurfaceInkSync } from "../../src/ink/sync/surface";
import { downloadWire } from "../../src/downloads/wire";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { fixture, hash } from "./fixtures";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

async function connect(local, instance, policyUnavailable = () => false) {
  let catalog = { profiles: [], accounts: [] };
  const credentials = new Map();
  const ranges = [];
  let failRange = false;
  let failAnnotations = false;
  const snapshots = [];
  const requests = [];
  const ca = await readFile(local.caPath);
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
    transport: (input) => {
      requests.push(Object.assign(new URL(input.url), { method: input.method }));
      if (policyUnavailable() && input.url.endsWith("/api/mobile/v1/account/policy")) {
        return Promise.resolve({ status: 403, headers: {}, body: '{"error":"mobile_route_not_allowed"}' });
      }
      if (failAnnotations && input.url.includes("/annotations?")) return Promise.resolve({ status: 503, headers: {}, body: "" });
      if (input.url.includes("/documents/snapshot?")) snapshots.push(new URL(input.url).searchParams.has("stateVector"));
      return local.transport(input);
    },
    assetTransport: ({ url, method, headers, signal }) =>
      new Promise((resolve, reject) => {
        ranges.push(headers.range);
        if (failRange) return resolve({ status: 503, headers: {}, body: "" });
        const req = request(url, { method, headers, ca, signal, agent: false }, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => {
            const bytes = Buffer.concat(chunks);
            const ok = res.statusCode >= 200 && res.statusCode < 300;
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: ok ? "" : bytes.toString("utf8"),
              asset: ok
                ? {
                    base64: bytes.toString("base64"),
                    contentType: res.headers["content-type"],
                    contentRange: res.headers["content-range"],
                  }
                : undefined,
            });
          });
        });
        req.on("error", reject);
        req.end();
      }),
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => Buffer.from(hash(Buffer.from(value)), "hex").toString("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "r04-real" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  return {
    client,
    identity,
    snapshots,
    ranges,
    requests,
    interruptAnnotations: () => {
      failAnnotations = true;
    },
    interruptRanges: () => {
      failRange = true;
    },
  };
}

async function withDownloads(run, { policy = "bounded" } = {}) {
  const local = await startConnectionServers();
  const root = await mkdtemp(join(tmpdir(), "nibloft-r04-server-"));
  let f;
  try {
    const instance = local.instances[0];
    const browser = new Client(instance.app);
    browser.cookie = instance.cookie;
    const workspace = await browser.personalWorkspace();
    let policyUnavailable = policy === "legacy";
    const { client, identity, snapshots, ranges, requests, interruptRanges } = await connect(local, instance, () => policyUnavailable);
    const wire = downloadWire(client, identity, [], undefined, async (bytes) => hash(bytes));
    const account = { canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId };
    f = await fixture(root, { wire, account, at: Date.now() });
    const openEngine = () =>
      SyncEngine.open(f.replica, {
        transport: connectionTransport(client, identity),
        digest: async (text) => Buffer.from(hash(Buffer.from(text)), "hex"),
        randomBytes,
      });
    let engine = openEngine();
    const install = (sync) => {
      const model = new DatabaseModel(f.replica, { accountId: identity.userId, sync, transport: databaseTransport(client, identity) });
      f.wire.bodies.set("database", model.downloadAdapter());
      f.wire.bodies.set("file", pdfDownloader(f.replica, client, identity));
      for (const adapter of surfaceDownloaders(f.replica, client, identity)) f.wire.bodies.set(adapter.kind, adapter);
      return model;
    };
    let model = install(engine);
    const restartOffline = async () => {
      instance.setOffline(true);
      await f.close();
      f = await fixture(root, { wire, account, at: Date.now() });
      engine = openEngine();
      model = install(engine);
      f.network("offline");
      await f.queue.settled();
      return f.queue;
    };
    const reconnect = async (policyAvailable = true) => {
      policyUnavailable = !policyAvailable;
      instance.setOffline(false);
      engine.invalidatePolicy();
      expect(await engine.sync()).toEqual({ phase: "idle" });
      f.network("online");
      await f.queue.settled();
    };
    return await run({
      instance,
      browser,
      workspace,
      client,
      identity,
      wire,
      f,
      engine,
      ranges,
      snapshots,
      requests,
      restartOffline,
      reconnect,
      current: () => ({ ...f, model }),
      failRanges: interruptRanges,
    });
  } finally {
    await f?.close();
    await local.close();
    await removeTestTempDir(root);
  }
}

function storedDocument(replica, id) {
  return replica.read("SELECT body, version FROM download_pages WHERE page_id = ? AND kind = 'document'", [id]);
}

async function checkColdDocument({ queue, id, attachment, file, text, policy, replica, kept, reconnect, checkOffline, downgrade = false }) {
  const checkLocked = async () => {
    expect(await loadDocument(queue, id)).toBeNull();
    expect(await queue.readAsset(id, attachment.id)).toBeNull();
    expect(await storedDocument(replica, id)).toEqual(kept);
  };
  if (policy === "bounded") {
    await checkLocked();
    checkOffline();
    if (downgrade) {
      await reconnect(false);
      await checkLocked();
    }
    await reconnect();
  }
  expect((await loadDocument(queue, id))?.blocks).toMatchObject([{ kind: "paragraph", prose: { spans: [{ text }] } }]);
  expect(await readFile(await queue.readAsset(id, attachment.id))).toEqual(file);
  if (policy === "legacy") checkOffline();
}

async function embed(browser, pageId) {
  const file = Buffer.alloc(1024 ** 2 + 19, 57);
  const boundary = "r04-asset";
  const upload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data.txt"\r\nContent-Type: text/plain\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const result = await browser.post(`/api/pages/${pageId}/attachments`, upload, { "content-type": `multipart/form-data; boundary=${boundary}` });
  expect(result.statusCode, result.body).toBe(200);
  const { attachment } = result.json();
  const document = (text) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text, marks: [{ type: "link", attrs: { href: attachment.url } }] }] }],
  });
  return { file, attachment, document };
}

it("real S07 and S08 routes seed browser recents, read a snapshot and delta, and verify an embedded ranged file", async () => {
  await withDownloads(async ({ instance, browser, workspace, client, identity, wire, f, engine, ranges, snapshots, failRanges }) => {
    const pageId = await browser.createPage(workspace, "Offline research");
    const { file, attachment, document } = await embed(browser, pageId);
    await writeContent(instance.app.collab, instance.app.db, pageId, document("First version"));
    expect((await browser.get(`/api/pages/${pageId}`)).statusCode).toBe(200);

    expect(await engine.sync()).toEqual({ phase: "idle" });
    f.queue.wake();
    await f.queue.settled();
    expect(snapshots).toEqual([]);
    expect(ranges).toEqual([]);
    expect(await f.replica.read("SELECT page_id FROM download_visits WHERE page_id = ?", [pageId])).toHaveLength(1);
    await f.queue.pin({ kind: "page", id: pageId }, true);
    await f.queue.settled();
    expect(f.queue.getSnapshot().pages.get(pageId)?.readiness).toEqual({ status: "ready" });
    expect(await readFile(await f.queue.readAsset(pageId, attachment.id))).toEqual(file);
    expect(ranges).toEqual(["bytes=0-1048575", "bytes=1048576-1048594"]);
    const first = await f.queue.readDocument(pageId);
    await writeContent(instance.app.collab, instance.app.db, pageId, document("Second version"));
    const stale = [];
    const stop = f.queue.subscribe(() => stale.push(f.queue.getSnapshot().pages.get(pageId)?.readiness.status));
    f.tick(300_000);
    await f.queue.settled();
    stop();
    expect(stale).toContain("stale");
    expect(f.queue.getSnapshot().pages.get(pageId)?.readiness).toEqual({ status: "ready" });
    expect((await f.queue.readDocument(pageId)).version).not.toBe(first.version);
    expect(snapshots).toEqual([false, true]);

    const quoteId = await browser.createPage(workspace, "Linked passage");
    await writeContent(instance.app.collab, instance.app.db, quoteId, {
      type: "doc",
      content: [{ type: "fileQuote", attrs: { attachmentId: attachment.id, quote: "A quoted passage", page: 0 } }],
    });
    const data = await f.replica.read("SELECT watermark FROM sync_catalog");
    const quoteRequest = { pageId: quoteId, generation: JSON.parse(data[0].watermark).incarnation, signal: new AbortController().signal };
    const quoteWithoutSource = await wire.bodies.get("document").fetch(quoteRequest);
    expect(quoteWithoutSource.dependencies).toEqual(["#attachment:" + attachment.id]);
    expect(quoteWithoutSource.requiredAssets).toEqual([attachment.id]);
    const withSource = downloadWire(
      client,
      identity,
      [],
      async (id) => (id === attachment.id ? pageId : null),
      async (bytes) => hash(bytes),
    );
    const quote = await withSource.bodies.get("document").fetch(quoteRequest);
    expect(quote.dependencies).toEqual([pageId]);

    expect(await engine.sync()).toEqual({ phase: "idle" });
    const pane = f.queue.openReader(quoteId);
    const before = snapshots.length;
    const statuses = [];
    const detach = f.queue.subscribe(() => statuses.push(f.queue.getSnapshot().pages.get(quoteId)?.readiness.status));
    pane.load();
    await f.queue.settled();
    expect((await loadDocument(f.queue, quoteId))?.blocks).toMatchObject([{ kind: "fileQuote", quote: "A quoted passage" }]);
    expect(f.queue.getSnapshot().pages.get(quoteId)).toMatchObject({
      selected: false,
      readiness: { status: "incomplete", reason: "dependency_unavailable" },
    });
    expect(await f.queue.readAsset(quoteId, attachment.id)).toBeNull();
    f.network("offline");
    await f.queue.settled();
    expect(await loadDocument(f.queue, quoteId)).toBeTruthy();
    f.network("online");
    f.tick(300_001);
    await f.queue.settled();
    detach();
    expect(statuses).not.toContain("ready");
    expect(snapshots.length).toBe(before + 1);
    expect(ranges).toHaveLength(2);
    pane.close();
    await f.queue.settled();
    expect(await loadDocument(f.queue, quoteId)).toBeNull();

    // The connection client retries GETs internally. Exercise the binary
    // transport guard on a retry after the first request loses its selection.
    failRanges();
    const beforeSend = () => {
      if (ranges.length > 2) throw new Error("deselected");
    };
    await expect(wire.chunk({ ...quoteRequest, pageId, beforeSend }, { id: attachment.id, hash: hash(file), size: file.length }, 0, 100)).rejects.toThrow(
      "deselected",
    );
    expect(ranges.slice(2)).toEqual(["bytes=0-99"]);
  });
}, 70_000);

it.each(["bounded", "legacy"])("keeps a never-opened row and its embedded original after a cold offline restart (%s policy)", async (policy) => {
  await withDownloads(async ({ instance, browser, workspace, client, identity, f, engine, ranges, requests, restartOffline, current, reconnect }) => {
    const create = async (path, body) => {
      const result = await browser.post(path, body);
      expect(result.statusCode, result.body).toBe(200);
      return result.json();
    };
    const { database } = await create("/api/databases", { workspaceId: workspace, parentId: null, title: "Field journal" });
    const path = "/api/databases/" + database.id + "/rows";
    const { row: single } = await create(path, { title: "Individually pinned" });
    const { row } = await create(path, { title: "Never opened" });
    const { file, attachment, document } = await embed(browser, row.id);
    await writeContent(instance.app.collab, instance.app.db, row.id, document("Offline field notes"));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await f.replica.read("SELECT key FROM sync_frames WHERE key IN (?,?)", ["page:" + row.id, "page:" + single.id])).toEqual([]);
    const model = new DatabaseModel(f.replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(client, identity) });
    expect(await model.loadForViewing({ databaseId: database.id }, new AbortController(), f.queue.canReadProjection)).toBe("current");
    await f.queue.settled();
    const ids = (suffix, key) => requests.filter(({ pathname }) => pathname.endsWith(suffix)).map(({ searchParams }) => searchParams.get(key));
    const bodies = () => ids("/documents/snapshot", "id");
    const manifests = () => ids("/assets/manifest", "pageId");
    expect(bodies()).toEqual([]);
    expect(manifests()).toEqual([]);
    await f.queue.pin({ kind: "page", id: single.id }, true);
    await f.queue.settled();
    expect(bodies()).toEqual([single.id]);
    expect(manifests()).toEqual([single.id]);
    expect(ranges).toEqual([]);
    await f.queue.pin({ kind: "page", id: database.id }, true);
    await f.queue.settled();
    expect(bodies()).toEqual([single.id, row.id]);
    expect(manifests().sort()).toEqual([single.id, row.id, database.id].sort());
    expect(ids("/database/projection", "databaseId")).toEqual([database.id]);
    expect(ranges).toEqual(["bytes=0-1048575", "bytes=1048576-1048594"]);
    const kept = await storedDocument(f.replica, row.id);
    expect(kept).toHaveLength(1);
    const sent = requests.length;
    const queue = await restartOffline();
    expect(queue.getStatuses().get(row.id)).toBe("ready");
    expect(await queue.readAsset(single.id, attachment.id)).toBeNull();
    await checkColdDocument({
      queue, id: row.id, attachment, file, text: "Offline field notes", policy, replica: current().replica, kept, reconnect, downgrade: true,
      checkOffline: () => { expect(requests).toHaveLength(sent); expect(ranges).toHaveLength(2); },
    });
  }, { policy });
}, 90_000);

it.each([["page", "bounded"], ["space", "bounded"], ["page", "legacy"], ["space", "legacy"]])(
  "opens a never-viewed database and filtered row after a cold offline %s pin (%s policy)",
  async (kind, policy) => {
    await withDownloads(async ({ instance, browser, workspace, f, engine, requests, restartOffline, current, reconnect }) => {
      const ok = (result) => {
        expect(result.statusCode, result.body).toBe(200);
        return result.json();
      };
      const { database } = ok(await browser.post("/api/databases", { workspaceId: workspace, parentId: null, title: "Measurements" }));
      const path = "/api/databases/" + database.id;
      const { property: count } = ok(await browser.post(path + "/properties", { name: "Count", type: "number" }));
      const { property: files } = ok(await browser.post(path + "/properties", { name: "Evidence", type: "file" }));
      const filters = [{ propertyId: count.id, operator: "gte", value: 5 }];
      ok(await browser.patch(path + "/views/" + database.views[0].id, { config: { filters } }));
      const { row: visible } = ok(await browser.post(path + "/rows", { title: "Visible", values: { [count.id]: 8 } }));
      const { row } = ok(await browser.post(path + "/rows", { title: "Filtered", values: { [count.id]: 2 } }));
      const { file, attachment } = await embed(browser, row.id);
      ok(await browser.patch(path + "/rows/" + row.id, { values: { [files.id]: [{ id: attachment.id, name: attachment.filename }] } }));
      await writeContent(instance.app.collab, instance.app.db, row.id, {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Two" }] }],
      });
      ok(await browser.put("/api/favorites/" + visible.id, {}));
      expect(await engine.sync()).toEqual({ phase: "idle" });
      await f.queue.settled();
      expect(await f.replica.read("SELECT key FROM database_selections")).toEqual([]);
      const reads = () => requests.filter(({ pathname }) => pathname.includes("/database/"));
      if (kind === "page") {
        await f.queue.pin({ kind: "page", id: visible.id }, true);
        await f.queue.settled();
        expect(reads().map(({ searchParams }) => Object.fromEntries(searchParams))).toEqual([{ databaseId: database.id, rowId: visible.id }]);
        expect(await f.queue.readDocument(row.id)).toBeNull();
        expect(await f.queue.readDocument(visible.id)).toBeTruthy();
        expect(f.queue.getStatuses().get(visible.id)).toBe("ready");
      }
      await f.queue.pin({ kind, id: kind === "page" ? database.id : workspace }, true);
      await f.queue.settled();
      expect(f.queue.getSnapshot().pages.get(database.id)?.readiness).toEqual({ status: "ready" });
      expect(reads().map(({ searchParams }) => searchParams.get("rowId"))).toEqual(kind === "page" ? [visible.id, null] : [null]);
      const acquired = reads().length;
      const selection = { databaseId: database.id };
      const { model: active } = current();
      await active.setCells(selection, visible.id, { [count.id]: 9 });
      await active.refreshFollowed();
      expect(reads()).toHaveLength(acquired);
      f.tick(300_001);
      await f.queue.settled();
      expect(reads()).toHaveLength(acquired + 1);
      expect(reads().at(-1).pathname.endsWith("/changes")).toBe(true);
      expect(await f.replica.read("SELECT state FROM sync_outbox WHERE command->>'type' = 'row.setCells'")).toEqual([{ state: "queued" }]);
      const kept = await storedDocument(f.replica, row.id);
      expect(kept).toHaveLength(1);
      const sent = requests.length;
      const queue = await restartOffline();
      const { model, replica } = current();
      const grid = model.openView(selection);
      const inspector = model.openView(selection, { rowPageId: row.id });
      try {
        const window = await grid.read();
        expect(window.info.view.config.filters).toEqual(filters);
        expect(window.info.schema.properties.map(({ id }) => id)).toEqual(expect.arrayContaining([count.id, files.id]));
        expect(window.rows.map(({ row }) => row.id)).toEqual([visible.id]);
        expect(window.rows[0].row.values[count.id]).toBe(9);
        const detail = await inspector.readRowWindow(row.id);
        expect(detail.rows[0].row.values).toMatchObject({ [count.id]: 2, [files.id]: [{ id: attachment.id }] });
        expect(queue.getStatuses().get(database.id)).toBe("ready");
        expect(await queue.readAsset(visible.id, attachment.id)).toBeNull();
        await checkColdDocument({
          queue, id: row.id, attachment, file, text: "Two", policy, replica, kept, reconnect,
          checkOffline: () => expect(requests).toHaveLength(sent),
        });
        expect(await readFile(await queue.readAsset(database.id, attachment.id))).toEqual(file);
      } finally {
        grid.close();
        inspector.close();
      }
    }, { policy });
  },
  120_000,
);

it("blocks a shared Files original at foreground denial and on cold offline reopen, before catalog sync", async () => {
  await withDownloads(async ({ instance, identity, f, engine, current, restartOffline }) => {
    const owner = new Client(instance.app);
    const credentials = { email: "source-owner@example.test", password: "fixture-password" };
    await createUser(instance.app.db, { ...credentials, name: "Owner", role: "member", locale: "en" });
    expect((await owner.post("/api/auth/login", credentials)).statusCode).toBe(200);
    const workspaceId = await owner.personalWorkspace();
    const { database } = (await owner.post("/api/databases", { workspaceId, parentId: null, title: "Shared" })).json();
    const path = "/api/databases/" + database.id;
    const { property } = (await owner.post(path + "/properties", { name: "Evidence", type: "file" })).json();
    const { row } = (await owner.post(path + "/rows", { title: "Sample" })).json();
    const { attachment } = await embed(owner, row.id);
    const values = { [property.id]: [{ id: attachment.id, name: attachment.filename }] };
    expect((await owner.patch(path + "/rows/" + row.id, { values })).statusCode).toBe(200);
    const shares = "/api/pages/" + database.id + "/shares";
    expect((await owner.put(shares, { userId: identity.userId, role: "editor" })).statusCode).toBe(200);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await f.queue.pin({ kind: "page", id: database.id }, true);
    await f.queue.settled();
    expect(await f.queue.readAsset(database.id, attachment.id)).toBeTruthy();
    expect((await owner.delete(shares + "/" + identity.userId)).statusCode).toBeLessThan(300);
    const stop = f.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === "database_frames")) f.network("offline");
    });
    try {
      // Removing access resets the checkpoint. Disconnect at that commit,
      // before the foreground guard can retry with a fresh snapshot.
      await expect(current().model.loadForViewing({ databaseId: database.id }, new AbortController(), f.queue.canReadProjection)).rejects.toMatchObject({
        code: "cancelled",
      });
    } finally {
      stop();
    }
    await f.queue.settled();
    expect(await f.replica.read("SELECT key FROM database_frames")).toEqual([]);
    expect(await f.queue.readAsset(database.id, attachment.id)).toBeNull();
    const queue = await restartOffline();
    expect(await queue.readAsset(database.id, attachment.id)).toBeNull();
  });
}, 120_000);

it("blocks an individually pinned row original at scoped denial before catalog sync", async () => {
  await withDownloads(async ({ instance, identity, f, engine, requests, restartOffline }) => {
    const owner = new Client(instance.app);
    const credentials = { email: "row-owner@example.test", password: "fixture-password" };
    await createUser(instance.app.db, { ...credentials, name: "Owner", role: "member", locale: "en" });
    expect((await owner.post("/api/auth/login", credentials)).statusCode).toBe(200);
    const workspaceId = await owner.personalWorkspace();
    const { database } = (await owner.post("/api/databases", { workspaceId, parentId: null, title: "Shared source" })).json();
    const { row } = (await owner.post("/api/databases/" + database.id + "/rows", { title: "Shared row" })).json();
    const { file, attachment, document } = await embed(owner, row.id);
    await writeContent(instance.app.collab, instance.app.db, row.id, document("Shared evidence"));
    const shares = (id) => "/api/pages/" + id + "/shares";
    for (const id of [database.id, row.id]) {
      expect((await owner.put(shares(id), { userId: identity.userId, role: "editor" })).statusCode).toBe(200);
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await f.queue.pin({ kind: "page", id: row.id }, true);
    await f.queue.settled();
    expect(f.queue.getStatuses().get(row.id)).toBe("ready");
    expect(await readFile(await f.queue.readAsset(row.id, attachment.id))).toEqual(file);
    for (const id of [row.id, database.id]) {
      expect((await owner.delete(shares(id) + "/" + identity.userId)).statusCode).toBeLessThan(300);
    }
    requests.length = 0;
    const stop = f.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === "database_frames")) f.network("offline");
    });
    try {
      f.tick(300_001);
      await f.queue.settled();
    } finally {
      stop();
    }
    expect(requests.filter(({ pathname }) => pathname.includes("/database/")).map(({ searchParams }) => searchParams.get("rowId"))).toEqual([row.id]);
    expect(requests.some(({ pathname }) => pathname.endsWith("/documents/changes"))).toBe(false);
    expect(await f.replica.read("SELECT key FROM database_frames")).toEqual([]);
    const currentAsset = await f.queue.readAsset(row.id, attachment.id);
    const sent = requests.length;
    const queue = await restartOffline();
    expect([currentAsset, await queue.readAsset(row.id, attachment.id)]).toEqual([null, null]);
    expect(requests).toHaveLength(sent);
  });
}, 120_000);

it.each([false, true])("refreshes only the pinned audience when the source pin is %s", async (sourcePinned) => {
  await withDownloads(async ({ browser, workspace, engine, f, current, requests }) => {
    const { database } = (await browser.post("/api/databases", { workspaceId: workspace, parentId: null, title: "Samples" })).json();
    const path = "/api/databases/" + database.id;
    const { property } = (await browser.post(path + "/properties", { name: "Count", type: "number" })).json();
    const { row } = (await browser.post(path + "/rows", { title: "Selected", values: { [property.id]: 2 } })).json();
    const { row: sibling } = (await browser.post(path + "/rows", { title: "Sibling" })).json();
    const source = { databaseId: database.id };
    const scope = { ...source, rowId: row.id };
    const { model } = current();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    for (const selection of [source, scope]) {
      expect(await model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection)).toBe("current");
    }
    await f.queue.pin({ kind: "page", id: row.id }, true);
    if (sourcePinned) await f.queue.pin({ kind: "page", id: database.id }, true);
    await f.queue.settled();
    const view = model.openView(source, { rowPageId: row.id });
    try {
      expect((await view.readRowWindow(row.id)).rows[0].row.values[property.id]).toBe(2);
      expect((await browser.patch(path + "/rows/" + row.id, { values: { [property.id]: 42 } })).statusCode).toBe(200);
      requests.length = 0;
      f.tick(300_001);
      await f.queue.settled();
      await model.refreshFollowed();
      await f.queue.settled();
      const projections = requests.filter(({ pathname }) => pathname.includes("/database/")).map(({ pathname, searchParams }) => [
        pathname.split("/").at(-1), searchParams.get("databaseId"), searchParams.get("rowId"),
      ]);
      const value = (await view.readRowWindow(row.id)).rows[0].row.values[property.id];
      expect({ projections, value }).toEqual({ projections: [["changes", database.id, sourcePinned ? null : row.id]], value: 42 });
      if (!sourcePinned) expect(await f.queue.readDocument(sibling.id)).toBeNull();
    } finally {
      view.close();
    }
  });
}, 120_000);

it("uses one foreground delta and one receipt snapshot, then polls the pin on schedule", async () => {
  await withDownloads(async ({ browser, workspace, f, engine, current, requests }) => {
    const { database } = (await browser.post("/api/databases", { workspaceId: workspace, parentId: null, title: "Samples" })).json();
    const path = "/api/databases/" + database.id;
    const { property } = (await browser.post(path + "/properties", { name: "Count", type: "number" })).json();
    const { row } = (await browser.post(path + "/rows", { title: "Sample", values: { [property.id]: 1 } })).json();
    const selection = { databaseId: database.id };
    const { model } = current();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await f.queue.pin({ kind: "page", id: database.id }, true);
    await f.queue.settled();
    const reads = () => requests.filter(({ pathname }) => pathname.includes("/database/")).map(({ pathname }) => pathname.split("/").at(-1));
    expect(reads()).toEqual(["projection"]);
    expect((await browser.patch(path + "/rows/" + row.id, { values: { [property.id]: 2 } })).statusCode).toBe(200);
    expect(await model.loadForViewing(selection, new AbortController(), f.queue.canReadProjection)).toBe("current");
    await f.queue.settled();
    expect(reads()).toEqual(["projection", "changes"]);
    requests.length = 0;
    await model.setCells(selection, row.id, { [property.id]: 3 });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await model.refreshFollowed();
    await f.queue.settled();
    expect(reads()).toEqual(["projection"]);
    expect(await f.replica.read("SELECT state FROM sync_outbox WHERE command->>'type' = 'row.setCells'")).toEqual([]);
    expect((await browser.get(path + "/rows/" + row.id)).json().row.values[property.id]).toBe(3);
    f.tick(300_001);
    await f.queue.settled();
    expect(reads()).toEqual(["projection", "changes"]);
    expect(f.queue.getStatuses().get(database.id)).toBe("ready");
  });
}, 120_000);

it("replaces an expired server checkpoint without fetching an unchanged row body again", async () => {
  await withDownloads(async ({ instance, browser, workspace, engine, f, snapshots, requests }) => {
    const { database } = (await browser.post("/api/databases", { workspaceId: workspace, parentId: null, title: "Series" })).json();
    const path = "/api/databases/" + database.id + "/rows";
    const { row } = (await browser.post(path, { title: "Original" })).json();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await f.queue.pin({ kind: "page", id: database.id }, true);
    await f.queue.settled();
    const original = await f.queue.readDocument(row.id);
    expect(original).toBeTruthy();
    const { row: added } = (await browser.post(path, { title: "Added" })).json();
    // Expire the persistent checkpoint and the server's 15-minute retry cache.
    instance.app.db.$client.prepare("UPDATE mobile_database_checkpoints SET expires_at = 0").run();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000);
    try {
      f.tick(300_001);
      await f.queue.settled();
      expect(await f.replica.read("SELECT position FROM database_selections")).toEqual([{ position: null }]);
      expect(f.queue.getStatuses().get(database.id)).toBe("incomplete");
      expect(await f.queue.readDocument(row.id)).toEqual(original);
      expect(await f.queue.readDocument(added.id)).toBeNull();
      f.tick(1001);
      await f.queue.settled();
      expect(f.queue.getStatuses().get(database.id)).toBe("ready");
      expect(await f.queue.readDocument(added.id)).toBeTruthy();
      expect(snapshots).toHaveLength(2);
      expect(requests.filter(({ pathname }) => pathname.endsWith("/documents/snapshot")).map((url) => url.searchParams.get("id"))).toEqual([row.id, added.id]);
    } finally {
      clock.mockRestore();
    }
  });
}, 120_000);

async function seedPdf(instance, workspaceId, databaseId) {
  const pageId = randomUUID();
  const fileId = randomUUID();
  const pdf = await readFile(new URL("../../modules/study-ink/ios/Resources/Sample.pdf", import.meta.url));
  const sha256 = hash(pdf);
  const { db, config } = instance.app;
  await fileStore(config.dataDir).putBuffer(fileId, pdf, "application/pdf");
  db.insert(pages).values({ id: pageId, workspaceId, parentId: databaseId ?? null, pageType: "file", kind: databaseId ? "row" : "page", title: "Slides" }).run();
  db.insert(attachments).values({ id: fileId, sha256, pageId, filename: "Slides.pdf", mimeType: "application/pdf", size: pdf.length }).run();
  db.insert(filePageBodies).values({ pageId, attachmentId: fileId }).run();

  const anchor = {
    v: 1,
    pages: [{ page: 1 }],
    strokes: [
      {
        tool: "pen",
        color: "red",
        width: 0.004,
        points: [
          [0.2, 0.3],
          [0.4, 0.35],
        ],
      },
    ],
  };
  return { pageId, fileId, pdf, sha256, anchor };
}

it.each(["bounded", "legacy"])("cold-opens typed and ordinary rows from one account queue after scoped and parent pins (%s policy)", async (policy) => {
  await withDownloads(async ({ instance, browser, workspace, f, engine, requests, ranges, restartOffline, current, reconnect }) => {
    const ok = (result) => {
      expect(result.statusCode, result.body).toBe(200);
      return result.json();
    };
    ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
    const { database } = ok(await browser.post("/api/databases", { workspaceId: workspace, parentId: null, title: "Mixed media" }));
    const rows = "/api/databases/" + database.id + "/rows";
    const book = ok(await browser.post(rows, { pageType: "notebook", title: "Notebook" })).row;
    const board = ok(await browser.post(rows, { pageType: "whiteboard", title: "Whiteboard" })).row;
    const doc = ok(await browser.post(rows, { title: "Document" })).row;
    const { file, attachment, document } = await embed(browser, doc.id);
    await writeContent(instance.app.collab, instance.app.db, doc.id, document("Ordinary row"));
    const pdf = await seedPdf(instance, workspace, database.id);
    const inkId = randomUUID();
    ok(await browser.put(`/api/attachments/${pdf.fileId}/annotations/${inkId}`, { kind: "ink", color: "red", anchor: pdf.anchor }));
    ok(await browser.put("/api/favorites/" + book.id, {}));

    expect(await engine.sync()).toEqual({ phase: "idle" });
    const sent = requests.length;
    const clean = f.queue.openReader(book.id);
    await f.queue.settled();
    expect(requests).toHaveLength(sent);
    expect(ranges).toEqual([]);
    clean.close();
    await f.queue.pin({ kind: "page", id: book.id }, true);
    await f.queue.settled();
    expect(f.queue.getStatuses().get(book.id)).toBe("ready");
    expect(f.queue.getStatuses().get(board.id)).toBeUndefined();
    const pulls = (part) => requests.filter(({ pathname }) => pathname.includes(part));
    expect(pulls("/database/").map(({ searchParams }) => searchParams.get("rowId"))).toEqual([book.id]);
    expect(pulls("/surfaces/").every(({ pathname }) => pathname.includes(book.id))).toBe(true);
    const bookReads = pulls("/surfaces/").length;
    expect(bookReads).toBeGreaterThan(0);

    await f.queue.pin({ kind: "page", id: database.id }, true);
    await f.queue.settled();
    expect(pulls("/database/").map(({ searchParams }) => searchParams.get("rowId"))).toEqual([book.id, null]);
    expect(pulls("/surfaces/").filter(({ pathname }) => pathname.includes(book.id))).toHaveLength(bookReads);
    expect(pulls("/annotations")).toHaveLength(1);
    expect(await f.replica.read("SELECT page_id,completed_at,bytes FROM download_pages")).toHaveLength(5);
    const before = f.queue.getSnapshot();
    const expected = [database.id, book.id, board.id, doc.id, pdf.pageId];
    for (const id of expected) {
      expect(before.pages.get(id)?.copy).toMatchObject({ readiness: { status: "ready" }, updatedAt: expect.any(Number) });
      expect(before.pages.get(id).copy.used).toBeGreaterThan(0);
    }
    const [{ total }] = await f.replica.read(`SELECT
      (SELECT sum(bytes) FROM download_pages) +
      (SELECT sum(bytes + length(CAST(state AS BLOB))) FROM database_selections WHERE row_scope IS NOT NULL AND download_owned = 1 AND viewed_order = 0) +
      (SELECT sum(size) FROM (SELECT DISTINCT hash, size FROM download_assets WHERE verified = 1)) AS total`);
    expect(before.account.used).toBe(total);

    const kept = await storedDocument(f.replica, doc.id);
    expect(kept).toHaveLength(1);
    const sentBeforeRestart = requests.length;
    const rangedBeforeRestart = ranges.length;
    const queue = await restartOffline();
    const { replica } = current();
    const offline = vi.fn(() => { throw new Error("offline fixture read"); });
    for (const [row, kind] of [[book, "sheet"], [board, "board"]]) {
      const reader = new SurfaceInkSync(replica, row.id, { manifest: offline, items: offline, ops: offline });
      await reader.load();
      expect(reader.getSnapshot()).toMatchObject({ scopes: [{ kind }], pending: 0, failed: 0 });
    }
    const reader = new FileInkSync(replica, pdf.pageId, { read: offline, write: offline });
    await reader.load();
    expect(reader.getSnapshot()).toMatchObject({ file: { id: pdf.fileId, sha256: pdf.sha256 }, items: [{ id: inkId }], pending: 0 });
    expect(await readFile(await queue.readAsset(pdf.pageId, pdf.fileId, pdf.sha256))).toEqual(pdf.pdf);
    for (const id of expected) expect(queue.getSnapshot().pages.get(id)?.copy).toEqual(before.pages.get(id)?.copy);
    expect(queue.getSnapshot().account.used).toBe(total);
    expect(offline).not.toHaveBeenCalled();
    await checkColdDocument({
      queue, id: doc.id, attachment, file, text: "Ordinary row", policy, replica, kept, reconnect,
      checkOffline: () => { expect(requests).toHaveLength(sentBeforeRestart); expect(ranges).toHaveLength(rangedBeforeRestart); },
    });
  }, { policy });
}, 90_000);

async function withPdf(run) {
  const local = await startConnectionServers();
  const root = await mkdtemp(join(tmpdir(), "nibloft-pdf-"));
  let f;
  try {
    const instance = local.instances[0];
    const browser = new Client(instance.app);
    browser.cookie = instance.cookie;
    const workspaceId = await browser.personalWorkspace();
    const { pageId, fileId, pdf, sha256, anchor } = await seedPdf(instance, workspaceId);
    const session = await connect(local, instance);
    const { client, identity, requests, ranges } = session;
    const open = async () => {
      const current = await fixture(root, { at: Date.now() });
      Object.assign(current.wire, downloadWire(client, identity, [pdfDownloader(current.replica, client, identity)]));
      return current;
    };
    f = await open();
    const engine = SyncEngine.open(f.replica, {
      transport: connectionTransport(client, identity),
      digest: async (text) => Buffer.from(hash(Buffer.from(text)), "hex"),
      randomBytes,
    });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await f.queue.settled();
    expect(ranges).toEqual([]);
    requests.length = 0;

    const restart = async () => {
      await f.close();
      f = await open();
      f.network("offline");
      await f.queue.settled();
      return f;
    };
    await run({ ...session, local, f, restart, browser, pageId, workspaceId, fileId, pdf, sha256, anchor });
  } finally {
    await f?.close();
    await local.close();
    await removeTestTempDir(root);
  }
}

it.each(["page", "space"])(
  "opens a never-viewed PDF and its ink offline after a %s pin and a cold restart",
  (kind) =>
    withPdf(async ({ f, restart, browser, pageId, workspaceId, fileId, pdf, sha256, anchor, requests, interruptAnnotations }) => {
      const id = randomUUID();
      const result = await browser.put(`/api/attachments/${fileId}/annotations/${id}`, { kind: "ink", color: "red", anchor });
      expect(result.statusCode, result.body).toBe(200);
      await f.queue.pin({ kind, id: kind === "page" ? pageId : workspaceId }, true);
      await f.queue.settled();
      expect(await readFile(await f.queue.readAsset(pageId, fileId))).toEqual(pdf);
      const count = requests.length;
      f = await restart();
      const pane = f.queue.openReader(pageId);
      await f.queue.settled();
      const reader = new FileInkSync(f.replica, pageId, {});
      await reader.load();
      const snapshot = reader.getSnapshot();
      const path = snapshot.file && (await f.queue.readAsset(pageId, snapshot.file.id, snapshot.file.sha256));
      expect(path).toBeTruthy();
      expect(await readFile(path)).toEqual(pdf);
      expect(snapshot).toEqual({ file: { id: fileId, sha256 }, items: [{ id, color: "red", anchor }], pending: 0, failed: 0 });
      expect(f.queue.getSnapshot().pages.get(pageId).readiness).toEqual({ status: "ready" });
      expect(requests).toHaveLength(count);
      expect(requests.filter(({ pathname }) => pathname.includes("/annotations")).map(({ method, pathname }) => [method, pathname])).toEqual([["GET", "/api/mobile/v1/annotations"]]);
      pane.close();
      if (kind === "page") {
        // The client retries GETs internally. Exercise its final dispatch
        // check after a 503, even if the async guard itself succeeded.
        interruptAnnotations();
        const [{ incarnation }] = await f.replica.read("SELECT incarnation FROM file_ink_reads WHERE page_id = ?", [pageId]);
        const attempts = () => requests.filter(({ pathname }) => pathname.endsWith("/annotations")).length;
        const beforeSend = Object.assign(() => {}, {
          checkAtDispatch: () => {
            if (attempts() > 1) throw new Error("deselected");
          },
        });
        await expect(f.wire.bodies.get("file").fetch({ pageId, generation: incarnation, signal: new AbortController().signal, beforeSend })).rejects.toThrow(
          "deselected",
        );
        expect(attempts()).toBe(2);
      }
    }),
  90000,
);

it.each(["erase", "stroke"])(
  "syncs one late PDF %s after closing an unpinned Load and restarting offline",
  (kind) =>
    withPdf(async ({ f, restart, client, identity, browser, pageId, fileId, pdf, anchor, sha256, requests }) => {
      const base = { id: randomUUID(), color: "red", anchor };
      const added = { ...base, id: randomUUID(), color: "blue" };
      const result = await browser.put(`/api/attachments/${fileId}/annotations/${base.id}`, { kind: "ink", color: "red", anchor });
      expect(result.statusCode).toBe(200);
      const pane = f.queue.openReader(pageId);
      pane.load();
      await f.queue.settled();
      const [{ incarnation }] = await f.replica.read("SELECT incarnation FROM file_ink_reads WHERE page_id = ?", [pageId]);
      const api = inkTransports(client, identity, async () => incarnation).annotations;
      const engine = new FileInkSync(f.replica, pageId, api);
      await engine.load();
      expect(engine.view()).toEqual([base]);
      expect(await f.queue.readAsset(pageId, fileId, sha256)).toBeTruthy();
      const channel = newInkChannel();
      const writes = [];
      const unmount = registerInkChannel(channel, ({ edits }) => writes.push(engine.commit(edits)), undefined, engine.retainCanvas);
      f.network("offline");
      const before = requests.length;
      pane.close();
      unmount();
      await f.queue.settled();
      const edits = kind === "erase" ? [{ replace: base.id, base, items: [] }] : [{ items: [added] }];
      const json = JSON.stringify({ id: randomUUID(), kind, endedAtMs: 1, scripted: false, edits });
      expect(deliverDetached(channel, json)).toBe(true);
      expect(deliverDetached(channel, json)).toBe(true);
      expect(writes).toHaveLength(1);
      await Promise.all(writes);
      f = await restart();
      const cold = new FileInkSync(f.replica, pageId, api);
      await cold.load();
      const expected = kind === "erase" ? [] : [base, added];
      expect(cold.getSnapshot()).toEqual({ file: null, items: [], pending: 0, failed: 0 });
      expect(await f.replica.read("SELECT id FROM file_ink_commands")).toHaveLength(1);
      expect(await readFile(await f.queue.readAsset(pageId, fileId, sha256))).toEqual(pdf);
      expect(requests).toHaveLength(before);
      f.network("online");
      await SyncEngine.open(f.replica, {
        transport: connectionTransport(client, identity),
        digest: async (text) => Buffer.from(hash(Buffer.from(text)), "hex"),
        randomBytes,
      }).refreshSpaceCatalog(true);
      const authorized = new FileInkSync(f.replica, pageId, api);
      await authorized.sync();
      await f.queue.settled();
      expect(authorized.getSnapshot()).toMatchObject({ pending: 0, failed: 0, items: expected });
      expect(await f.replica.read("SELECT * FROM file_ink_commands")).toEqual([]);
      expect(await f.replica.read("SELECT * FROM download_pages WHERE page_id = ?", [pageId])).toEqual([]);
      f = await restart();
      f.network("online");
      await f.queue.pin({ kind: "page", id: pageId }, true);
      await f.queue.settled();
      const reopened = new FileInkSync(f.replica, pageId, api);
      await reopened.load();
      expect(reopened.view()).toHaveLength(expected.length);
      expect(reopened.view()).toEqual(expect.arrayContaining(expected));
      expect(await readFile(await f.queue.readAsset(pageId, fileId, sha256))).toEqual(pdf);
      expect(requests.filter(({ pathname }) => pathname.endsWith("/annotations/batch")).map(({ method, pathname }) => [method, pathname])).toEqual([["POST", "/api/mobile/v1/annotations/batch"]]);
    }),
  90000,
);

it.each(["create", "change", "delete"])(
  "retains a foreground %s acknowledgement across offline removal and restart",
  (type) =>
    withPdf(async ({ f, restart, client, identity, browser, pageId, fileId, anchor, sha256, requests }) => {
      const id = randomUUID();
      const item = { id, color: "red", anchor };
      if (type !== "create") {
        const result = await browser.put(`/api/attachments/${fileId}/annotations/${id}`, { kind: "ink", color: "red", anchor });
        expect(result.statusCode).toBe(200);
      }
      const pin = { kind: "page", id: pageId };
      await f.queue.pin(pin, true);
      await f.queue.settled();
      const pane = f.queue.openReader(pageId);
      const [base] = await f.replica.read("SELECT * FROM file_ink_reads WHERE page_id = ?", [pageId]);
      const reader = new FileInkSync(f.replica, pageId, inkTransports(client, identity, async () => base.incarnation).annotations);
      await reader.load();
      // Hold an actual pre-edit full response. The POST receipt changes the
      // confirmed rows without advancing the read cursor.
      const api = inkTransports(client, identity, async () => base.incarnation).annotations;
      const stale = await api.read(pageId, base.incarnation, {});
      const delayed = new FileInkSync(f.replica, pageId, {
        ...api,
        async read() {
          await reader.sync();
          return stale;
        },
      });
      await delayed.load();
      const items = type === "delete" ? [] : [{ ...item, color: "blue" }];
      await reader.commit([{ ...(type === "create" ? {} : { replace: id, base: item }), items }]);
      await delayed.pull();
      expect(reader.getSnapshot()).toEqual({ file: { id: fileId, sha256 }, items, pending: 0, failed: 0 });
      expect(delayed.getSnapshot()).toEqual(reader.getSnapshot());
      expect(await f.replica.read("SELECT * FROM file_ink_reads WHERE page_id = ?", [pageId])).toEqual([base]);
      expect(requests.filter(({ pathname }) => pathname.endsWith("/annotations/batch")).map(({ method, pathname }) => [method, pathname])).toEqual([["POST", "/api/mobile/v1/annotations/batch"]]);
      const acknowledged = reader.getSnapshot();
      f.network("offline");
      await f.queue.pin(pin, false);
      pane.close();
      await f.queue.settled();
      expect(await f.replica.read("SELECT * FROM download_pages WHERE page_id = ?", [pageId])).toEqual([]);
      f = await restart();
      const cold = new FileInkSync(f.replica, pageId, {});
      await cold.load();
      expect(cold.getSnapshot()).toEqual(acknowledged);
    }),
  90000,
);

it.each(["change", "delete"])(
  "catches up a %s between frozen full responses before offline restart",
  (action) =>
    withPdf(async ({ f, restart, local, browser, pageId, fileId, anchor, requests }) => {
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      const path = (id) => `/api/attachments/${fileId}/annotations/${id}`;
      const large = { ...anchor, native: { format: "pencilkit", data: "A".repeat(1500000) } };
      for (const id of ids) {
        const result = await browser.put(path(id), { kind: "ink", color: "red", anchor: large });
        expect(result.statusCode, result.body).toBe(200);
      }
      const transport = local.transport;
      const queries = [];
      local.transport = async (input) => {
        const url = new URL(input.url);
        if (url.pathname.endsWith("/annotations")) {
          const query = url.searchParams;
          queries.push(query.has("next") ? "next" : query.has("since") ? "since" : "first");
          if (queries.length === 2) {
            const edit = action === "change" ? await browser.patch(path(ids[2]), { color: "blue" }) : await browser.delete(path(ids[0]));
            expect(edit.statusCode).toBe(200);
          }
        }
        return transport(input);
      };
      await f.queue.pin({ kind: "page", id: pageId }, true);
      await f.queue.settled();
      expect(f.queue.getSnapshot().pages.get(pageId).readiness).toEqual({ status: "ready" });
      f = await restart();
      const reader = new FileInkSync(f.replica, pageId, {});
      await reader.load();
      const expected =
        action === "change"
          ? [
              [ids[0], "red"],
              [ids[1], "red"],
              [ids[2], "blue"],
            ]
          : [
              [ids[1], "red"],
              [ids[2], "red"],
            ];
      expect(
        reader
          .getSnapshot()
          .items.map(({ id, color }) => [id, color])
          .sort(),
      ).toEqual(expected.sort());
      expect(f.queue.getSnapshot().pages.get(pageId).readiness).toEqual({ status: "ready" });
      expect(queries).toEqual(["first", "next", "since", "since"]);
      expect(requests.every(({ method }) => method === "GET")).toBe(true);
    }),
  90000,
);

it(
  "downloads the original in one Load when the foreground commits an identical GET first",
  () =>
    withPdf(async ({ f, local, client, identity, browser, pageId, fileId, anchor, pdf, sha256, requests }) => {
      const id = randomUUID();
      const result = await browser.put(`/api/attachments/${fileId}/annotations/${id}`, { kind: "ink", color: "red", anchor });
      expect(result.statusCode).toBe(200);
      const [{ generation }] = await f.replica.read("SELECT watermark->>'incarnation' AS generation FROM sync_catalog");
      const reader = new FileInkSync(f.replica, pageId, inkTransports(client, identity, async () => generation).annotations);
      const failed = vi.fn();
      const pane = f.queue.openReader(pageId, failed);
      const transport = local.transport;
      local.transport = async (input) => {
        const response = await transport(input);
        if (new URL(input.url).pathname.endsWith("/annotations")) {
          local.transport = transport;
          await reader.sync();
        }
        return response;
      };
      pane.load();
      await f.queue.settled();
      expect(failed).not.toHaveBeenCalled();
      expect(requests.filter(({ pathname }) => pathname.includes("/annotations")).map(({ method }) => method)).toEqual(["GET", "GET"]);
      expect(reader.getSnapshot().items).toEqual([{ id, color: "red", anchor }]);
      expect(f.queue.getSnapshot().pages.get(pageId).readiness).toEqual({ status: "ready" });
      expect(await readFile(await f.queue.readAsset(pageId, fileId, sha256))).toEqual(pdf);
      pane.close();
    }),
  90000,
);
