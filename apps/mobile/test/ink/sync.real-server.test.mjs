import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it as test, vi } from "vitest";

const it = (name, fn) => test(name, fn, 30_000);
import { attachments, filePageBodies, pages } from "../../../server/src/db/schema.ts";
import { fileStore } from "../../../server/src/files.ts";
import { mobileGeneration } from "../../../server/src/mobile/commands/generation.ts";
import { insertUser } from "../../../server/src/users.ts";
import { createSession } from "../../../server/src/auth/sessions.ts";
import { connectionTransport } from "../../src/sync/wire";
import { DatabaseReplica } from "../../src/database/model/replica";
import { databaseTransport } from "../../src/database/model/wire";
import { SyncEngine } from "../../src/sync/engine";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { fileRetryMigration } from "../../src/file/migration";
import { replicaMigrations } from "../../src/storage/migrations";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import * as connectionErrors from "../../src/connection/errors";
import { ReplicaManager } from "../../src/storage/manager";
import * as replicaTransaction from "../../src/storage/transaction";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { SurfaceInkSync, SurfaceUnavailable, strokeItems } from "../../src/ink/sync/surface";
import { patchPolicy } from "../../../server/src/policy.ts";
import * as filePolicies from "../../src/policy/file-access";
import { checkStorageRetry } from "../../src/policy/member-storage";
import { inkTransports } from "../../src/ink/sync/transport";
import { replaceCatalog } from "../../src/sync/catalog";
import { page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { compileFilePane, filePane } from "./file-pane";
import { hasSwift } from "./swift";

const { ConnectionError } = connectionErrors;

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

// A real packed stroke from the shared fixtures, the bytes the web would draw.
const surfaces = JSON.parse(readFileSync(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
const strokeData = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;
const samplePdf = readFileSync(new URL("../../modules/study-ink/ios/Resources/Sample.pdf", import.meta.url));

async function fixture(driver = nodeSql) {
  // Runtime tests reset modules. Load the app and its lazy mobile routes
  // together so a database denial uses the same server error class.
  const { startConnectionServers } = await import("../connection/real-server.mjs");
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  let offline = false;
  /** The path of every request the iPad sent. */
  const sent = [];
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
      sent.push(new URL(request.url).pathname);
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
  const signIn = async () => {
    const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    return client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  };
  const identity = await signIn();
  const root = await mkdtemp(join(tmpdir(), "nibloft-ink-sync-"));
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(driver, nodeFiles(root));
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
  const workspaceId = (await browser.get("/api/workspaces")).json().workspaces.find((w) => w.role === "owner").id;
  return {
    browser,
    client,
    identity,
    signIn,
    manager,
    replicaIdentity,
    db,
    instance,
    workspaceId,
    transports,
    sent,
    ok,
    get replica() {
      return replica;
    },
    grant(id, pageType) {
      return replaceCatalog(
        replica,
        "session",
        { incarnation: mobileGeneration(db), seq: "1", frameCount: 2, proof: "x".repeat(43) },
        [
          { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
          { ...page(id, workspaceId), pageType },
        ],
        Date.now(),
      );
    },
    setOffline(value) {
      offline = value;
    },
    /** Close and reopen the replica, as after a force quit. */
    async relaunch() {
      await replica.close();
      replica = await manager.open(replicaIdentity);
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
  await f.grant(pageId, "notebook");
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
  await f.grant(pageId, "whiteboard");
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

async function pdfPage(f, parentId = null) {
  const pageId = randomUUID();
  const fileId = randomUUID();
  const sha256 = createHash("sha256").update(samplePdf).digest("hex");
  await fileStore(f.instance.app.config.dataDir).putBuffer(fileId, samplePdf, "application/pdf");
  f.db
    .insert(pages)
    .values({ id: pageId, workspaceId: f.workspaceId, parentId, pageType: "file", kind: parentId ? "row" : "page", title: "Slides" })
    .run();
  f.db.insert(attachments).values({ id: fileId, sha256, pageId, filename: "Slides.pdf", mimeType: "application/pdf", size: samplePdf.length }).run();
  f.db.insert(filePageBodies).values({ pageId, attachmentId: fileId }).run();

  return { pageId, fileId, sha256 };
}

function fileStroke() {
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
  return { id: randomUUID(), color: "blue", anchor };
}

it("syncs File ink annotations both ways through the mobile annotation API", async () => {
  const f = await fixture();
  const { pageId, fileId, sha256 } = await pdfPage(f);
  await f.grant(pageId, "file");
  const sync = new FileInkSync(f.replica, pageId, f.transports.annotations);
  await sync.sync();
  expect(sync.getSnapshot().file).toEqual({ id: fileId, sha256 });

  const mine = fileStroke();
  const { anchor } = mine;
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

  // Two panes change the same annotation before receiving updates: an erase, and a change that is not an erase of
  // whole strokes. Only the erase may reach the server, including when the app closes with the command still queued.
  // (Two erases of different strokes both hold: "two iPad panes erasing one PDF annotation" below.)
  const second = { ...anchor.strokes[0], width: 0.006 };
  const pair = { ...mine, anchor: { ...anchor, strokes: [...anchor.strokes, second] } };
  await sync.commit([{ replace: mine.id, base: mine, items: [pair] }]);
  await sync.sync();
  const survivor = { ...mine, anchor: { ...anchor, strokes: [second] } };
  f.setOffline(true);
  await sync.commit([{ replace: mine.id, base: pair, items: [survivor] }]);
  await expect(sync.commit([{ replace: mine.id, base: pair, items: [{ ...pair, color: "red" }] }])).rejects.toThrow("Ink changed while erasing");
  const reopened = new FileInkSync(await f.relaunch(), pageId, f.transports.annotations);
  await reopened.load();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 1, failed: 0 });
  f.setOffline(false);
  await reopened.sync();

  // The iPad erases the web's annotation.
  await reopened.commit([{ replace: theirs, base: reopened.getSnapshot().items.find((item) => item.id === theirs), items: [] }]);
  await reopened.sync();
  const after = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`));
  expect(after.annotations.map((a) => a.id)).toEqual([mine.id]);
  expect(after.annotations[0].anchor).toEqual(survivor.anchor);
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
});

// Archive issue 389: one PDF page open in both iPad panes. Each pane erases a different stroke of the same annotation
// before the other pane's erase reaches it. The panes are the native module's own Swift view model (FilePane.swift).
describe.skipIf(!hasSwift())("two iPad panes erasing one PDF annotation", () => {
  let binary;
  beforeAll(() => {
    const dir = makeTestTempDir("ink-file-panes-server-");
    afterAll(() => removeTestTempDir(dir));
    binary = compileFilePane(dir);
  }, 180_000);

  const line = (x) => ({
    tool: "pen",
    color: "#2563eb",
    width: 0.004,
    points: [
      [x, 0.3, 0.5, 0],
      [x, 0.6, 0.6, 16],
    ],
  });
  const [A, B, C] = [line(0.1), line(0.2), line(0.3)];

  async function open(f, strokes) {
    const { pageId, fileId } = await pdfPage(f);
    await f.grant(pageId, "file");
    const id = randomUUID();
    f.ok(await f.browser.put(`/api/attachments/${fileId}/annotations/${id}`, { kind: "ink", color: "blue", anchor: { v: 1, pages: [{ page: 1 }], strokes } }));
    const engine = new FileInkSync(f.replica, pageId, f.transports.annotations);
    await engine.sync();
    const left = await filePane(binary, engine, cleanup);
    const right = await filePane(binary, engine, cleanup);
    const web = async () => f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations.map((a) => [a.id, a.anchor.strokes]);
    const strokesOf = (items) => items.map((item) => [item.id, item.anchor.strokes]);
    return { engine, left, right, id, pageId, web, strokesOf };
  }

  it("keeps both erases on the iPad, on the server and on the web", async () => {
    const f = await fixture();
    const { engine, left, right, id, pageId, web, strokesOf } = await open(f, [A, B, C]);
    expect(strokesOf((await right.deliver()).items)).toEqual([[id, [A, B, C]]]);

    expect((await left.erase(0)).errors).toEqual([]);
    // The right pane has not received the left erase yet.
    expect((await right.erase(1)).errors).toEqual([]);
    for (const pane of [left, right]) {
      const view = await pane.deliver();
      expect(view.errors).toEqual([]);
      expect(strokesOf(view.items)).toEqual([[id, [C]]]);
    }
    expect(strokesOf(engine.getSnapshot().items)).toEqual([[id, [C]]]);
    await engine.sync();
    expect(engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    expect(await web()).toEqual([[id, [C]]]);

    const reopened = new FileInkSync(await f.relaunch(), pageId, f.transports.annotations);
    await reopened.sync();
    expect(strokesOf(reopened.getSnapshot().items)).toEqual([[id, [C]]]);
    expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  });

  it("refuses an erase that repeats a stroke the other pane erased, so its undo cannot bring that stroke back", async () => {
    const f = await fixture();
    const { engine, left, right, id, web, strokesOf } = await open(f, [A, B, C]);
    expect((await left.erase(0)).errors).toEqual([]);
    // The right pane still shows A and erases A and B in one gesture.
    expect((await right.erase(0, 1)).errors).toEqual(["Ink changed while erasing. Retry on the latest drawing."]);
    for (const pane of [left, right]) expect(strokesOf((await pane.deliver()).items)).toEqual([[id, [B, C]]]);
    const undo = await right.run("undo");
    expect(undo.commits).toEqual([]);
    expect(strokesOf((await left.deliver()).items)).toEqual([[id, [B, C]]]);
    await engine.sync();
    expect(engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    expect(strokesOf(engine.getSnapshot().items)).toEqual([[id, [B, C]]]);
    expect(await web()).toEqual([[id, [B, C]]]);
  });

  it("deletes the annotation when the erases leave nothing, also when the update waits on a busy canvas and the app closes offline", async () => {
    const f = await fixture();
    const { engine, left, right, id, pageId, web, strokesOf } = await open(f, [A, B]);
    f.setOffline(true);
    expect((await left.erase(0)).errors).toEqual([]);
    // The left erase reaches the right pane while its canvas is busy: the update waits for the touch to end.
    await right.run("touch");
    expect(strokesOf((await right.deliver()).items)).toEqual([[id, [A, B]]]);
    expect((await right.erase(1)).errors).toEqual([]);
    await right.run("cancel");
    for (const pane of [left, right]) {
      const view = await pane.deliver();
      expect(view.errors).toEqual([]);
      expect(view.items).toEqual([]);
    }
    expect(engine.getSnapshot()).toMatchObject({ items: [], pending: 2, failed: 0 });

    const reopened = new FileInkSync(await f.relaunch(), pageId, f.transports.annotations);
    await reopened.load();
    expect(reopened.getSnapshot()).toMatchObject({ items: [], pending: 2, failed: 0 });
    f.setOffline(false);
    await reopened.sync();
    expect(reopened.getSnapshot()).toMatchObject({ items: [], pending: 0, failed: 0 });
    expect(await web()).toEqual([]);
  });
});

async function canvases(f, browser = f.browser, workspaceId = f.workspaceId, databaseId) {
  const ids = [];
  for (const pageType of ["notebook", "whiteboard"]) {
    const target = databaseId
      ? f.ok(await browser.post("/api/databases/" + databaseId + "/rows", { pageType, title: pageType })).row
      : f.ok(await browser.post("/api/pages", { workspaceId, pageType, title: pageType })).page;
    ids.push(target.id);
  }
  const { pageId, fileId } = await pdfPage({ ...f, workspaceId }, databaseId);
  ids.push(pageId);
  const refresh = (replica = f.replica, list = ids, title = "Original") =>
    replaceCatalog(
      replica,
      "session",
      { incarnation: mobileGeneration(f.db), seq: "1", frameCount: list.length + 1, proof: "x".repeat(43) },
      [
        { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
        ...list.map((id) => ({ ...page(id, workspaceId), title, pageType: ["notebook", "whiteboard", "file"][ids.indexOf(id)] })),
      ],
      Date.now(),
    );
  const open = (replica = f.replica, transports = f.transports) => [
    new SurfaceInkSync(replica, ids[0], transports.surfaces),
    new SurfaceInkSync(replica, ids[1], transports.surfaces),
    new FileInkSync(replica, ids[2], transports.annotations),
  ];
  const draw = ([book, board, pdf]) => [
    book.commit(book.scopes()[0].id, [{ items: [stroke()] }]),
    board.commit(board.scopes()[0].id, [{ items: [stroke()] }]),
    pdf.commit([{ items: [fileStroke()] }]),
  ];
  return { ids, open, draw, refresh, fileId };
}
async function syncAll(readers) {
  for (const r of readers) await r.sync();
}
const rows = (replica) => Promise.all(["surface_ink_ops", "file_ink_commands"].map((t) => replica.read("SELECT * FROM " + t + " ORDER BY sequence")));
const stats = (readers) => readers.map((r) => [r.view().length, r.getSnapshot().pending, r.getSnapshot().failed]);

// Build 6 ended at version 30. Populate its tables with real journal rows and
// read responses, including the original frozen bytes. Copy only the columns
// build 6 had: later columns, such as a PDF command's base revision, are what
// the update itself has to fill in.
async function build6Replica(f, c) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-ink-upgrade-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const old = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, replicaMigrations.indexOf(fileRetryMigration) + 1)).open(f.replicaIdentity);
  try {
    await c.refresh(old);
    for (const table of ["surface_ink_heads", "surface_ink_cursors", "surface_ink_ops", "file_ink_reads", "file_ink_commands"]) {
      const data = await f.replica.read("SELECT * FROM " + table);
      const columns = (await old.read("SELECT name FROM pragma_table_info(?)", [table])).map((column) => column.name);
      await old.write(function* (tx) {
        for (const row of data) {
          const placeholders = columns.map(() => "?").join(",");
          yield* tx.run(
            { table },
            `INSERT INTO ${table} (${columns.join(",")}) VALUES (${placeholders})`,
            columns.map((column) => row[column]),
          );
        }
      });
    }
  } finally {
    await old.close();
  }
  await f.replica.close();
  const manager = new ReplicaManager(nodeSql, files);
  const upgraded = await manager.open(f.replicaIdentity);
  cleanup.push(() => upgraded.close());
  return { upgraded, manager };
}

for (const lost of [false, true])
  it("upgrades build 6 " + (lost ? "after lost responses" : "offline") + " without losing strokes or a new sheet", async () => {
    const f = await fixture();
    const c = await canvases(f);
    await c.refresh();
    const old = c.open();
    await syncAll(old);
    f.setOffline(true);
    await Promise.all(c.draw(old));
    const sheet = await old[0].addSheet();
    await old[0].commit(sheet, [{ items: [stroke()] }]);
    if (lost) {
      f.setOffline(false);
      for (const [obj, key] of [
        [f.transports.surfaces, "ops"],
        [f.transports.annotations, "write"],
      ]) {
        const real = obj[key];
        vi.spyOn(obj, key).mockImplementation(async (...args) => {
          await real(...args);
          throw new Error("lost");
        });
      }
      for (const r of old) await expect(r.sync()).rejects.toThrow("lost");
      vi.restoreAllMocks();
      f.setOffline(true);
    }
    const before = await rows(f.replica);
    const itemIds = (reader) =>
      reader
        .view()
        .map((item) => item.id)
        .sort();
    const expected = old.map(itemIds);
    const { upgraded, manager } = await build6Replica(f, c);
    const current = c.open(upgraded);
    await Promise.all(current.map((r) => r.load()));
    expect(await rows(upgraded)).toEqual(before);
    expect(current.map(itemIds)).toEqual(expected);
    expect(stats(current)).toEqual([
      [2, 3, 0],
      [1, 1, 0],
      [1, 1, 0],
    ]);
    expect(current[0].scopes()[1].id).toBe(sheet);
    const recovery = new AccountRecovery(manager, f.replicaIdentity, {});
    expect(await recovery.deletionCounts()).toMatchObject({ queued: 5, notSent: 0 });
    const operations = vi.spyOn(f.transports.surfaces, "ops");
    const commands = vi.spyOn(f.transports.annotations, "write");
    f.setOffline(false);
    await syncAll(current);
    await syncAll(current);
    expect(operations.mock.calls.flatMap(([, ops]) => ops.map((op) => op.opId))).toEqual(
      before[0].toSorted((a, b) => c.ids.indexOf(a.page_id) - c.ids.indexOf(b.page_id)).map((row) => row.op_id),
    );
    expect(commands.mock.calls.flatMap(([, , , batch]) => batch.map((cmd) => cmd.id))).toEqual(before[1].map((row) => row.id));
    expect(await rows(upgraded)).toEqual([[], []]);
    expect(stats(current)).toEqual([
      [2, 0, 0],
      [1, 0, 0],
      [1, 0, 0],
    ]);
    for (const r of current.slice(0, 2)) {
      const remote = [];
      for (const scope of r.scopes()) remote.push(...(await f.transports.surfaces.items(r.pageId, scope.id, {})).items);
      expect(remote.map((item) => item.id).sort()).toEqual(expected[current.indexOf(r)]);
    }
    expect(f.ok(await f.browser.get(`/api/attachments/${c.fileId}/annotations`)).annotations.map((a) => a.id)).toEqual(expected[2]);
  });

for (const mode of ["freeze", "close", "after surface insert", "after PDF insert", "revoke"])
  it("preserves admitted gestures on " + mode, async () => {
    const blocked = Promise.withResolvers(),
      release = Promise.withResolvers();
    let block = false;
    const driver = {
      ...nodeSql,
      async open(dir) {
        const db = await nodeSql.open(dir);
        return {
          ...db,
          async run(sql, args) {
            const result = await db.run(sql, args);
            if (block && sql.includes("DELETE FROM sync_frames")) {
              block = false;
              blocked.resolve();
              await release.promise;
            }
            return result;
          },
        };
      },
    };
    const f = await fixture(driver);
    const c = await canvases(f);
    await c.refresh();
    await syncAll(c.open());
    const engine = SyncEngine.open(f.replica, { transport: {} });
    vi.resetModules();
    vi.doMock("react-native", () => ({ AppState: { currentState: "active" } }));
    vi.doMock("../../src/storage/expo", () => ({ replicaStorage: { open: async () => f.replica, registerUnsentWork: vi.fn() } }));
    vi.doMock("../../src/connection/runtime", () => ({ connection: f.client }));
    vi.doMock("../../src/sync/native", () => ({ openAccountSync: async () => engine }));
    cleanup.push(() => {
      vi.doUnmock("react-native");
      vi.doUnmock("../../src/storage/expo");
      vi.doUnmock("../../src/connection/runtime");
      vi.doUnmock("../../src/sync/native");
      vi.resetModules();
    });
    const { surfaceSync, fileInkSync } = await import("../../src/ink/sync/runtime");
    const readers = await Promise.all(c.ids.map((id, i) => (i === 2 ? fileInkSync : surfaceSync)(f.identity, id)));
    await Promise.all(readers.map((r) => r.load()));
    cleanup.push(() => release.resolve());
    block = true;
    const refresh = c.refresh(f.replica, mode === "revoke" ? [] : c.ids, "Updated");
    await blocked.promise;
    const queued = Promise.withResolvers();
    const write = f.replica.write.bind(f.replica);
    let admitted = 0;
    vi.spyOn(f.replica, "write").mockImplementation((fn) => {
      const p = write(fn);
      if (++admitted === 3) queued.resolve();
      return p;
    });
    // Observe actual FIFO admission, not a timer or a guessed microtask count.
    const results = Promise.all(c.draw(readers));
    await Promise.race([queued.promise, results]);
    let close;
    if (mode === "freeze") engine.freeze();
    if (mode === "close") {
      const closing = Promise.withResolvers();
      f.replica.closeSignal.addEventListener("abort", closing.resolve, { once: true });
      close = f.replica.close();
      await closing.promise;
    }
    if (mode.startsWith("after")) {
      const journal = mode === "after PDF insert" ? "file_ink_commands" : "surface_ink_ops";
      f.replica.subscribe(({ changes }) => {
        if (changes.some(({ table }) => table === journal)) engine.freeze();
      });
    }
    release.resolve();
    await refresh;
    await close;
    await results;
    if (mode === "freeze") {
      const locked = new AccountRecovery(f.manager, f.replicaIdentity, { load: async () => null, save: async () => {} });
      await locked.begin("session_expired", f.replica);
    }
    for (const reader of readers) expect(reader.view()).toEqual([]);
    for (const reader of readers.slice(0, 2)) await expect(reader.commit("old", [{ items: [stroke()] }])).rejects.toThrow();
    await expect(readers[2].commit([{ items: [fileStroke()] }])).rejects.toThrow();

    await f.relaunch();
    const stored = (await rows(f.replica)).map((list) => list.length);

    expect(stored).toEqual([2, 1]);
    const detached = mode === "revoke";
    const recovery = new AccountRecovery(f.manager, f.replicaIdentity, {});
    expect(await recovery.deletionCounts()).toMatchObject(detached ? { queued: 0, notSent: 3 } : { queued: 3, notSent: 0 });
    let activeTransports = f.transports;
    if (detached) await c.refresh();
    if (mode === "freeze") {
      const locked = c.open();
      await syncAll(locked);
      expect(locked.map((r) => r.view())).toEqual([[], [], []]);
      expect((await rows(f.replica)).map((list) => list.length)).toEqual(stored);
      const expired = await connectionTransport(f.client, f.identity).session();
      const identity = await f.signIn();
      const resumed = SyncEngine.open(f.replica, {
        transport: connectionTransport(f.client, identity),
        digest: async (value) => createHash("sha256").update(value).digest(),
        randomBytes,
      });
      expect(await resumed.resumeExpiredSession(expired)).toEqual({ phase: "idle" });
      activeTransports = inkTransports(f.client, identity, async () => mobileGeneration(f.db));
    }
    const fresh = c.open(f.replica, activeTransports);
    await syncAll(fresh);
    expect(fresh.map((r) => r.view().length)).toEqual(detached ? [0, 0, 0] : [1, 1, 1]);
    expect((await rows(f.replica)).map((list) => list.length)).toEqual(detached ? [2, 1] : [0, 0]);
    for (const reader of readers) expect(reader.view()).toEqual([]);
  });

it("removes downloaded ink after real share loss and excludes it from recovery and same-ID regrant", async () => {
  const f = await fixture();
  const owner = f.db.transaction((tx) =>
    insertUser(tx, { name: "Owner", email: "owner@example.test", role: "member", locale: "en", passwordHash: "disabled" }),
  );
  const browser = new Client(f.instance.app);
  browser.cookie = "nibloft_session=" + createSession(f.db, owner.id).token;
  const c = await canvases(f, browser, await browser.personalWorkspace());
  const grant = async () => {
    for (const id of c.ids) f.ok(await browser.put("/api/pages/" + id + "/shares", { userId: f.identity.userId, role: "editor" }));
  };
  await grant();
  const engine = () =>
    SyncEngine.open(f.replica, {
      transport: connectionTransport(f.client, f.identity),
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
    });
  expect(await engine().sync()).toEqual({ phase: "idle" });
  const readers = c.open();
  await syncAll(readers);
  await Promise.all(c.draw(readers));
  await syncAll(readers);
  const downloaded = readers.map((r) => r.view()[0].id);
  await Promise.all(c.draw(readers));
  const before = await rows(f.replica);
  for (const id of c.ids) expect((await browser.delete("/api/pages/" + id + "/shares/" + f.identity.userId)).statusCode).toBeLessThan(300);
  expect(await engine().sync()).toEqual({ phase: "idle" });
  expectHiddenInk(readers);
  for (const restart of [false, true]) {
    if (restart) await f.relaunch();
    const fresh = c.open();
    await syncAll(fresh);
    expectHiddenInk(fresh);
  }
  const recovery = new AccountRecovery(f.manager, f.replicaIdentity, {});
  expect(await recovery.deletionCounts()).toMatchObject({ queued: 0, notSent: 3 });
  const share = vi.fn(async () => true);
  expect(await recovery.exportBeforeDeletion(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
  await grant();
  expect(await engine().sync()).toEqual({ phase: "idle" });
  const fresh = c.open();
  const ops = vi.spyOn(f.transports.surfaces, "ops");
  const commands = vi.spyOn(f.transports.annotations, "write");
  await syncAll(fresh);
  expect(fresh.map((r) => r.view().map((item) => item.id))).toEqual(downloaded.map((id) => [id]));
  expect(ops).not.toHaveBeenCalled();
  expect(commands).not.toHaveBeenCalled();
  expect(await rows(f.replica)).toEqual(before);
  expectHiddenInk(readers);
});

it("detaches a pending build 6 stroke when the server replaces the PDF under the same page ID", async () => {
  const f = await fixture();
  const c = await canvases(f);
  await c.refresh();
  const pdf = c.open()[2];
  await pdf.sync();
  const original = pdf.getSnapshot().file;
  await pdf.commit([{ items: [fileStroke()] }]);
  const before = await rows(f.replica);
  const { upgraded } = await build6Replica(f, c);
  const id = randomUUID();
  const pageId = pdf.pageId;
  const bytes = Buffer.concat([samplePdf, Buffer.from("\n% changed\n")]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await fileStore(f.instance.app.config.dataDir).putBuffer(id, bytes, "application/pdf");
  f.db.insert(attachments).values({ id, sha256, pageId, filename: "New.pdf", mimeType: "application/pdf", size: bytes.length }).run();
  f.db.transaction((tx) => {
    f.db.$client.prepare("DELETE FROM file_page_bodies WHERE page_id = ?").run(pageId);
    tx.insert(filePageBodies).values({ pageId, attachmentId: id }).run();
  });
  const write = vi.spyOn(f.transports.annotations, "write");
  const pending = c.open(upgraded)[2];
  await expect(pending.sync()).rejects.toThrow("Reopen this page");
  expect(pending.getSnapshot().file).toBeNull();
  const fresh = c.open(upgraded)[2];
  await fresh.sync();
  expect(fresh.getSnapshot()).toMatchObject({ file: { id, sha256 }, pending: 0, failed: 1, items: [] });
  expect(write).not.toHaveBeenCalled();
  expect(await rows(upgraded)).toEqual(before);
  const [held] = await upgraded.read("SELECT proof FROM ink_recovery");
  expect(JSON.parse(held.proof)).toMatchObject({ fileId: original.id, sha256: original.sha256 });
});

async function rowCanvases(f, shared = false) {
  let browser = f.browser;
  if (shared) {
    const owner = f.db.transaction((tx) =>
      insertUser(tx, { name: "Owner", email: "owner@example.test", role: "member", locale: "en", passwordHash: "disabled" }),
    );
    browser = new Client(f.instance.app);
    browser.cookie = "nibloft_session=" + createSession(f.db, owner.id).token;
  }
  const workspaceId = await browser.personalWorkspace();
  const databaseId = f.ok(await browser.post("/api/databases", { workspaceId, title: "Lessons" })).database.id;
  const c = await canvases(f, browser, workspaceId, databaseId);
  const grant = async (id = databaseId) => f.ok(await browser.put("/api/pages/" + id + "/shares", { userId: f.identity.userId, role: "editor" }));
  const revoke = async (id = databaseId) => f.ok(await browser.delete("/api/pages/" + id + "/shares/" + f.identity.userId));
  if (shared) await grant();
  const refresh = async () => {
    const source = new DatabaseReplica(f.replica, databaseTransport(f.client, f.identity));
    await source.followForViewing({ databaseId });
    return source.refresh({ databaseId });
  };
  return { ...c, browser, databaseId, grant, revoke, refresh };
}

function runCatalog(f, transport) {
  const engine = SyncEngine.open(f.replica, {
    transport,
    digest: async (value) => createHash("sha256").update(value).digest(),
    randomBytes,
  });
  return engine.sync();
}

async function catalogSync(f, transport = connectionTransport(f.client, f.identity)) {
  expect(await runCatalog(f, transport)).toEqual({ phase: "idle" });
}

function expectHiddenInk(readers) {
  for (const r of readers) {
    expect(r.view()).toEqual([]);
    expect(r.getSnapshot().pending).toBe(0);
  }
  expect(readers[2].getSnapshot().file).toBeNull();
  for (const r of readers.slice(0, 2)) {
    expect(r.scopes()).toEqual([]);
    expect(r.getSnapshot().manifest).toBeNull();
  }
}

for (const mode of ["favorite removal", "leaving Recents", "other database revocation"])
  it("preserves offline row ink after " + mode, async () => {
    const f = await fixture();
    const a = await rowCanvases(f);
    const b = mode === "other database revocation" ? await rowCanvases(f, true) : null;
    for (const id of a.ids) {
      if (mode === "favorite removal") f.ok(await f.browser.put("/api/favorites/" + id, {}));
      if (mode === "leaving Recents") f.ok(await f.browser.get("/api/pages/" + id));
    }
    await catalogSync(f);
    const listed = () => f.replica.read("SELECT frame FROM sync_frames WHERE frame->>'kind' = 'row'");
    expect(await listed()).toHaveLength(b ? 0 : 3);
    expect(await a.refresh()).toBe("current");
    if (b) expect(await b.refresh()).toBe("current");
    const readers = a.open();
    await syncAll(readers);
    f.setOffline(true);
    await Promise.all(a.draw(readers));
    const expected = readers.map((r) => r.view()[0].id);
    const before = await rows(f.replica);
    if (b) await b.revoke();
    else if (mode === "favorite removal") {
      for (const id of a.ids) f.ok(await f.browser.delete("/api/favorites/" + id));
    } else {
      for (let i = 0; i < 13; i++) {
        const { page } = f.ok(await f.browser.post("/api/pages", { workspaceId: f.workspaceId, title: "Visit " + i }));
        f.ok(await f.browser.get("/api/pages/" + page.id));
      }
    }
    f.setOffline(false);
    if (b) expect(await b.refresh()).toBe("unavailable");
    await catalogSync(f);
    expect(await listed()).toHaveLength(0);
    expectHiddenInk(readers);
    await f.relaunch();
    const waiting = a.open();
    const manifest = vi.spyOn(f.transports.surfaces, "manifest");
    const read = vi.spyOn(f.transports.annotations, "read");
    await syncAll(waiting);
    expectHiddenInk(waiting);
    expect(manifest).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(await rows(f.replica)).toEqual(before);
    expect(await f.replica.read("SELECT * FROM ink_recovery")).toEqual([]);
    expect(await a.refresh()).toBe("current");
    f.setOffline(true);
    await f.relaunch();
    const expired = a.open();
    await Promise.all(expired.map((r) => r.load()));
    expectHiddenInk(expired);
    f.setOffline(false);
    await catalogSync(f);
    f.setOffline(true);
    const fresh = a.open();
    await Promise.all(fresh.map((r) => r.load()));
    expect(fresh.map((r) => r.view().map((item) => item.id))).toEqual(expected.map((id) => [id]));
    expect(stats(fresh)).toEqual(expected.map(() => [1, 1, 0]));
    f.setOffline(false);
    await syncAll(fresh);
    await syncAll(fresh);
    const remote = [];
    for (const r of fresh.slice(0, 2)) remote.push((await f.transports.surfaces.items(r.pageId, r.scopes()[0].id, {})).items);
    remote.push(f.ok(await f.browser.get("/api/attachments/" + a.fileId + "/annotations")).annotations);
    expectHiddenInk(readers);
    expect(await rows(f.replica)).toEqual([[], []]);
    expect({ local: stats(fresh), remote: remote.map((items) => items.map((item) => item.id)) }).toEqual({
      local: expected.map(() => [1, 0, 0]),
      remote: expected.map((id) => [id]),
    });
  });

for (const mode of ["source", "favorited source", "direct rows"])
  it("retires confirmed row ink and keeps authored work off a regranted " + mode + " cache", async () => {
    const f = await fixture();
    const c = await rowCanvases(f, true);
    const direct = mode === "direct rows";
    if (direct) for (const id of c.ids) await c.grant(id);
    if (mode === "favorited source") for (const id of c.ids) f.ok(await f.browser.put("/api/favorites/" + id, {}));
    await catalogSync(f);
    expect(await c.refresh()).toBe("current");
    const readers = c.open();
    await syncAll(readers);
    await Promise.all(c.draw(readers));
    await syncAll(readers);
    const downloaded = readers.map((r) => r.view()[0].id);
    await Promise.all(c.draw(readers));
    const before = await rows(f.replica);
    await c.revoke();
    if (direct) {
      // The catalog now contains only independent row grants, no source.
      await catalogSync(f);
      const independent = c.open();
      await Promise.all(independent.map((r) => r.load()));
      expect(stats(independent)).toEqual(c.ids.map(() => [2, 1, 0]));
      for (const id of c.ids) await c.revoke(id);
      await catalogSync(f);
      expectHiddenInk(independent);
    } else {
      expect(await c.refresh()).toBe("unavailable");
    }
    expectHiddenInk(readers);
    for (const restart of [false, true]) {
      if (restart) await f.relaunch();
      const fresh = c.open();
      await syncAll(fresh);
      expectHiddenInk(fresh);
    }
    expect(await rows(f.replica)).toEqual(before);
    await catalogSync(f);
    expect(await f.replica.read("SELECT page_id FROM ink_recovery")).toHaveLength(3);
    await c.grant();
    await catalogSync(f);
    expect(await c.refresh()).toBe("current");
    const fresh = c.open();
    await Promise.all(fresh.map((r) => r.load()));
    expectHiddenInk(fresh);
    const ops = vi.spyOn(f.transports.surfaces, "ops");
    const write = vi.spyOn(f.transports.annotations, "write");
    await syncAll(fresh);
    expect(fresh.map((r) => r.view().map((item) => item.id))).toEqual(downloaded.map((id) => [id]));
    expect(ops).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(await rows(f.replica)).toEqual(before);
    expectHiddenInk(readers);
  });

async function sharedInk(f, transport, source) {
  const c = source ?? (await rowCanvases(f, true));
  for (const id of c.ids) f.ok(await f.browser.put("/api/favorites/" + id, {}));
  await catalogSync(f, transport);
  expect(await c.refresh()).toBe("current");
  const readers = c.open();
  await syncAll(readers);
  const ownerIds = [];
  for (const r of readers.slice(0, 2)) {
    const path = "/api/pages/" + r.pageId + "/surface";
    const { epoch, seq } = f.ok(await c.browser.get(path));
    const item = { ...stroke(), type: "stroke", scopeId: r.scopes()[0].id, order: "a0" };
    const operations = [{ ...epoch, baseSeq: seq, opId: randomUUID(), mutations: [{ op: "create", item }] }];
    expect(f.ok(await c.browser.post(path + "/ops", { operations })).results[0].outcome).toBe("applied");
    ownerIds.push(item.id);
  }
  const { id, ...annotation } = fileStroke();
  f.ok(await c.browser.put("/api/attachments/" + c.fileId + "/annotations/" + id, { ...annotation, kind: "ink" }));
  ownerIds.push(id);
  await syncAll(readers);
  expect(readers.map((r) => r.view()[0].id)).toEqual(ownerIds);
  f.setOffline(true);
  await Promise.all(c.draw(readers));
  const before = await rows(f.replica);
  f.setOffline(false);
  return { ...c, readers, before };
}

async function checkFencedInk(f, c) {
  const ops = vi.spyOn(f.transports.surfaces, "ops");
  const write = vi.spyOn(f.transports.annotations, "write");
  const manifest = vi.spyOn(f.transports.surfaces, "manifest");
  const items = vi.spyOn(f.transports.surfaces, "items");
  const read = vi.spyOn(f.transports.annotations, "read");
  f.setOffline(true);
  await f.relaunch();
  const reopened = c.open();
  await Promise.all(reopened.map((r) => r.load()));
  expectHiddenInk(reopened);
  f.setOffline(false);
  await syncAll(reopened);
  expectHiddenInk(reopened);
  for (const request of [ops, write, manifest, items, read]) expect(request).not.toHaveBeenCalled();
  expect(await rows(f.replica)).toEqual(c.before);
  expect(await f.replica.read("SELECT * FROM ink_recovery")).toEqual([]);
}

for (const repeat of [false, true])
  it("prevents a held access_changed snapshot from undoing a " + (repeat ? "repeated" : "first") + " source denial", async () => {
    const f = await fixture();
    const transport = connectionTransport(f.client, f.identity);
    const source = await rowCanvases(f, true);
    const browser = repeat ? source.browser : f.browser;
    const workspaceId = await browser.personalWorkspace();
    const other = f.ok(await browser.post("/api/databases", { workspaceId, title: "Other" })).database.id;
    const row = f.ok(await browser.post("/api/databases/" + other + "/rows", { title: "Other row" })).row.id;
    if (repeat) await source.grant(other);
    else f.ok(await f.browser.put("/api/favorites/" + row, {}));
    const c = await sharedInk(f, transport, source);
    if (repeat) {
      await c.revoke(other);
      // Hide the ink before the reset snapshot starts. Its denial must be
      // observed again even though the persisted restriction already exists.
      const changes = transport.changes;
      const first = vi.spyOn(transport, "changes").mockImplementation(async (...args) => {
        const result = await changes(...args);
        first.mockRestore();
        await c.revoke();
        expect(await c.refresh()).toBe("unavailable");
        expectHiddenInk(c.readers);
        await c.grant();
        return result;
      });
    } else f.ok(await f.browser.delete("/api/favorites/" + row));
    const snapshot = transport.snapshot;
    const held = vi.spyOn(transport, "snapshot").mockImplementationOnce(async (...args) => {
      const result = await snapshot(...args);
      expect(await f.replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: "access_changed" }]);
      expect(result.entries.filter((entry) => c.ids.includes(entry.id))).toHaveLength(3);
      expect(await f.replica.read("SELECT * FROM ink_sources")).toHaveLength(repeat ? 3 : 0);
      await c.revoke();
      expect(await c.refresh()).toBe("unavailable");
      expectHiddenInk(c.readers);
      f.setOffline(true); // Interrupt the delta immediately after the stale snapshot commits.
      return result;
    });
    const state = await runCatalog(f, transport);
    expect(state).toMatchObject({ phase: "retry", reason: "offline" });
    expect(held).toHaveBeenCalledOnce();
    expect(await f.replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: null }]);
    expectHiddenInk(c.readers);
    const current = c.open();
    await Promise.all(current.map((r) => r.load()));
    expectHiddenInk(current);
    await checkFencedInk(f, c);
    if (repeat) for (const id of c.ids) await c.grant(id);
    await catalogSync(f, transport);
    await catalogSync(f, transport);
    expect(held).toHaveBeenCalledTimes(2);
    const fresh = c.open();
    await Promise.all(fresh.map((r) => r.load()));
    if (repeat) {
      expect(stats(fresh)).toEqual(c.ids.map(() => [2, 1, 0]));
      await syncAll(fresh);
      await syncAll(fresh);
      expect(stats(fresh)).toEqual(c.ids.map(() => [2, 0, 0]));
      expect(await rows(f.replica)).toEqual([[], []]);
    } else {
      expectHiddenInk(fresh);
      expect(await f.replica.read("SELECT page_id FROM ink_recovery")).toHaveLength(3);
      expect(await rows(f.replica)).toEqual(c.before);
    }
  });

test.each([
  { prior: false, deny: true, outcome: "first denial" },
  { prior: true, deny: true, outcome: "repeated denial" },
  { prior: false, deny: false, outcome: "unaffected grant" },
  { prior: true, deny: false, outcome: "restored grant" },
])(
  "respects access after a paginated grants_changed replacement ($outcome)",
  async ({ prior, deny }) => {
    const f = await fixture();
    const transport = connectionTransport(f.client, f.identity);
    const source = await rowCanvases(f, true);
    const workspaceId = await source.browser.personalWorkspace();
    const other = f.ok(await source.browser.post("/api/databases", { workspaceId, title: "Other" })).database.id;
    await source.grant(other);
    const own = f.ok(await f.browser.post("/api/databases", { workspaceId: f.workspaceId, title: "Own" })).database.id;
    const row = f.ok(await f.browser.post("/api/databases/" + own + "/rows", { title: "Other row" })).row.id;
    f.ok(await f.browser.put("/api/favorites/" + row, {}));
    const insert = f.db.$client.prepare("INSERT INTO pages (id, workspace_id, title) VALUES (?, ?, 'Padding')");
    f.db.transaction(() => {
      for (let i = 0; i < 502; i++) insert.run(randomUUID(), f.workspaceId);
    });
    const c = await sharedInk(f, transport, source);
    const ids = (readers) =>
      readers.map((r) =>
        r
          .view()
          .map((item) => item.id)
          .sort(),
      );
    const expected = ids(c.readers);
    f.ok(await f.browser.delete("/api/favorites/" + row));

    const snapshot = transport.snapshot;
    const held = vi
      .spyOn(transport, "snapshot")
      .mockImplementationOnce(async (...args) => {
        const page = await snapshot(...args);
        expect(page.nextCursor).toBeTruthy();
        expect(await f.replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: "access_changed" }]);
        await c.revoke(other); // Force the server to reject this snapshot's continuation.
        if (prior) {
          await c.revoke();
          expect(await c.refresh()).toBe("unavailable");
          await c.grant();
        }
        return page;
      })
      .mockImplementationOnce(snapshot) // Continuation rejected with grants_changed.
      .mockImplementationOnce(snapshot) // First page of the replacement.
      .mockImplementationOnce(async (...args) => {
        const page = await snapshot(...args);
        expect(page.nextCursor).toBeNull();
        expect(await f.replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: "grants_changed" }]);
        expect(await f.replica.read("SELECT * FROM ink_sources")).toHaveLength(prior ? 3 : 0);
        if (deny) {
          await c.revoke();
          expect(await c.refresh()).toBe("unavailable");
        }
        expectHiddenInk(c.readers);
        f.setOffline(true); // Commit this response, then interrupt the next pull.
        return page;
      });
    expect(await runCatalog(f, transport)).toMatchObject({ phase: "retry", reason: "offline" });
    expect(held).toHaveBeenCalledTimes(4);
    expect(await f.replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: null }]);
    expectHiddenInk(c.readers);
    if (deny) {
      const current = c.open();
      await Promise.all(current.map((r) => r.load()));
      expectHiddenInk(current);
      await checkFencedInk(f, c);
      for (const id of c.ids) await c.grant(id);
    } else {
      await f.relaunch();
      const offline = c.open();
      await Promise.all(offline.map((r) => r.load()));
      expectHiddenInk(offline);
      f.setOffline(false);
    }
    await catalogSync(f, transport);
    await catalogSync(f, transport);
    expect(held).toHaveBeenCalledTimes(deny ? 6 : 4);
    expect(await rows(f.replica)).toEqual(c.before);
    const fresh = c.open();
    const ops = vi.spyOn(f.transports.surfaces, "ops");
    const write = vi.spyOn(f.transports.annotations, "write");
    await syncAll(fresh);
    await syncAll(fresh);
    expect(ops.mock.calls.map(([id, batch]) => [id, batch.length])).toEqual([
      [c.ids[0], 1],
      [c.ids[1], 1],
    ]);
    expect(write.mock.calls.map(([id, , , batch]) => [id, batch.length])).toEqual([[c.ids[2], 1]]);
    expect(ids(fresh)).toEqual(expected);
    expect(await rows(f.replica)).toEqual([[], []]);
  },
  60_000,
);

for (const rename of [true, false])
  it("keeps a held " + (rename ? "rename" : "empty") + " delta from reopening denied row ink offline", async () => {
    const f = await fixture();
    const transport = connectionTransport(f.client, f.identity);
    const c = await sharedInk(f, transport);
    if (rename) for (const id of c.ids) f.ok(await c.browser.patch("/api/pages/" + id, { title: "Renamed" }));
    const changes = transport.changes;
    let held = false;
    vi.spyOn(transport, "changes").mockImplementation(async (...args) => {
      const result = await changes(...args);
      if (rename) expect(result.changes.filter(({ entry }) => entry?.title === "Renamed")).toHaveLength(3);
      else expect(result.changes).toEqual([]);
      await c.revoke();
      expect(await c.refresh()).toBe("unavailable");
      expectHiddenInk(c.readers);
      held = true;
      return result;
    });
    await catalogSync(f);
    expect(held).toBe(true);
    await checkFencedInk(f, c);
    if (!rename) for (const id of c.ids) await c.grant(id);
    await catalogSync(f);
    const fresh = c.open();
    await Promise.all(fresh.map((r) => r.load()));
    if (rename) {
      expectHiddenInk(fresh);
      expect(await f.replica.read("SELECT page_id FROM ink_recovery")).toHaveLength(3);
    } else {
      expect(stats(fresh)).toEqual(c.ids.map(() => [2, 1, 0]));
      await syncAll(fresh);
      expect(stats(fresh)).toEqual(c.ids.map(() => [2, 0, 0]));
    }
    expectHiddenInk(c.readers);
  });

it("requires a fresh snapshot after a second denial even when all row frames are unchanged", async () => {
  const f = await fixture();
  const transport = connectionTransport(f.client, f.identity);
  const c = await sharedInk(f, transport);
  await c.revoke();
  expect(await c.refresh()).toBe("unavailable");
  expectHiddenInk(c.readers);
  await c.grant();
  const snapshot = transport.snapshot;
  const held = vi.spyOn(transport, "snapshot").mockImplementationOnce(async (...args) => {
    const result = await snapshot(...args);
    await c.revoke();
    expect(await c.refresh()).toBe("unavailable");
    // Returning to the very same grant leaves the following delta empty.
    await c.grant();
    return result;
  });
  await catalogSync(f);
  expect(held).toHaveBeenCalledOnce();
  await checkFencedInk(f, c);
  await catalogSync(f);
  const fresh = c.open();
  await Promise.all(fresh.map((r) => r.load()));
  expect(stats(fresh)).toEqual(c.ids.map(() => [2, 1, 0]));
  await syncAll(fresh);
  expect(stats(fresh)).toEqual(c.ids.map(() => [2, 0, 0]));
  expectHiddenInk(c.readers);
});

describe("ink the space has no storage for", () => {
  const limit = (f, revision, storageBytes) => patchPolicy(f.db, { kind: "instance" }, revision, { limits: { storageBytes } });
  const journal = (f) => f.replica.read("SELECT op_id, state, error FROM surface_ink_ops ORDER BY sequence");

  it("keeps refused strokes and what relied on them, sends nothing again on its own, and sends the same operations on Retry", async () => {
    const f = await fixture();
    const pageId = f.ok(await f.browser.post("/api/pages", { workspaceId: f.workspaceId, pageType: "notebook", title: "Lecture" })).page.id;
    await f.grant(pageId, "notebook");
    const sync = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
    await sync.sync();
    const sheetId = sync.scopes()[0].id;
    const [erased, kept] = [stroke(), stroke(40)];
    await sync.commit(sheetId, [{ items: [erased] }]);
    await sync.commit(sheetId, [{ items: [kept] }]);
    await sync.commit(sheetId, [{ replace: erased.id, items: [] }]);
    limit(f, 0, 0);
    await sync.sync();
    const refused = await journal(f);
    expect(refused.map(({ state, error }) => [state, error])).toEqual([
      ["failed", "storage_limit:instance_limit"],
      ["failed", "storage_limit:instance_limit"],
      ["failed", "dependency_failed"],
    ]);
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 3 });

    const ops = vi.spyOn(f.transports.surfaces, "ops");
    await sync.sync();
    expect(ops).not.toHaveBeenCalled();

    // A Retry that can't reach the server doesn't linger until the next sync.
    f.setOffline(true);
    await expect(sync.retryStorageRefusals()).rejects.toBeInstanceOf(SurfaceUnavailable);
    f.setOffline(false);
    await sync.sync();
    expect(ops).not.toHaveBeenCalled();
    expect(await journal(f)).toEqual(refused);

    limit(f, 1, null);
    await checkStorageRetry(f.client, f.identity, f.workspaceId);
    await sync.retryStorageRefusals();
    expect(ops.mock.calls.flatMap(([, operations]) => operations.map(({ opId }) => opId))).toEqual(refused.map(({ op_id }) => op_id));
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    expect(await journal(f)).toEqual([]);
    const { items } = f.ok(await f.browser.get(`/api/pages/${pageId}/surface/scopes/${sheetId}/items`));
    expect(items.map(({ id }) => id)).toEqual([kept.id]);
  });

  it("keeps refused strokes on a page that was locked meanwhile", async () => {
    const f = await fixture();
    const pageId = f.ok(await f.browser.post("/api/pages", { workspaceId: f.workspaceId, pageType: "notebook", title: "Locked" })).page.id;
    await f.grant(pageId, "notebook");
    const sync = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
    await sync.sync();
    limit(f, 0, 0);
    await sync.commit(sync.scopes()[0].id, [{ items: [stroke()] }]);
    await sync.sync();
    const refused = await journal(f);
    expect(refused).toMatchObject([{ state: "failed" }]);
    limit(f, 1, null);
    f.ok(await f.browser.patch("/api/pages/" + pageId, { locked: true }));
    const ops = vi.spyOn(f.transports.surfaces, "ops");
    await expect(sync.retryStorageRefusals()).rejects.toMatchObject({ reason: "read_only" });
    expect(ops).not.toHaveBeenCalled();
    expect(await journal(f)).toEqual(refused);
  });

  it("asks the server once before Retry on a shared page, and nothing once the share is gone", async () => {
    const f = await fixture();
    const owner = f.db.transaction((tx) =>
      insertUser(tx, { name: "Owner", email: "owner@example.test", role: "member", locale: "en", passwordHash: "disabled" }),
    );
    const browser = new Client(f.instance.app);
    browser.cookie = "nibloft_session=" + createSession(f.db, owner.id).token;
    const workspaceId = await browser.personalWorkspace();
    const pageId = f.ok(await browser.post("/api/pages", { workspaceId, pageType: "notebook", title: "Shared" })).page.id;
    f.ok(await browser.put("/api/pages/" + pageId + "/shares", { userId: f.identity.userId, role: "editor" }));
    const engine = SyncEngine.open(f.replica, {
      transport: connectionTransport(f.client, f.identity),
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
    });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    vi.resetModules();
    vi.doMock("react-native", () => ({ AppState: { currentState: "active" } }));
    vi.doMock("../../src/storage/expo", () => ({ replicaStorage: { open: async () => f.replica, registerUnsentWork: vi.fn() } }));
    vi.doMock("../../src/connection/runtime", () => ({ connection: f.client }));
    vi.doMock("../../src/sync/native", () => ({ openAccountSync: async () => engine }));
    // The replica, its live policies and the client belong to this file's own modules, which the runtime has to share.
    vi.doMock("../../src/storage/transaction", () => ({ ...replicaTransaction }));
    vi.doMock("../../src/policy/file-access", () => ({ ...filePolicies }));
    vi.doMock("../../src/connection/errors", () => ({ ...connectionErrors }));
    cleanup.push(() => {
      vi.doUnmock("../../src/storage/transaction");
      vi.doUnmock("../../src/policy/file-access");
      vi.doUnmock("../../src/connection/errors");
      vi.doUnmock("react-native");
      vi.doUnmock("../../src/storage/expo");
      vi.doUnmock("../../src/connection/runtime");
      vi.doUnmock("../../src/sync/native");
      vi.resetModules();
    });
    const { surfaceSync, retryInkStorage } = await import("../../src/ink/sync/runtime");
    const sync = await surfaceSync(f.identity, pageId);
    const refuse = async (revision) => {
      limit(f, revision, 0);
      await sync.commit(sync.scopes()[0].id, [{ items: [stroke()] }]);
      await sync.sync();
      // Which limit it was is not for someone outside the owner's account.
      expect(await journal(f)).toMatchObject([{ state: "failed", error: "storage_limit" }]);
    };
    const asked = () => f.sent.filter((path) => path.endsWith("/policy") || path.endsWith("/ops"));
    await sync.sync();
    await refuse(0);
    limit(f, 1, null);
    f.sent.length = 0;
    await retryInkStorage(f.identity, pageId);
    expect(asked()).toEqual(["/api/mobile/v1/account/policy", `/api/mobile/v1/surfaces/${pageId}/ops`]);
    expect(await journal(f)).toEqual([]);

    await refuse(2);
    const refused = await journal(f);
    limit(f, 3, null);
    expect((await browser.delete("/api/pages/" + pageId + "/shares/" + f.identity.userId)).statusCode).toBeLessThan(300);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    f.sent.length = 0;
    await expect(retryInkStorage(f.identity, pageId)).rejects.toThrow();
    expect(asked()).toEqual([]);
    expect(await journal(f)).toEqual(refused);
  });
});
