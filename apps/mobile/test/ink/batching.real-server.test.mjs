// How queued ink is cut into requests, against the real server (archive issue 386). A request must stay within every
// limit the server applies: operations or commands, mutations and body bytes. One oversized operation or command
// fails alone, and the rest of the queue still goes out in order.
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it as test, vi } from "vitest";
import { attachments, filePageBodies, pages } from "../../../server/src/db/schema.ts";
import { fileStore } from "../../../server/src/files.ts";
import { mobileGeneration } from "../../../server/src/mobile/commands/generation.ts";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { SurfaceInkSync, SurfaceUnavailable } from "../../src/ink/sync/surface";
import { inkTransports } from "../../src/ink/sync/transport";
import { bytesToBase64, encodeStroke, SURFACE_LIMITS, validateStrokeBytes } from "../../src/reuse/surface";
import { replaceCatalog } from "../../src/sync/catalog";
import { ReplicaManager } from "../../src/storage/manager";
import { page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const it = (name, fn) => test(name, fn, 120_000);

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const surfaces = JSON.parse(readFileSync(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
const strokeData = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;
const samplePdf = readFileSync(new URL("../../modules/study-ink/ios/Resources/Sample.pdf", import.meta.url));

// A valid packed stroke of 20,000 points with noisy samples: about 180 KB decoded, 240 KB of base64. A couple of dozen
// of these exceed the 5 MiB request limit.
const bigData = (() => {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const points = Array.from({ length: 20_000 }, (_, i) => ({
    x: random() * 900,
    y: random() * 1300,
    w: 1 + random() * 3,
    dt: i * 20,
    force: Math.floor(random() * 255),
    altitude: Math.floor(random() * 255),
    azimuth: Math.floor(random() * 255),
  }));
  const bytes = encodeStroke({ ink: "pen", color: "#000000ff", width: 2, blend: "normal", t0: 0, points });
  expect(validateStrokeBytes(bytes)).toEqual({ ok: true });
  return bytesToBase64(bytes);
})();

const stroke = (dx = 0) => ({ id: randomUUID(), payload: { data: strokeData, transform: [1, 0, 0, 1, 100 + dx, 200] } });
const bigStroke = () => ({ id: randomUUID(), payload: { data: bigData, transform: [1, 0, 0, 1, 0, 0] } });

async function fixture() {
  const { startConnectionServers } = await import("../connection/real-server.mjs");
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  let offline = false;
  let proxy = null;
  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  const client = new ConnectionClient({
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
      return proxy?.(request) ?? local.transport(request);
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "ink-batching" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  const root = await makeTestTempDir("nibloft-ink-batching-");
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
  const workspaceId = (await browser.get("/api/workspaces")).json().workspaces.find((w) => w.role === "owner").id;
  const granted = new Map();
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
    /** Add a page to the iPad's catalog, keeping the pages granted before. */
    grant(id, pageType) {
      granted.set(id, pageType);
      return replaceCatalog(
        replica,
        "session",
        { incarnation: mobileGeneration(db), seq: "1", frameCount: granted.size + 1, proof: "x".repeat(43) },
        [
          { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
          ...[...granted].map(([pageId, type]) => ({ ...page(pageId, workspaceId), pageType: type })),
        ],
        Date.now(),
      );
    },
    setOffline(value) {
      offline = value;
    },
    /** Sign in to the same account again, as after a lost session: ink requests from then on use a new device session. */
    async signInAgain() {
      const again = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      await client.completeAuthorization(again.handle, await instance.approve(again.authorizeUrl));
      return inkTransports(client, identity, async () => mobileGeneration(db));
    },
    /** Put a proxy in front of the server: it answers a request itself when it returns a response. */
    setProxy(value) {
      proxy = value;
    },
    async relaunch() {
      await replica.close();
      replica = await manager.open(replicaIdentity);
      cleanup.push(() => replica.close());
      return replica;
    },
  };
}

/** A Whiteboard opened online once, so its board exists locally. */
async function whiteboard(f) {
  const pageId = f.ok(await f.browser.post("/api/pages", { workspaceId: f.workspaceId, pageType: "whiteboard", title: "Board" })).page.id;
  await f.grant(pageId, "whiteboard");
  const sync = new SurfaceInkSync(f.replica, pageId, f.transports.surfaces);
  await sync.sync();
  const board = sync.scopes()[0];
  expect(board.kind).toBe("board");
  /** Every item the web reads on the board, following continuation pages. */
  const web = async () => {
    const items = [];
    let next = null;
    do {
      const query = next ? `?next=${encodeURIComponent(next)}` : "";
      const body = f.ok(await f.browser.get(`/api/pages/${pageId}/surface/scopes/${board.id}/items${query}`));
      items.push(...body.items);
      next = body.next;
    } while (next);
    return items;
  };
  return { pageId, sync, board, web };
}

/** Record every surface request: the operations sent and the results received. */
function recordOps(f) {
  const requests = [];
  const real = f.transports.surfaces.ops;
  vi.spyOn(f.transports.surfaces, "ops").mockImplementation(async (pageId, operations, beforeSend) => {
    const entry = { operations, bytes: Buffer.byteLength(JSON.stringify({ operations })) };
    requests.push(entry);
    try {
      entry.results = await real(pageId, operations, beforeSend);
    } catch (error) {
      entry.error = error;
      throw error;
    }
    return entry.results;
  });
  return requests;
}

it("sends the issue's backlog: a 200-stroke erase, 48 lasso-sized moves and a pen stroke all arrive", async () => {
  const f = await fixture();
  const { sync, board, web } = await whiteboard(f);
  const drawn = Array.from({ length: 250 }, (_, i) => stroke(i));
  for (const item of drawn) await sync.commit(board.id, [{ items: [item] }]);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(await web()).toHaveLength(250);

  f.setOffline(true);
  // One erase gesture of 200 strokes: one operation of 200 deletes.
  await sync.commit(
    board.id,
    drawn.slice(0, 200).map(({ id }) => ({ replace: id, items: [] })),
  );
  // 48 moves of the remaining 50 strokes. A move replaces each stroke with a moved copy: 50 deletes and 50 creates,
  // the 100 mutations the archive's lasso limit admits. (`main` has no lasso; these are operations of the same size.)
  let current = drawn.slice(200).map(({ id }) => id);
  for (let move = 0; move < 48; move++) {
    const moved = current.map(() => stroke(move));
    await sync.commit(
      board.id,
      current.map((id, i) => ({ replace: id, items: [moved[i]] })),
    );
    current = moved.map(({ id }) => id);
  }
  const pen = stroke(999);
  await sync.commit(board.id, [{ items: [pen] }]);
  expect(sync.getSnapshot().pending).toBe(50);

  f.setOffline(false);
  const requests = recordOps(f);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const ids = (await web()).map(({ id }) => id);
  expect(ids).toContain(pen.id);
  expect(ids.sort()).toEqual([...current, pen.id].sort());
  for (const { operations } of requests)
    expect(operations.reduce((n, op) => n + op.mutations.length, 0)).toBeLessThanOrEqual(SURFACE_LIMITS.mutationsPerRequest);
});

it("drains a backlog whose request would exceed the server's byte limit", async () => {
  const f = await fixture();
  const { sync, board, web } = await whiteboard(f);
  f.setOffline(true);
  const drawn = Array.from({ length: 24 }, bigStroke);
  for (const item of drawn) await sync.commit(board.id, [{ items: [item] }]);
  f.setOffline(false);
  const requests = recordOps(f);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await web()).map(({ id }) => id).sort()).toEqual(drawn.map(({ id }) => id).sort());
  expect(requests.length).toBeGreaterThan(1);
  for (const { bytes } of requests) expect(bytes).toBeLessThanOrEqual(SURFACE_LIMITS.requestBytes);
});

for (const kind of ["bytes", "mutations"])
  it(`fails one operation that alone is over the ${kind} limit, and what relies on it; the others arrive in order`, async () => {
    const f = await fixture();
    const { sync, board, web } = await whiteboard(f);
    f.setOffline(true);
    const first = stroke();
    await sync.commit(board.id, [{ items: [first] }]);
    // Over 5 MiB of stroke data in one gesture, or over 5,000 mutations in one gesture.
    const oversized =
      kind === "bytes" ? Array.from({ length: 23 }, bigStroke) : Array.from({ length: SURFACE_LIMITS.mutationsPerRequest + 1 }, (_, i) => stroke(i));
    const big = await sync.commit(board.id, [{ items: oversized }]);
    // Depends on the first operation: it erases part of that stroke, so it only applies after it.
    const piece = stroke(5);
    await sync.commit(board.id, [{ replace: first.id, items: [piece] }]);
    // Depends on the oversized operation: it erases part of one of its strokes.
    const fragment = stroke(7);
    const erase = await sync.commit(board.id, [{ replace: oversized[0].id, items: [fragment] }]);
    const after = stroke(9);
    await sync.commit(board.id, [{ items: [after] }]);
    expect(sync.getSnapshot().pending).toBe(5);

    f.setOffline(false);
    const requests = recordOps(f);
    await sync.sync();
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
    expect((await web()).map(({ id }) => id)).toEqual([piece.id, after.id]);
    const failed = await f.replica.read("SELECT op_id, error FROM surface_ink_ops WHERE state = 'failed' ORDER BY sequence");
    expect(failed).toEqual([
      { op_id: big, error: "too_large" },
      { op_id: erase, error: "dependency_failed" },
    ]);
    // The server refuses it whatever else is sent, so it is never sent.
    expect(requests.flatMap(({ operations }) => operations).map((op) => op.opId)).not.toContain(big);
  });

it("fails only the operation the server refuses as a whole request (400 invalid_input), and what relies on it", async () => {
  const f = await fixture();
  const { pageId, sync, board, web } = await whiteboard(f);
  f.setOffline(true);
  const drawn = Array.from({ length: 4 }, (_, i) => stroke(i));
  for (const item of drawn.slice(0, 2)) await sync.commit(board.id, [{ items: [item] }]);
  // A journalled operation the server cannot accept: its ID is not a canonical UUID. The server refuses any request
  // that carries it with 400 invalid_input, before applying anything.
  const bad = stroke(50);
  const badId = await sync.commit(board.id, [{ items: [bad] }]);
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET op_id = 'not-a-uuid' WHERE op_id = ?", [badId]);
  });
  const reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  await reopened.load();
  // Erases part of the refused operation's stroke: it relies on it.
  await reopened.commit(board.id, [{ replace: bad.id, items: [stroke(51)] }]);
  for (const item of drawn.slice(2)) await reopened.commit(board.id, [{ items: [item] }]);
  f.setOffline(false);
  const requests = recordOps(f);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
  expect((await web()).map(({ id }) => id)).toEqual(drawn.map(({ id }) => id));
  expect(requests.some(({ error }) => error instanceof SurfaceUnavailable && error.reason === "rejected")).toBe(true);
  const failed = await f.replica.read("SELECT op_id, error FROM surface_ink_ops WHERE state = 'failed' ORDER BY sequence");
  expect(failed.map(({ error }) => error)).toEqual(["rejected", "dependency_failed"]);
  expect(failed[0].op_id).toBe("not-a-uuid");
});

for (const web of ["moves", "erases"])
  it(`does not send the undo of an erase the server refused because the web ${web} the stroke`, async () => {
    const f = await fixture();
    const { pageId, sync, board, web: read } = await whiteboard(f);
    const original = stroke();
    await sync.commit(board.id, [{ items: [original] }]);
    const other = stroke(20);
    await sync.commit(board.id, [{ items: [other] }]);
    await sync.sync();
    f.setOffline(true);
    // Offline: erase the stroke, then undo. The native undo of a whole-stroke erase draws it again under a new ID.
    await sync.commit(board.id, [{ replace: original.id, items: [] }]);
    const undo = { ...original, id: randomUUID() };
    await sync.commit(board.id, [{ items: [undo] }]);
    // And an unrelated change made after it, which still goes.
    const later = stroke(30);
    await sync.commit(board.id, [{ items: [later] }]);
    // Meanwhile the web moves or erases the stroke, so the server refuses the iPad's erase. The iPad reads the web's
    // change before sending; the undo still copies the stroke as the iPad showed it.
    const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
    const change =
      web === "moves"
        ? { op: "update", id: original.id, baseRev: 1, payload: { transform: [1, 0, 0, 1, 300, 300] } }
        : { op: "delete", id: original.id, baseRev: 1 };
    f.ok(
      await f.browser.post(`/api/pages/${pageId}/surface/ops`, {
        operations: [{ opId: randomUUID(), ...manifest.epoch, baseSeq: manifest.seq, mutations: [change] }],
      }),
    );
    f.setOffline(false);
    await sync.sync();
    expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
    const remote = await read();
    if (web === "moves") {
      expect(remote.map(({ id }) => id).sort()).toEqual([original.id, other.id, later.id].sort());
      expect(remote.find(({ id }) => id === original.id).payload.transform).toEqual([1, 0, 0, 1, 300, 300]);
    } else expect(remote.map(({ id }) => id).sort()).toEqual([other.id, later.id].sort());
    const failed = await f.replica.read("SELECT error FROM surface_ink_ops WHERE state = 'failed' ORDER BY sequence");
    expect(failed.map(({ error }) => error)).toEqual([web === "moves" ? "rev_mismatch" : "item_deleted", "dependency_failed"]);
  });

it("re-sends a split batch whose reply was lost without applying anything twice", async () => {
  const f = await fixture();
  const { sync, board, web } = await whiteboard(f);
  f.setOffline(true);
  const drawn = Array.from({ length: 24 }, bigStroke);
  for (const item of drawn) await sync.commit(board.id, [{ items: [item] }]);
  f.setOffline(false);
  // The first request reaches the server and is applied; its reply is lost.
  const real = f.transports.surfaces.ops;
  const delivered = [];
  vi.spyOn(f.transports.surfaces, "ops").mockImplementationOnce(async (pageId, operations, beforeSend) => {
    await real(pageId, operations, beforeSend);
    delivered.push(...operations);
    throw new Error("lost");
  });
  await expect(sync.sync()).rejects.toThrow("lost");
  expect(delivered.length).toBeGreaterThan(0);
  expect(delivered.length).toBeLessThan(drawn.length);
  vi.restoreAllMocks();

  // After a relaunch, the same operations go out with the same IDs and frozen bases, and the server replays them.
  const reopened = new SurfaceInkSync(await f.relaunch(), sync.pageId, f.transports.surfaces);
  const requests = recordOps(f);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const results = requests.flatMap(({ results }) => results);
  const replayed = results.filter((result) => result.replayed).map((result) => result.opId);
  expect(replayed).toEqual(delivered.map((op) => op.opId));
  const resent = new Map(requests.flatMap(({ operations }) => operations).map((op) => [op.opId, op]));
  for (const op of delivered) expect(resent.get(op.opId)).toEqual(op);
  const ids = (await web()).map(({ id }) => id);
  expect(ids).toHaveLength(drawn.length);
  expect(ids.sort()).toEqual(drawn.map(({ id }) => id).sort());
});

it("drains a backlog an older build froze into one oversized batch", async () => {
  const f = await fixture();
  const { pageId, sync, board, web } = await whiteboard(f);
  f.setOffline(true);
  const drawn = Array.from({ length: 24 }, bigStroke);
  for (const item of drawn) await sync.commit(board.id, [{ items: [item] }]);
  // An older build froze its whole first batch (up to 50 operations) with one epoch and base, then sent it in one
  // request. The server refuses that request as a whole, so the build kept it frozen and queued.
  const { epoch, seq } = sync.getSnapshot().manifest;
  const frozen = { incarnation: epoch.incarnation, generation: epoch.generation, baseSeq: seq };
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET frozen = ? WHERE page_id = ?", [JSON.stringify(frozen), pageId]);
  });
  const queued = await f.replica.read("SELECT op_id, mutations FROM surface_ink_ops WHERE page_id = ? ORDER BY sequence", [pageId]);
  const old = queued.map((row) => ({ opId: row.op_id, ...frozen, mutations: JSON.parse(row.mutations) }));
  f.setOffline(false);
  const refused = await f.transports.surfaces.ops(pageId, old).then(
    () => undefined,
    (error) => error,
  );
  expect(refused).toBeInstanceOf(Error);
  expect(await web()).toEqual([]);

  // This build reads the same journal and sends every frozen operation exactly as it was frozen.
  const reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  const requests = recordOps(f);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(requests.flatMap(({ operations }) => operations)).toEqual(old);
  expect((await web()).map(({ id }) => id).sort()).toEqual(drawn.map(({ id }) => id).sort());
});

