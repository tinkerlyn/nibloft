import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it as test, vi } from "vitest";

const it = (name, fn) => test(name, fn, 30_000);
import { attachments, filePageBodies, pages } from "../../../server/src/db/schema.ts";
import { fileStore } from "../../../server/src/files.ts";
import { mobileGeneration } from "../../../server/src/mobile/commands/generation.ts";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { ReplicaManager } from "../../src/storage/manager";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { SurfaceInkSync, SurfaceUnavailable, strokeItems } from "../../src/ink/sync/surface";
import { inkTransports } from "../../src/ink/sync/transport";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

// A real packed stroke from the shared fixtures, the bytes the web would draw.
const surfaces = JSON.parse(readFileSync(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
const strokeData = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;
const samplePdf = readFileSync(new URL("../../modules/study-ink/ios/Resources/Sample.pdf", import.meta.url));

async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  let offline = false;
  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  const deps = {
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => {
        tokens.set(key, structuredClone(value));
      },
      remove: async (key) => {
        tokens.delete(key);
      },
    },
    transport: async (request) => {
      if (offline && request.url.includes("/api/mobile/v1/")) throw new ConnectionError("offline", { delivery: "unsent" });
      return local.transport(request);
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "ink-integration" }),
  };
  const client = new ConnectionClient(deps);
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  const root = await mkdtemp(join(tmpdir(), "nibloft-ink-sync-"));
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  manager.registerUnsentWork(pendingSurfaceInk);
  manager.registerUnsentWork(pendingFileInk);
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  let replica = await manager.open(replicaIdentity);
  cleanup.push(() => replica.close());
  const db = instance.app.db;
  const transports = inkTransports(client, identity, async () => mobileGeneration(db));
  const ok = (response, status = 200) => {
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const workspaceId = (await browser.get("/api/workspaces")).json().workspaces.find((w) => w.kind === "personal").id;
  return {
    browser,
    db,
    instance,
    workspaceId,
    transports,
    ok,
    get replica() {
      return replica;
    },
    setOffline(value) {
      offline = value;
    },
    /** Close and reopen the replica, as after a force quit. */
    async relaunch() {
      await replica.close();
      replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(replicaIdentity);
      cleanup.push(() => replica.close());
      return replica;
    },
  };
}

const stroke = (dx = 0) => ({ id: randomUUID(), payload: { data: strokeData, transform: [1, 0, 0, 1, 100 + dx, 200] } });

it("journals iPad strokes offline, survives a relaunch, and exchanges strokes and erasures with the web", async () => {
  const f = await fixture();
  const pageId = f.ok(await f.browser.post("/api/pages", { workspaceId: f.workspaceId, pageType: "notebook", title: "Lecture" })).page.id;

  // First open online: the manifest and the (empty) ruled A4 sheet arrive.
  let sync = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
  await sync.sync();
  const [sheet] = sync.scopes();
  expect(sheet).toMatchObject({ kind: "sheet", height: 1414.2, paper: { kind: "ruled" } });
  const sheetId = sheet.id;

  // Offline: two gestures are durable before any request, and visible locally.
  f.setOffline(true);
  const first = stroke();
  const second = stroke(40);
  await sync.commit(sheetId, [{ items: [first] }]);
  await sync.commit(sheetId, [{ items: [second] }]);
  await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  expect(strokeItems(sync.getSnapshot().items, sheetId).map(({ id }) => id)).toEqual([first.id, second.id]);

  // Force quit: a fresh process reads the same journal and view from SQLite.
  sync = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  await sync.load();
  expect(sync.getSnapshot().pending).toBe(2);
  expect(strokeItems(sync.getSnapshot().items, sheetId).map(({ id }) => id)).toEqual([first.id, second.id]);

  // Reconnect: both reach the server in order; the web reads them.
  f.setOffline(false);
  await sync.sync();
  expect(sync.getSnapshot().pending).toBe(0);
  const web = async () => f.ok(await f.browser.get(`/api/pages/${pageId}/surface/scopes/${sheetId}/items`)).items;
  expect((await web()).map((item) => [item.id, item.payload.data])).toEqual([
    [first.id, strokeData],
    [second.id, strokeData],
  ]);

  // The web draws a stroke and erases the iPad's first one.
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  const fromWeb = randomUUID();
  const order = (await web()).at(-1).order + "V";
  const applied = f.ok(
    await f.browser.post(`/api/pages/${pageId}/surface/ops`, {
      operations: [
        {
          opId: randomUUID(),
          incarnation: manifest.epoch.incarnation,
          generation: manifest.epoch.generation,
          baseSeq: manifest.seq,
          mutations: [
            { op: "create", item: { id: fromWeb, scopeId: sheetId, type: "stroke", order, payload: { data: strokeData } } },
            { op: "delete", id: first.id, baseRev: 1 },
          ],
        },
      ],
    }),
  );
  expect(applied.results[0].outcome).toBe("applied");

  // The iPad pulls: the web's stroke appears and the erased one is gone, with no outbound edit.
  await sync.sync();
  expect(strokeItems(sync.getSnapshot().items, sheetId).map(({ id }) => id)).toEqual([second.id, fromWeb]);
  expect(sync.getSnapshot().pending).toBe(0);

  // A partial erase on the iPad: delete the web stroke and insert two pieces in its place, atomically.
  const pieces = [stroke(1), stroke(2)];
  await sync.commit(sheetId, [{ replace: fromWeb, items: pieces }]);
  await sync.sync();
  expect((await web()).map((item) => item.id)).toEqual([second.id, ...pieces.map(({ id }) => id)]);
});