it("re-sends an older build's applied batch, split differently, as replays", async () => {
  const f = await fixture();
  const { pageId, sync, board, web } = await whiteboard(f);
  f.setOffline(true);
  const early = Array.from({ length: 20 }, bigStroke);
  for (const item of early) await sync.commit(board.id, [{ items: [item] }]);
  // An older build froze these 20 operations into one request that fit, and the server applied it; the reply was lost.
  const { epoch, seq } = sync.getSnapshot().manifest;
  const frozen = { incarnation: epoch.incarnation, generation: epoch.generation, baseSeq: seq };
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET frozen = ? WHERE page_id = ?", [JSON.stringify(frozen), pageId]);
  });
  const queued = await f.replica.read("SELECT op_id, mutations FROM surface_ink_ops WHERE page_id = ? ORDER BY sequence", [pageId]);
  const old = queued.map((row) => ({ opId: row.op_id, ...frozen, mutations: JSON.parse(row.mutations) }));
  f.setOffline(false);
  const applied = await f.transports.surfaces.ops(pageId, old);
  expect(applied.map((result) => result.outcome)).toEqual(old.map(() => "applied"));
  // More strokes are drawn offline before the next sync.
  f.setOffline(true);
  const reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  await reopened.load();
  const later = Array.from({ length: 6 }, bigStroke);
  for (const item of later) await reopened.commit(board.id, [{ items: [item] }]);

  f.setOffline(false);
  const requests = recordOps(f);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const results = requests.flatMap(({ results }) => results);
  expect(results.filter((result) => result.replayed).map((result) => result.opId)).toEqual(old.map((op) => op.opId));
  expect(results.filter((result) => !result.replayed)).toHaveLength(later.length);
  expect((await web()).map(({ id }) => id).sort()).toEqual([...early, ...later].map(({ id }) => id).sort());
});

async function pdfPage(f) {
  const pageId = randomUUID();
  const fileId = randomUUID();
  const sha256 = createHash("sha256").update(samplePdf).digest("hex");
  await fileStore(f.instance.app.config.dataDir).putBuffer(fileId, samplePdf, "application/pdf");
  f.db.insert(pages).values({ id: pageId, workspaceId: f.workspaceId, parentId: null, pageType: "file", kind: "page", title: "Slides" }).run();
  f.db.insert(attachments).values({ id: fileId, sha256, pageId, filename: "Slides.pdf", mimeType: "application/pdf", size: samplePdf.length }).run();
  f.db.insert(filePageBodies).values({ pageId, attachmentId: fileId }).run();
  await f.grant(pageId, "file");
  const sync = new FileInkSync(f.replica, pageId, f.transports.annotations);
  await sync.sync();
  const web = async () => f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations.map((a) => a.id);
  return { pageId, fileId, sync, web };
}

/** One PDF ink annotation of `strokes` strokes of `points` points with long decimals: about 50 bytes a point. */
function fileInk(strokes = 1, points = 2) {
  const line = (s) => Array.from({ length: points }, (_, i) => [Math.random() * 0.9 + 0.01, Math.random() * 0.9 + 0.01, 0.123456789 + s / 1000, i * 16]);
  return {
    id: randomUUID(),
    color: "blue",
    anchor: {
      v: 1,
      pages: [{ page: 1 }],
      strokes: Array.from({ length: strokes }, (_, s) => ({ tool: "pen", color: "#2563eb", width: 0.004, points: line(s) })),
    },
  };
}