it("drops an iPad erase that lost to a web erase of the same stroke", async () => {
  const f = await fixture();
  const pageId = f.ok(await f.browser.post("/api/pages", { workspaceId: f.workspaceId, pageType: "whiteboard", title: "Board" })).page.id;
  const sync = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
  await sync.sync();
  const board = sync.scopes()[0];
  expect(board.kind).toBe("board");
  const target = stroke(-500);
  await sync.commit(board.id, [{ items: [target] }]);
  await sync.sync();
  f.setOffline(true);
  await sync.commit(board.id, [{ replace: target.id, items: [stroke(3)] }]);
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  f.ok(
    await f.browser.post(`/api/pages/${pageId}/surface/ops`, {
      operations: [{ opId: randomUUID(), ...manifest.epoch, baseSeq: manifest.seq, mutations: [{ op: "delete", id: target.id, baseRev: 1 }] }],
    }),
  );
  f.setOffline(false);
  await sync.sync();
  const snapshot = sync.getSnapshot();
  expect(snapshot.failed).toBe(1);
  expect(snapshot.pending).toBe(0);
  expect(strokeItems(snapshot.items, board.id)).toEqual([]);
});

it("syncs File ink annotations both ways through the mobile annotation API", async () => {
  const f = await fixture();
  const pageId = randomUUID();
  const fileId = randomUUID();
  const sha256 = createHash("sha256").update(samplePdf).digest("hex");
  await fileStore(f.instance.app.config.dataDir).putBuffer(fileId, samplePdf, "application/pdf");
  f.db.insert(pages).values({ id: pageId, workspaceId: f.workspaceId, parentId: null, pageType: "file", kind: "page", title: "Slides" }).run();
  f.db.insert(attachments).values({ id: fileId, sha256, pageId, filename: "Slides.pdf", mimeType: "application/pdf", size: samplePdf.length }).run();
  f.db.insert(filePageBodies).values({ pageId, attachmentId: fileId }).run();

  const sync = new FileInkSync(f.replica, pageId, f.transports.annotations);
  await sync.sync();
  expect(sync.getSnapshot().file).toEqual({ id: fileId, sha256 });

  const anchor = {
    v: 1,
    pages: [{ page: 1 }],
    strokes: [
      {
        tool: "pen",
        color: "#2563eb",
        width: 0.004,
        points: [
          [0.2, 0.3, 0.5, 0],
          [0.4, 0.35, 0.6, 16],
        ],
      },
    ],
  };
  const mine = { id: randomUUID(), color: "blue", anchor };
  f.setOffline(true);
  await sync.commit([{ items: [mine] }]);
  expect(sync.getSnapshot().items.map(({ id }) => id)).toEqual([mine.id]);
  f.setOffline(false);
  await sync.sync();
  expect(sync.getSnapshot().pending).toBe(0);
  const web = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`));
  expect(web.annotations.map((a) => [a.id, a.kind, a.anchor.strokes[0].width])).toEqual([[mine.id, "ink", 0.004]]);

  // The web adds ink on another page; the iPad sees it on the next pull.
  const theirs = randomUUID();
  f.ok(await f.browser.put(`/api/attachments/${fileId}/annotations/${theirs}`, { kind: "ink", color: "red", anchor: { ...anchor, pages: [{ page: 2 }] } }));
  await sync.sync();
  expect(
    sync
      .getSnapshot()
      .items.map(({ id }) => id)
      .sort(),
  ).toEqual([mine.id, theirs].sort());

  // The iPad erases the web's annotation.
  await sync.commit([{ replace: theirs, items: [] }]);
  await sync.sync();
  const after = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`));
  expect(after.annotations.map((a) => a.id)).toEqual([mine.id]);
});