function recordWrites(f) {
  const requests = [];
  const real = f.transports.annotations.write;
  vi.spyOn(f.transports.annotations, "write").mockImplementation(async (pageId, incarnation, file, commands, beforeSend) => {
    const entry = { commands, bytes: Buffer.byteLength(JSON.stringify({ pageId, incarnation, file, commands })) };
    requests.push(entry);
    entry.outcomes = await real(pageId, incarnation, file, commands, beforeSend);
    return entry.outcomes;
  });
  return requests;
}

it("sends 16 PDF annotations whose commands together exceed 4 MiB", async () => {
  const f = await fixture();
  const { sync, web } = await pdfPage(f);
  f.setOffline(true);
  // About 300 KB each: 16 of them make a request of almost 5 MB.
  const drawn = Array.from({ length: 16 }, () => fileInk(2, 3000));
  for (const item of drawn) await sync.commit([{ items: [item] }]);
  f.setOffline(false);
  const requests = recordWrites(f);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await web()).sort()).toEqual(drawn.map(({ id }) => id).sort());
  expect(requests.length).toBeGreaterThan(1);
  for (const { bytes } of requests) expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
});

it("fails only a PDF command that alone exceeds the request limit; the others arrive in order", async () => {
  const f = await fixture();
  const { fileId, sync } = await pdfPage(f);
  f.setOffline(true);
  const first = fileInk();
  await sync.commit([{ items: [first] }]);
  // Over 4 MiB of JSON in one annotation.
  const huge = fileInk(20, 5000);
  await sync.commit([{ items: [huge] }]);
  // A change of the first annotation, then a new one: they must apply after its create.
  const changed = { ...first, color: "red" };
  await sync.commit([{ replace: first.id, base: first, items: [changed] }]);
  const after = fileInk();
  await sync.commit([{ items: [after] }]);
  expect(sync.getSnapshot().pending).toBe(4);

  f.setOffline(false);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  const annotations = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations;
  expect(annotations.map((a) => [a.id, a.color]).sort()).toEqual(
    [
      [first.id, "red"],
      [after.id, "blue"],
    ].sort(),
  );
  const failed = await f.replica.read("SELECT annotation_id FROM file_ink_commands WHERE state = 'failed'");
  expect(failed.map((row) => row.annotation_id)).toEqual([huge.id]);
});

it("re-sends a split PDF batch whose reply was lost without applying anything twice", async () => {
  const f = await fixture();
  const { pageId, sync, web } = await pdfPage(f);
  f.setOffline(true);
  const drawn = Array.from({ length: 16 }, () => fileInk(2, 3000));
  for (const item of drawn) await sync.commit([{ items: [item] }]);
  f.setOffline(false);
  const real = f.transports.annotations.write;
  const delivered = [];
  vi.spyOn(f.transports.annotations, "write").mockImplementationOnce(async (...args) => {
    await real(...args);
    delivered.push(...args[3]);
    throw new Error("lost");
  });
  await expect(sync.sync()).rejects.toThrow("lost");
  expect(delivered.length).toBeGreaterThan(0);
  expect(delivered.length).toBeLessThan(drawn.length);
  vi.restoreAllMocks();

  const reopened = new FileInkSync(await f.relaunch(), pageId, f.transports.annotations);
  const requests = recordWrites(f);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const resent = new Map(requests.flatMap(({ commands }) => commands).map((command) => [command.id, command]));
  for (const command of delivered) expect(resent.get(command.id)).toEqual(command);
  const ids = await web();
  expect(ids).toHaveLength(drawn.length);
  expect(ids.sort()).toEqual(drawn.map(({ id }) => id).sort());
});

it("fails an oversized PDF annotation with its later erase; independent commands are not held back", async () => {
  const f = await fixture();
  const { sync, web } = await pdfPage(f);
  f.setOffline(true);
  // Over 4 MiB on its own, then partly erased: the change has nothing to apply to once the create fails.
  const large = fileInk(20, 5000);
  const erased = { ...large, anchor: { ...large.anchor, strokes: large.anchor.strokes.slice(0, 1) } };
  const independent = fileInk();
  await sync.commit([{ items: [large] }]);
  await sync.commit([{ replace: large.id, base: large, items: [erased] }]);
  await sync.commit([{ items: [independent] }]);
  f.setOffline(false);
  const requests = recordWrites(f);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
  expect(await web()).toEqual([independent.id]);
  const journal = await f.replica.read("SELECT type, state, error FROM file_ink_commands ORDER BY sequence");
  expect(journal).toEqual([
    { type: "create", state: "failed", error: "too_large" },
    { type: "change", state: "failed", error: "dependency_failed" },
  ]);
  expect(requests.flatMap(({ commands }) => commands).map(({ annotationId }) => annotationId)).toEqual([independent.id]);
});

it("fails only the PDF command the server refuses as a whole request (400 invalid_input), and what relies on it", async () => {
  const f = await fixture();
  const { pageId, sync, web } = await pdfPage(f);
  f.setOffline(true);
  const before = fileInk();
  await sync.commit([{ items: [before] }]);
  const bad = fileInk();
  await sync.commit([{ items: [bad] }]);
  // A journalled command the server cannot accept: its annotation ID is not a UUID, so any request that carries it
  // gets 400 invalid_input before anything is applied.
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "file_ink_commands" }, "UPDATE file_ink_commands SET annotation_id = 'not-a-uuid' WHERE annotation_id = ?", [bad.id]);
  });
  const reopened = new FileInkSync(await f.relaunch(), pageId, f.transports.annotations);
  await reopened.load();
  const after = fileInk();
  await reopened.commit([{ items: [after] }]);
  f.setOffline(false);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  expect((await web()).sort()).toEqual([before.id, after.id].sort());
  const failed = await f.replica.read("SELECT annotation_id, error FROM file_ink_commands WHERE state = 'failed'");
  expect(failed).toEqual([{ annotation_id: "not-a-uuid", error: "rejected" }]);
});

it("does not send the undo of a PDF erase the server refused: the drawing is not duplicated", async () => {
  const f = await fixture();
  const { fileId, sync } = await pdfPage(f);
  const drawn = fileInk();
  await sync.commit([{ items: [drawn] }]);
  await sync.sync();
  f.setOffline(true);
  // Offline: erase the whole annotation, then undo. The undo draws it again under a new ID.
  const base = sync.getSnapshot().items.find(({ id }) => id === drawn.id);
  await sync.commit([{ replace: drawn.id, base, items: [] }]);
  const undo = { ...base, id: randomUUID() };
  await sync.commit([{ items: [undo], restore: drawn.id }]);
  const later = fileInk();
  await sync.commit([{ items: [later] }]);
  f.setOffline(false);
  // Meanwhile the web recolours it, after the iPad's last read, so the server refuses the erase as stale. (A web edit
  // before that read is taken into the erase's base revision today; the next change to PDF sync handles that case.)
  const requests = [];
  const real = f.transports.annotations.write;
  vi.spyOn(f.transports.annotations, "write").mockImplementation(async (...args) => {
    if (!requests.length) f.ok(await f.browser.patch(`/api/attachments/${fileId}/annotations/${drawn.id}`, { baseRev: 1, color: "green" }));
    requests.push({ commands: args[3] });
    return real(...args);
  });
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
  const remote = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations;
  expect(remote.map(({ id, color }) => [id, color]).sort()).toEqual(
    [
      [drawn.id, "green"],
      [later.id, "blue"],
    ].sort(),
  );
  // The undo never went to the server, not even in the erase's own request.
  expect(requests.flatMap(({ commands }) => commands).map(({ annotationId }) => annotationId)).not.toContain(undo.id);
  const failed = await f.replica.read("SELECT type, error FROM file_ink_commands WHERE state = 'failed' ORDER BY sequence");
  expect(failed).toEqual([
    { type: "delete", error: "stale_base" },
    { type: "create", error: "dependency_failed" },
  ]);
});

it("sends a PDF backlog the server accepts in one request in one request, so a web edit is not overwritten", async () => {
  const f = await fixture();
  const { sync, fileId } = await pdfPage(f);
  const first = fileInk();
  await sync.commit([{ items: [first] }]);
  await sync.sync();
  f.setOffline(true);
  // Native data over the anchor's field limit: the server refuses this command on its own. Together with the next
  // two, the body is within the server's 4 MiB, inside its last 64 KiB.
  const padded = (length) => {
    const item = fileInk();
    return { ...item, anchor: { ...item.anchor, native: { format: "pencilkit", data: "A".repeat(length) } } };
  };
  await sync.commit([{ items: [padded(3_900_000)] }]);
  await sync.commit([{ items: [padded(260_000)] }]);
  await sync.commit([{ replace: first.id, base: first, items: [{ ...first, color: "red" }] }]);
  f.setOffline(false);
  // The web edits the annotation after the iPad's last read. Had the backlog been split, the refusal in the first
  // request would make the iPad read again and send its edit on top of the web's.
  const requests = [];
  const real = f.transports.annotations.write;
  vi.spyOn(f.transports.annotations, "write").mockImplementation(async (pageId, incarnation, file, commands, beforeSend) => {
    if (!requests.length) f.ok(await f.browser.patch(`/api/attachments/${fileId}/annotations/${first.id}`, { baseRev: 1, color: "green" }));
    requests.push({ bytes: Buffer.byteLength(JSON.stringify({ pageId, incarnation, file, commands })) });
    return real(pageId, incarnation, file, commands, beforeSend);
  });
  await sync.sync();
  expect(requests).toHaveLength(1);
  expect(requests[0].bytes).toBeGreaterThan(4 * 1024 * 1024 - 64 * 1024);
  const { color, rev } = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations.find(({ id }) => id === first.id);
  expect({ color, rev }).toEqual({ color: "green", rev: 2 });
});

const htmlError = (status) => ({ status, headers: { "content-type": "text/html" }, body: "<html><body><h1>" + status + " Proxy error</h1></body></html>" });
const inkWrite = (request) => request.method === "POST" && /\/(ops|annotations\/batch)$/.test(request.url);

it("splits requests a proxy in front of the server refuses with 413 and a body that is not the server's JSON", async () => {
  const f = await fixture();
  const surface = await whiteboard(f);
  const pdf = await pdfPage(f);
  f.setOffline(true);
  const drawn = Array.from({ length: 6 }, () => stroke());
  for (const item of drawn) await surface.sync.commit(surface.board.id, [{ items: [item] }]);
  const inked = Array.from({ length: 6 }, () => fileInk());
  for (const item of inked) await pdf.sync.commit([{ items: [item] }]);
  f.setOffline(false);
  // The proxy refuses any ink write carrying more than two operations or commands, with its own HTML page.
  const sizes = [];
  f.setProxy((request) => {
    if (request.method !== "POST" || !/\/(ops|annotations\/batch)$/.test(request.url)) return undefined;
    const count = (request.body.match(/"(opId|annotationId)"/g) ?? []).length;
    sizes.push(count);
    if (count <= 2) return undefined;
    return { status: 413, headers: { "content-type": "text/html" }, body: "<html><body><h1>413 Request Entity Too Large</h1></body></html>" };
  });
  await surface.sync.sync();
  await pdf.sync.sync();
  expect(surface.sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(pdf.sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await surface.web()).map(({ id }) => id).sort()).toEqual(drawn.map(({ id }) => id).sort());
  expect((await pdf.web()).sort()).toEqual(inked.map(({ id }) => id).sort());
  expect(sizes.filter((count) => count > 2).length).toBeGreaterThan(0);
});

for (const status of [413, 400])
  it(`keeps Whiteboard and PDF ink queued through a proxy's ${status} page, shows it as not synced, and sends it once the proxy lets it through`, async () => {
    const f = await fixture();
    const board = await whiteboard(f);
    const pdf = await pdfPage(f);
    f.setOffline(true);
    const drawn = Array.from({ length: 10 }, (_, i) => stroke(i));
    for (const item of drawn) await board.sync.commit(board.board.id, [{ items: [item] }]);
    const inked = Array.from({ length: 6 }, () => fileInk());
    for (const item of inked) await pdf.sync.commit([{ items: [item] }]);
    // A maintenance page or a proxy fault: every ink write gets the proxy's own page, not the server's JSON.
    f.setProxy((request) => (inkWrite(request) ? htmlError(status) : undefined));
    f.setOffline(false);
    const settled = await Promise.allSettled([board.sync.sync(), pdf.sync.sync()]);
    // The sync fails with an error that is not "offline" or "throttled": the page shows "Not synced: kept on this
    // iPad" and the next sync tries again. Nothing is moved to recovery.
    for (const result of settled) {
      expect(result.status).toBe("rejected");
      expect(result.reason).toBeInstanceOf(SurfaceUnavailable);
      // Not "offline" or "throttled", which isTransient (ink/sync/runtime.ts) keeps off screen.
      expect(result.reason.reason).toBe("proxy");
    }
    expect(board.sync.getSnapshot()).toMatchObject({ pending: 10, failed: 0 });
    expect(pdf.sync.getSnapshot()).toMatchObject({ pending: 6, failed: 0 });
    f.setProxy(null);
    await board.sync.sync();
    await pdf.sync.sync();
    expect(board.sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    expect(pdf.sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
    expect((await board.web()).map(({ id }) => id).sort()).toEqual(drawn.map(({ id }) => id).sort());
    expect((await pdf.web()).sort()).toEqual(inked.map(({ id }) => id).sort());
  });

it("waits behind a proxy limit lower than the server's: what fits goes, the rest stays queued until the limit is raised", async () => {
  const f = await fixture();
  const { sync, board, web } = await whiteboard(f);
  f.setOffline(true);
  const small = stroke();
  await sync.commit(board.id, [{ items: [small] }]);
  const big = [bigStroke(), bigStroke(), bigStroke(), bigStroke(), bigStroke()];
  await sync.commit(board.id, [{ items: big }]);
  const after = stroke(9);
  await sync.commit(board.id, [{ items: [after] }]);
  // Like nginx's default: bodies over 1 MiB get the proxy's 413 page.
  let limit = 1024 * 1024;
  f.setProxy((request) => (inkWrite(request) && Buffer.byteLength(request.body) > limit ? htmlError(413) : undefined));
  f.setOffline(false);
  await expect(sync.sync()).rejects.toMatchObject({ reason: "proxy" });
  expect(sync.getSnapshot()).toMatchObject({ pending: 2, failed: 0 });
  expect((await web()).map(({ id }) => id)).toEqual([small.id]);
  // Tried again on the next sync, still waiting.
  await expect(sync.sync()).rejects.toMatchObject({ reason: "proxy" });
  expect(sync.getSnapshot()).toMatchObject({ pending: 2, failed: 0 });
  limit = 64 * 1024 * 1024;
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect((await web()).map(({ id }) => id).sort()).toEqual([small, ...big, after].map(({ id }) => id).sort());
});

it("still sends a later edit of a PDF annotation whose earlier command was applied but answered id_reused", async () => {
  const f = await fixture();
  const { sync, fileId } = await pdfPage(f);
  const drawn = fileInk(3);
  await sync.commit([{ items: [drawn] }]);
  await sync.sync();
  const shown = sync.getSnapshot().items.find(({ id }) => id === drawn.id);
  await sync.commit([{ replace: drawn.id, base: shown, items: [{ ...shown, anchor: { ...shown.anchor, strokes: shown.anchor.strokes.slice(0, 2) } }] }]);
  // The server applies the erase but its reply is lost.
  const real = f.transports.annotations.write;
  vi.spyOn(f.transports.annotations, "write").mockImplementationOnce(async (...args) => {
    await real(...args);
    throw new SurfaceUnavailable("offline");
  });
  await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  vi.restoreAllMocks();
  // Offline: 15 other drawings, then a second erase on the same annotation, in a later request than the re-sent first.
  f.setOffline(true);
  const others = Array.from({ length: 15 }, () => fileInk());
  for (const item of others) await sync.commit([{ items: [item] }]);
  const shown2 = sync.getSnapshot().items.find(({ id }) => id === drawn.id);
  await sync.commit([{ replace: drawn.id, base: shown2, items: [{ ...shown2, anchor: { ...shown2.anchor, strokes: shown2.anchor.strokes.slice(0, 1) } }] }]);
  f.setOffline(false);
  await sync.sync();
  // The re-sent first erase is answered id_reused (its base revision is worked out again after the read; the next
  // change to PDF sync keeps it). It was applied, so the second erase is not failed with it, and it arrives.
  const journal = await f.replica.read("SELECT type, state, error FROM file_ink_commands ORDER BY sequence");
  expect(journal).toEqual([{ type: "change", state: "failed", error: "id_reused" }]);
  const remote = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations;
  expect(remote).toHaveLength(16);
  expect(remote.find(({ id }) => id === drawn.id).anchor.strokes).toHaveLength(1);
});

it("still sends a later edit of a PDF annotation whose create was applied but is re-sent from a new session", async () => {
  const f = await fixture();
  const { pageId, sync, fileId } = await pdfPage(f);
  const drawn = fileInk(3);
  await sync.commit([{ items: [drawn] }]);
  // The server applies the create but its reply is lost; then the iPad signs in again.
  const real = f.transports.annotations.write;
  vi.spyOn(f.transports.annotations, "write").mockImplementationOnce(async (...args) => {
    await real(...args);
    throw new SurfaceUnavailable("offline");
  });
  await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  vi.restoreAllMocks();
  f.setOffline(true);
  const others = Array.from({ length: 16 }, () => fileInk());
  for (const item of others) await sync.commit([{ items: [item] }]);
  const shown = sync.getSnapshot().items.find(({ id }) => id === drawn.id);
  await sync.commit([{ replace: drawn.id, base: shown, items: [{ ...shown, anchor: { ...shown.anchor, strokes: shown.anchor.strokes.slice(0, 1) } }] }]);
  f.setOffline(false);
  const transports = await f.signInAgain();
  // The read cursor belongs to the old session (the server answers 400 invalid_cursor); start the read over.
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "file_ink_reads" }, "UPDATE file_ink_reads SET cursor = '' WHERE page_id = ?", [pageId]);
  });
  const reopened = new FileInkSync(await f.relaunch(), pageId, transports.annotations);
  await reopened.sync();
  const journal = await f.replica.read("SELECT type, state, error FROM file_ink_commands ORDER BY sequence");
  expect(journal).toEqual([{ type: "create", state: "failed", error: "session_mismatch" }]);
  const remote = f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations;
  expect(remote).toHaveLength(17);
  expect(remote.find(({ id }) => id === drawn.id).anchor.strokes).toHaveLength(1);
});

it("still sends what relies on a surface operation that was applied but answered operation_id_reused", async () => {
  const f = await fixture();
  const { pageId, sync, board, web } = await whiteboard(f);
  const drawn = stroke();
  const opId = await sync.commit(board.id, [{ items: [drawn] }]);
  // The server applies the stroke but its reply is lost.
  const real = f.transports.surfaces.ops;
  vi.spyOn(f.transports.surfaces, "ops").mockImplementationOnce(async (...args) => {
    await real(...args);
    throw new SurfaceUnavailable("offline");
  });
  await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  vi.restoreAllMocks();
  f.setOffline(true);
  const piece = stroke(5);
  await sync.commit(board.id, [{ replace: drawn.id, items: [piece] }]);
  // The journalled operation no longer matches its receipt (as a bug would leave it): the server answers
  // operation_id_reused, which still means it holds a receipt for that ID, so the stroke is there.
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET mutations = replace(mutations, '200]', '201]') WHERE op_id = ?", [opId]);
  });
  const reopened = new SurfaceInkSync(await f.relaunch(), pageId, f.transports.surfaces);
  f.setOffline(false);
  await reopened.sync();
  const failed = await f.replica.read("SELECT op_id, error FROM surface_ink_ops WHERE state = 'failed'");
  expect(failed).toEqual([{ op_id: opId, error: "operation_id_reused" }]);
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  expect((await web()).map(({ id }) => id)).toEqual([piece.id]);
});
