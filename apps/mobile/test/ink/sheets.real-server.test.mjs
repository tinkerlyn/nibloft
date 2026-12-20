// Notebook sheets on the iPad against the real server: adding, inserting, moving, choosing paper, deleting and
// undoing, online and offline. Every sheet operation reaches the server exactly once, also when the app is killed
// between sending and the reply; strokes are never lost because of a sheet operation; a refusal lands in Changes not
// sent with its reason and can be discarded; a body the server keeps in a newer version is never written to.
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it as test, vi } from "vitest";
import { mobileGeneration } from "../../../server/src/mobile/commands/generation.ts";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { discardRefusedInk, discardSetAsideInk, groupRefusedInk, readRefusedInk } from "../../src/ink/sync/refused";
import { quietSyncError, SheetRefused, strokeItems, SurfaceInkSync, SurfaceUnavailable } from "../../src/ink/sync/surface";
import { inkTransports } from "../../src/ink/sync/transport";
import { keyBetween } from "../../src/reuse/surface";
import { replaceCatalog } from "../../src/sync/catalog";
import { ReplicaManager } from "../../src/storage/manager";
import { page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const realNow = Date.now.bind(Date);
const it = (name, fn) => test(name, fn, 120_000);

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const surfaces = JSON.parse(readFileSync(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
const strokeData = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;
const stroke = (dx = 0) => ({ id: randomUUID(), payload: { data: strokeData, transform: [1, 0, 0, 1, 100 + dx, 200] } });

async function fixture() {
  let skew = 0;
  const { startConnectionServers } = await import("../connection/real-server.mjs");
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const db = instance.app.db;
  const ok = (response, status = 200) => {
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true } }));
  const workspaceId = (await browser.get("/api/workspaces")).json().workspaces.find((w) => w.role === "owner").id;

  /** One iPad signed in to the account, with its own replica on disk. */
  async function device(name) {
    let offline = false;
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
        return local.transport(request);
      },
      crypto: {
        randomToken: () => randomBytes(32).toString("base64url"),
        pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
      },
      clock: () => ({ elapsedMs: performance.now() + skew, wallMs: Date.now(), bootId: "ink-sheets-" + name }),
    });
    const profile = await client.connectServer(instance.issuer);
    const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
    const root = await makeTestTempDir("nibloft-ink-sheets-");
    cleanup.push(() => removeTestTempDir(root));
    const manager = new ReplicaManager(nodeSql, nodeFiles(root));
    manager.registerUnsentWork(pendingSurfaceInk);
    manager.registerUnsentWork(pendingFileInk);
    const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
    let replica = await manager.open(replicaIdentity);
    cleanup.push(() => replica.close());
    const transports = inkTransports(client, identity, async () => mobileGeneration(db));
    return {
      transports,
      get replica() {
        return replica;
      },
      grant(id) {
        return replaceCatalog(
          replica,
          "session",
          { incarnation: mobileGeneration(db), seq: "1", frameCount: 2, proof: "x".repeat(43) },
          [
            { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
            { ...page(id, workspaceId), pageType: "notebook" },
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
      open(pageId) {
        return new SurfaceInkSync(replica, pageId, transports.surfaces);
      },
      /** What Changes not sent lists for this iPad. */
      refused() {
        return replica.readSnapshot(readRefusedInk);
      },
    };
  }

  const ipad = await device("a");
  /**
   * Sync, moving every clock a minute on whenever the server's read budget runs out, as waiting would. Date.now drives
   * the server's budget; the clients' clocks add the same skew.
   */
  async function syncThroughThrottle(sync) {
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    for (let attempt = 0; ; attempt++) {
      try {
        return await sync.sync();
      } catch (error) {
        if (!(error instanceof SurfaceUnavailable) || error.reason !== "throttled" || attempt > 10) throw error;
        skew += 61_000;
      }
    }
  }
  return { browser, db, instance, workspaceId, ok, ipad, device, syncThroughThrottle };
}

/** A Notebook opened online once on the iPad, so its first sheet exists locally. */
async function notebook(f, ipad = f.ipad) {
  const pageId = f.ok(await f.browser.post("/api/pages", { workspaceId: f.workspaceId, pageType: "notebook", title: "Lecture" })).page.id;
  await ipad.grant(pageId);
  const sync = ipad.open(pageId);
  await sync.sync();
  const [first] = sync.scopes();
  expect(first).toMatchObject({ kind: "sheet", paper: { kind: "ruled" } });
  return { pageId, sync, first: first.id };
}

/** What the server stores: every sheet in order with its tombstone, paper, revision and live item count. */
function stored(f, pageId) {
  return f.db.$client
    .prepare(
      `SELECT s.id, s.deleted_at IS NOT NULL AS deleted, s.order_key, s.paper, s.rev,
         (SELECT count(*) FROM surface_items i WHERE i.scope = s.pk AND i.deleted_at IS NULL) AS items
       FROM surface_scopes s JOIN surface_heads h ON s.head = h.pk WHERE h.page_id = ? ORDER BY s.order_key, s.id`,
    )
    .all(pageId)
    .map((row) => ({ ...row, deleted: !!row.deleted, paper: row.paper ? JSON.parse(row.paper) : null }));
}
const live = (f, pageId) => stored(f, pageId).filter((sheet) => !sheet.deleted);
const liveIds = (f, pageId) => live(f, pageId).map(({ id }) => id);
const receipts = (f, pageId) =>
  f.db.$client.prepare("SELECT count(*) AS n FROM surface_receipts r JOIN surface_heads h ON r.head = h.pk WHERE h.page_id = ?").get(pageId).n;

/** One operation from the browser, as the web Notebook sends it. */
async function fromBrowser(f, pageId, ...mutations) {
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  const body = f.ok(
    await f.browser.post(`/api/pages/${pageId}/surface/ops`, {
      operations: [{ opId: randomUUID(), incarnation: manifest.epoch.incarnation, generation: manifest.epoch.generation, baseSeq: manifest.seq, mutations }],
    }),
  );
  return body.results[0];
}
const webScope = async (f, pageId, id) => f.ok(await f.browser.get(`/api/pages/${pageId}/surface`)).scopes.find((scope) => scope.id === id);

/** Record every operation request and its results. */
function recordOps(ipad) {
  const requests = [];
  const real = ipad.transports.surfaces.ops;
  vi.spyOn(ipad.transports.surfaces, "ops").mockImplementation(async (pageId, operations, beforeSend) => {
    const entry = { operations };
    requests.push(entry);
    entry.results = await real(pageId, operations, beforeSend);
    return entry.results;
  });
  return requests;
}

it("adds, inserts, moves, re-papers, deletes and undoes online; the browser reads each change", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  // A notebook keeps at least one sheet, as in the browser.
  await expect(sync.deleteSheet(first)).rejects.toEqual(new SheetRefused("last_sheet"));
  expect(sync.getSnapshot().pending).toBe(0);
  const second = await sync.addSheet();
  await sync.sync();
  expect(liveIds(f, pageId)).toEqual([first, second]);
  // Insert between them, as "Insert a sheet after" on the first.
  const middle = await sync.addSheet(first);
  await sync.sync();
  expect(liveIds(f, pageId)).toEqual([first, middle, second]);
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual([first, middle, second]);
  // Move the last sheet to the top.
  await sync.moveSheet(second, 0);
  await sync.sync();
  expect(liveIds(f, pageId)).toEqual([second, first, middle]);
  // Grid paper keeps nothing of the ruled margin and takes the browser's default spacing.
  await sync.setPaper(middle, "grid");
  await sync.sync();
  expect((await webScope(f, pageId, middle)).paper).toEqual({ kind: "grid", spacing: 23.81 });
  // Delete, then Undo: the sheet comes back where it was.
  const opId = await sync.deleteSheet(first);
  await sync.sync();
  expect(liveIds(f, pageId)).toEqual([second, middle]);
  await sync.undoDelete(first, opId);
  await sync.sync();
  expect(liveIds(f, pageId)).toEqual([second, first, middle]);
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual([second, first, middle]);
});

it("copies the whole paper to an inserted sheet, fields this app does not know included", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const rev = (await webScope(f, pageId, first)).rev;
  const paper = { kind: "grid", spacing: 20, texture: "linen" };
  expect((await fromBrowser(f, pageId, { op: "updateScope", id: first, baseRev: rev, paper })).outcome).toBe("applied");
  await sync.sync();
  const inserted = await sync.addSheet(first);
  const appended = await sync.addSheet();
  await sync.sync();
  expect((await webScope(f, pageId, inserted)).paper).toEqual(paper);
  expect((await webScope(f, pageId, appended)).paper).toEqual(paper);
});

it("adds a sheet at the end after a last sheet whose order key the generator did not make", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const odd = randomUUID();
  expect((await fromBrowser(f, pageId, { op: "addScope", scope: { id: odd, kind: "sheet", order: "z", height: 1414.2, paper: { kind: "ruled" } } })).outcome).toBe(
    "applied",
  );
  await sync.sync();
  const appended = await sync.addSheet();
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(liveIds(f, pageId)).toEqual([first, odd, appended]);
});

it("queues every sheet operation offline, shows it at once, keeps it through a force quit and sends each once", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  f.ipad.setOffline(true);
  const second = await sync.addSheet();
  const third = await sync.addSheet(first);
  await sync.moveSheet(second, 0);
  await sync.setPaper(third, "dotted");
  const drawn = stroke();
  await sync.commit(third, [{ items: [drawn] }]);
  const doomed = await sync.addSheet();
  await sync.deleteSheet(doomed);
  // Shown at once, in the order the browser will show.
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual([second, first, third]);
  expect(sync.getSnapshot().scopes.find(({ id }) => id === third).paper.kind).toBe("dotted");
  await expect(sync.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  expect(liveIds(f, pageId)).toEqual([first]);

  const reopened = f.ipad.open(pageId);
  await f.ipad.relaunch();
  const after = f.ipad.open(pageId);
  await after.load();
  expect(after.getSnapshot().scopes.map(({ id }) => id)).toEqual([second, first, third]);
  expect(after.getSnapshot().pending).toBe(7);
  void reopened;

  f.ipad.setOffline(false);
  const requests = recordOps(f.ipad);
  await after.sync();
  expect(after.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const sent = requests.flatMap(({ operations }) => operations);
  expect(new Set(sent.map(({ opId }) => opId)).size).toBe(sent.length);
  expect(sent).toHaveLength(7);
  for (const op of sent) for (const mutation of op.mutations) expect(mutation).not.toHaveProperty("expect");
  expect(liveIds(f, pageId)).toEqual([second, first, third]);
  expect(stored(f, pageId).find(({ id }) => id === doomed)).toMatchObject({ deleted: true });
  expect(live(f, pageId).find(({ id }) => id === third)).toMatchObject({ items: 1, paper: { kind: "dotted", spacing: 23.81 } });
  expect(after.getSnapshot().scopes.map(({ id }) => id)).toEqual([second, first, third]);
});

it("applies sheet operations and strokes exactly once when the app is killed between sending and the reply", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const kept = await sync.addSheet();
  await sync.sync();
  f.ipad.setOffline(true);
  const added = await sync.addSheet(first);
  await sync.moveSheet(kept, 0);
  await sync.setPaper(added, "blank");
  const drawn = [stroke(1), stroke(2)];
  await sync.commit(added, [{ items: [drawn[0]] }]);
  await sync.commit(first, [{ items: [drawn[1]] }]);
  const deleted = await sync.addSheet();
  await sync.commit(deleted, [{ items: [stroke(5)] }]);
  await sync.deleteSheet(deleted);
  const undone = await sync.addSheet();
  const undo = await sync.deleteSheet(undone);
  await sync.undoDelete(undone, undo);
  f.ipad.setOffline(false);
  const journalText = async () =>
    new Map((await f.ipad.replica.read("SELECT op_id, mutations FROM surface_ink_ops WHERE page_id = ?", [pageId])).map((row) => [row.op_id, row.mutations]));
  // Rows written in another, equivalent JSON form (as another build might): freezing must not rewrite them.
  await f.ipad.replica.write(function* (tx) {
    const rows = yield* tx.all("SELECT op_id, mutations FROM surface_ink_ops WHERE page_id = ?", [pageId]);
    for (const row of rows)
      yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET mutations = ? WHERE op_id = ?", [JSON.stringify(JSON.parse(row.mutations), null, 1), row.op_id]);
  });
  const textBefore = await journalText();

  // Every request reaches the server and is applied; every reply is lost; the app is killed.
  const real = f.ipad.transports.surfaces.ops;
  const delivered = [];
  vi.spyOn(f.ipad.transports.surfaces, "ops").mockImplementation(async (id, operations, beforeSend) => {
    await real(id, operations, beforeSend);
    delivered.push(...operations);
    throw new Error("lost");
  });
  await expect(sync.sync()).rejects.toThrow("lost");
  vi.restoreAllMocks();
  expect(delivered.length).toBeGreaterThan(0);
  const applied = stored(f, pageId);
  const appliedReceipts = receipts(f, pageId);
  // Freezing leaves every row's stored mutations text as it was, except a delete's, which gains its checked itemSeq.
  const textAfter = await journalText();
  for (const op of delivered) {
    if (!textAfter.has(op.opId)) continue;
    if (op.mutations.some(({ op: kind }) => kind === "deleteScope")) expect(textAfter.get(op.opId)).not.toBe(textBefore.get(op.opId));
    else expect(textAfter.get(op.opId)).toBe(textBefore.get(op.opId));
  }

  await f.ipad.relaunch();
  const reopened = f.ipad.open(pageId);
  const requests = recordOps(f.ipad);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const results = requests.flatMap(({ results }) => results);
  const resent = requests.flatMap(({ operations }) => operations);
  // What reached the server before the kill goes out again with the same IDs and is answered from its receipt.
  for (const op of delivered) expect(resent.find(({ opId }) => opId === op.opId)).toEqual(op);
  expect(results.filter(({ replayed }) => replayed).map(({ opId }) => opId)).toEqual(delivered.map(({ opId }) => opId));
  const replayedOnly = results.every(({ replayed }) => replayed);
  if (replayedOnly) {
    expect(stored(f, pageId)).toEqual(applied);
    expect(receipts(f, pageId)).toBe(appliedReceipts);
  }
  const sheets = stored(f, pageId);
  expect(sheets.filter(({ id }) => id === added)).toHaveLength(1);
  expect(liveIds(f, pageId)).toEqual([kept, first, added, undone]);
  expect(sheets.find(({ id }) => id === deleted)).toMatchObject({ deleted: true, items: 1 });
  expect(sheets.find(({ id }) => id === added)).toMatchObject({ items: 1, paper: { kind: "blank" } });
  expect(sheets.find(({ id }) => id === first)).toMatchObject({ items: 1 });
  expect(reopened.getSnapshot().scopes.map(({ id }) => id)).toEqual([kept, first, added, undone]);
});

it("keeps strokes drawn on a sheet the browser deleted first: the refusal is listed in Changes not sent and can be discarded", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const gone = await sync.addSheet();
  const other = await sync.addSheet();
  await sync.sync();
  f.ipad.setOffline(true);
  await sync.moveSheet(gone, 0);
  await sync.setPaper(gone, "grid");
  const lost = stroke(3);
  await sync.commit(gone, [{ items: [lost] }]);
  const safe = stroke(4);
  await sync.commit(other, [{ items: [safe] }]);
  const rev = (await webScope(f, pageId, gone)).rev;
  expect((await fromBrowser(f, pageId, { op: "deleteScope", id: gone, baseRev: rev, baseItemSeq: 0 })).outcome).toBe("applied");

  f.ipad.setOffline(false);
  await sync.sync();
  // The stroke on the other sheet arrives; nothing lands on the deleted sheet and it stays deleted.
  expect(live(f, pageId).find(({ id }) => id === other)).toMatchObject({ items: 1 });
  expect(stored(f, pageId).find(({ id }) => id === gone)).toMatchObject({ deleted: true, items: 0 });
  expect(liveIds(f, pageId)).toEqual([first, other]);
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual([first, other]);
  expect(sync.getSnapshot().pending).toBe(0);
  // The move, the paper and the stroke are kept on the iPad, each with its reason, never retried on their own. The
  // paper change was based on the moved sheet's revision, so it fails with the move.
  const refused = await f.ipad.refused();
  expect(refused.map(({ ops, error }) => [ops, error])).toEqual([
    [["updateScope"], "scope_deleted"],
    [["updateScope"], "dependency_failed"],
    [["create"], "scope_deleted"],
  ]);
  expect(refused[0]).toMatchObject({ pageId, moves: true, detached: false });
  expect(refused[1]).toMatchObject({ paper: "grid" });
  expect(sync.getSnapshot().failed).toBe(3);
  const strokeRow = await f.ipad.replica.read("SELECT mutations FROM surface_ink_ops WHERE sequence = ?", [refused[2].sequence]);
  expect(JSON.parse(strokeRow[0].mutations)[0].item.id).toBe(lost.id);
  // A sync does not send them again.
  const requests = recordOps(f.ipad);
  await sync.sync();
  expect(requests.flatMap(({ operations }) => operations)).toEqual([]);
  // Discard removes exactly one entry and the page's count follows.
  await discardRefusedInk(f.ipad.replica, refused[0].sequence, pageId);
  await vi.waitFor(() => expect(sync.getSnapshot().failed).toBe(2));
  expect((await f.ipad.refused()).map(({ sequence }) => sequence)).toEqual([refused[1].sequence, refused[2].sequence]);
});

it("refuses a move of a sheet the browser moved first, and still sends the strokes", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const second = await sync.addSheet();
  const third = await sync.addSheet();
  await sync.sync();
  f.ipad.setOffline(true);
  await sync.moveSheet(third, 0);
  const drawn = stroke();
  await sync.commit(third, [{ items: [drawn] }]);
  const scope = await webScope(f, pageId, third);
  expect((await fromBrowser(f, pageId, { op: "updateScope", id: third, baseRev: scope.rev, order: second < first ? "Z" : "a0V" })).outcome).toBe("applied");
  const browserOrder = liveIds(f, pageId);
  f.ipad.setOffline(false);
  await sync.sync();
  expect(liveIds(f, pageId)).toEqual(browserOrder);
  expect(live(f, pageId).find(({ id }) => id === third)).toMatchObject({ items: 1 });
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual(browserOrder);
  expect((await f.ipad.refused()).map(({ ops, error, moves }) => [ops, error, moves])).toEqual([[["updateScope"], "rev_mismatch", true]]);
});

it("converges when two iPads reorder the same notebook offline", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const second = await sync.addSheet();
  const third = await sync.addSheet();
  const fourth = await sync.addSheet();
  await sync.sync();
  const other = await f.device("b");
  await other.grant(pageId);
  const syncB = other.open(pageId);
  await syncB.sync();
  expect(syncB.scopes().map(({ id }) => id)).toEqual([first, second, third, fourth]);

  f.ipad.setOffline(true);
  other.setOffline(true);
  await sync.moveSheet(fourth, 0); // A: 4 1 2 3
  await syncB.moveSheet(first, 3); // B: 2 3 4 1
  await syncB.moveSheet(fourth, 0); // B also moves 4, which A moved: one of the two moves of 4 is refused
  f.ipad.setOffline(false);
  other.setOffline(false);
  await sync.sync();
  await syncB.sync();
  await sync.sync();
  const order = liveIds(f, pageId);
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual(order);
  expect(syncB.getSnapshot().scopes.map(({ id }) => id)).toEqual(order);
  expect(order[0]).toBe(fourth);
  expect(order.at(-1)).toBe(first);
  expect(sync.getSnapshot().failed + syncB.getSnapshot().failed).toBe(1);
  expect((await other.refused()).map(({ error }) => error)).toEqual(["rev_mismatch"]);
});

it("says a notebook keeps one sheet when two iPads delete the last two sheets", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const second = await sync.addSheet();
  await sync.sync();
  const other = await f.device("b");
  await other.grant(pageId);
  const syncB = other.open(pageId);
  await syncB.sync();
  f.ipad.setOffline(true);
  other.setOffline(true);
  await sync.deleteSheet(first);
  await syncB.deleteSheet(second);
  f.ipad.setOffline(false);
  other.setOffline(false);
  await sync.sync();
  await syncB.sync();
  expect(liveIds(f, pageId)).toEqual([second]);
  expect((await other.refused()).map(({ ops, error }) => [ops, error])).toEqual([[["deleteScope"], "invalid_input"]]);
  expect(syncB.getSnapshot().scopes.map(({ id }) => id)).toEqual([second]);
});

it("sends unsent strokes before deleting their sheet, so Undo brings the sheet back with them", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const doomed = await sync.addSheet();
  await sync.sync();
  f.ipad.setOffline(true);
  const drawn = [stroke(1), stroke(2)];
  for (const item of drawn) await sync.commit(doomed, [{ items: [item] }]);
  expect(sync.getSnapshot().unsent).toEqual({ [doomed]: 2 });
  const opId = await sync.deleteSheet(doomed);
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual([first]);
  f.ipad.setOffline(false);
  const requests = recordOps(f.ipad);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const sent = requests.flatMap(({ operations }) => operations).map(({ mutations }) => mutations[0].op);
  expect(sent).toEqual(["create", "create", "deleteScope"]);
  expect(stored(f, pageId).find(({ id }) => id === doomed)).toMatchObject({ deleted: true, items: 2 });
  await sync.undoDelete(doomed, opId);
  await sync.sync();
  expect(live(f, pageId).find(({ id }) => id === doomed)).toMatchObject({ items: 2 });
  await sync.sync();
  expect(strokeItems(sync.getSnapshot().items, doomed).map(({ id }) => id).sort()).toEqual(drawn.map(({ id }) => id).sort());
});

it("re-sends a delete checked after its strokes went out, byte for byte, when the app is killed before the reply", async () => {
  const f = await fixture();
  const { pageId, sync } = await notebook(f);
  const doomed = await sync.addSheet();
  await sync.sync();
  f.ipad.setOffline(true);
  await sync.commit(doomed, [{ items: [stroke()] }]);
  await sync.deleteSheet(doomed);
  f.ipad.setOffline(false);
  // The stroke goes out and is acknowledged; the delete is then checked against the fresh read, carries its itemSeq,
  // reaches the server and is applied, and its reply is lost.
  const real = f.ipad.transports.surfaces.ops;
  const delivered = [];
  vi.spyOn(f.ipad.transports.surfaces, "ops").mockImplementation(async (id, operations, beforeSend) => {
    const results = await real(id, operations, beforeSend);
    if (!operations.some(({ mutations }) => mutations.some(({ op }) => op === "deleteScope"))) return results;
    delivered.push(...operations);
    throw new Error("lost");
  });
  await expect(sync.sync()).rejects.toThrow("lost");
  vi.restoreAllMocks();
  expect(delivered).toHaveLength(1);
  expect(delivered[0].mutations[0].baseItemSeq).toBeGreaterThan(0);
  await f.ipad.relaunch();
  const reopened = f.ipad.open(pageId);
  const requests = recordOps(f.ipad);
  await reopened.sync();
  expect(requests.flatMap(({ operations }) => operations)).toEqual(delivered);
  expect(requests.flatMap(({ results }) => results)).toMatchObject([{ outcome: "applied", replayed: true }]);
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(stored(f, pageId).find(({ id }) => id === doomed)).toMatchObject({ deleted: true, items: 1 });
});

it("restores a sheet on Undo when its delete reached the server but the reply was lost", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  const second = await sync.addSheet();
  await sync.sync();
  const opId = await sync.deleteSheet(second);
  const real = f.ipad.transports.surfaces.ops;
  vi.spyOn(f.ipad.transports.surfaces, "ops").mockImplementationOnce(async (id, operations, beforeSend) => {
    await real(id, operations, beforeSend);
    throw new Error("lost");
  });
  await expect(sync.sync()).rejects.toThrow("lost");
  expect(stored(f, pageId).find(({ id }) => id === second)).toMatchObject({ deleted: true });
  await sync.undoDelete(second, opId);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(liveIds(f, pageId)).toEqual([first, second]);
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toEqual([first, second]);
});

it("takes a queued delete out of the queue on Undo before it was sent", async () => {
  const f = await fixture();
  const { pageId, sync } = await notebook(f);
  const second = await sync.addSheet();
  await sync.sync();
  f.ipad.setOffline(true);
  const opId = await sync.deleteSheet(second);
  expect(sync.getSnapshot().pending).toBe(1);
  await sync.undoDelete(second, opId);
  expect(sync.getSnapshot().pending).toBe(0);
  f.ipad.setOffline(false);
  const requests = recordOps(f.ipad);
  await sync.sync();
  expect(requests).toEqual([]);
  expect(live(f, pageId).map(({ id, rev }) => [id, rev]).find(([id]) => id === second)[1]).toBe(1);
});

it("does not delete a sheet someone else drew on in the meantime; the delete is listed in Changes not sent", async () => {
  const f = await fixture();
  const { pageId, sync } = await notebook(f);
  const shared = await sync.addSheet();
  await sync.sync();
  f.ipad.setOffline(true);
  await sync.deleteSheet(shared);
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  void manifest;
  const theirs = randomUUID();
  expect(
    (await fromBrowser(f, pageId, { op: "create", item: { id: theirs, scopeId: shared, type: "stroke", order: "a0", payload: { data: strokeData } } }))
      .outcome,
  ).toBe("applied");
  f.ipad.setOffline(false);
  await sync.sync();
  expect(live(f, pageId).find(({ id }) => id === shared)).toMatchObject({ items: 1 });
  expect(sync.getSnapshot().scopes.map(({ id }) => id)).toContain(shared);
  expect(strokeItems(sync.getSnapshot().items, shared).map(({ id }) => id)).toEqual([theirs]);
  expect((await f.ipad.refused()).map(({ ops, error }) => [ops, error])).toEqual([[["deleteScope"], "scope_changed"]]);
});

it("refuses a sheet over the limit on the iPad, and keeps one the server refuses, with its strokes, in Changes not sent", async () => {
  const f = await fixture();
  const { pageId, sync } = await notebook(f);
  // The browser fills the notebook to one below the limit of 500 live sheets.
  const manifest = f.ok(await f.browser.get(`/api/pages/${pageId}/surface`));
  let order = manifest.scopes[0].order;
  const added = [];
  for (let i = 0; i < 498; i++) {
    order = keyBetween(order, null);
    added.push({ op: "addScope", scope: { id: randomUUID(), kind: "sheet", order, height: 1414.2, paper: { kind: "ruled" } } });
  }
  expect((await fromBrowser(f, pageId, ...added)).outcome).toBe("applied");
  // The iPad reads each sheet once, within the server's budget of 120 reads a minute: the first open takes minutes.
  await f.syncThroughThrottle(sync);
  expect(sync.getSnapshot().scopes).toHaveLength(499);

  // Offline the iPad adds the 500th and draws on it; meanwhile the browser adds its own 500th.
  f.ipad.setOffline(true);
  const mine = await sync.addSheet();
  await sync.commit(mine, [{ items: [stroke()] }]);
  await expect(sync.addSheet()).rejects.toEqual(new SheetRefused("full"));
  order = keyBetween(order, null);
  expect((await fromBrowser(f, pageId, { op: "addScope", scope: { id: randomUUID(), kind: "sheet", order, height: 1414.2, paper: { kind: "ruled" } } })).outcome).toBe(
    "applied",
  );
  f.ipad.setOffline(false);
  await f.syncThroughThrottle(sync);
  expect(live(f, pageId)).toHaveLength(500);
  expect(stored(f, pageId).some(({ id }) => id === mine)).toBe(false);
  expect(sync.getSnapshot()).toMatchObject({ pending: 0, failed: 2 });
  expect((await f.ipad.refused()).map(({ ops, error }) => [ops, error])).toEqual([
    [["addScope"], "limit_exceeded"],
    [["create"], "dependency_failed"],
  ]);
  await expect(sync.addSheet()).rejects.toEqual(new SheetRefused("full"));
});

it("sets queued sheet work aside when the notebook was restored to an earlier version (a stale epoch), and lists it", async () => {
  const f = await fixture();
  const { pageId, sync } = await notebook(f);
  f.ipad.setOffline(true);
  const added = await sync.addSheet();
  await sync.commit(added, [{ items: [stroke()] }]);
  f.db.$client.prepare("UPDATE surface_heads SET generation = generation + 1 WHERE page_id = ?").run(pageId);
  const before = stored(f, pageId);
  f.ipad.setOffline(false);
  const requests = recordOps(f.ipad);
  await expect(sync.sync()).rejects.toThrow("Reopen this page");
  expect(requests.flatMap(({ operations }) => operations)).toEqual([]);
  expect(stored(f, pageId)).toEqual(before);
  const refused = await f.ipad.refused();
  expect(refused.map(({ ops, detached }) => [ops, detached])).toEqual([
    [["addScope"], true],
    [["create"], true],
  ]);
  // Changes not sent shows the page once, with the count.
  expect(groupRefusedInk(refused)).toEqual([{ pageId, count: 2 }]);
  // A fresh open reads the restored notebook and sends nothing.
  const fresh = f.ipad.open(pageId);
  await fresh.sync();
  expect(fresh.getSnapshot().pending).toBe(0);
  expect(fresh.getSnapshot().scopes.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
  // One Discard removes the page's set-aside work, and nothing else.
  await fresh.commit(fresh.scopes()[0].id, [{ items: [stroke(9)] }]);
  await discardSetAsideInk(f.ipad.replica, pageId);
  expect(await f.ipad.refused()).toEqual([]);
  expect(fresh.getSnapshot().pending).toBe(1);
  expect(await f.ipad.replica.read("SELECT count(*) AS n FROM surface_ink_ops WHERE page_id = ?", [pageId])).toEqual([{ n: 1 }]);
  expect(await f.ipad.replica.read("SELECT * FROM ink_recovery")).toEqual([]);
});

it("still sends a stroke-only queue an older build froze before sheet operations existed", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  f.ipad.setOffline(true);
  const drawn = [stroke(1), stroke(2), stroke(3)];
  for (const item of drawn) await sync.commit(first, [{ items: [item] }]);
  // The older build froze the first two and journalled the third unfrozen, in its own row format.
  const { epoch, seq } = sync.getSnapshot().manifest;
  const frozen = { incarnation: epoch.incarnation, generation: epoch.generation, baseSeq: seq };
  await f.ipad.replica.write(function* (tx) {
    yield* tx.run(
      { table: "surface_ink_ops" },
      "UPDATE surface_ink_ops SET frozen = ? WHERE page_id = ? AND sequence IN (SELECT sequence FROM surface_ink_ops WHERE page_id = ? ORDER BY sequence LIMIT 2)",
      [JSON.stringify(frozen), pageId, pageId],
    );
  });
  const rows = await f.ipad.replica.read("SELECT op_id, mutations, frozen FROM surface_ink_ops WHERE page_id = ? ORDER BY sequence", [pageId]);
  const old = rows.slice(0, 2).map((row) => ({ opId: row.op_id, ...frozen, mutations: JSON.parse(row.mutations) }));
  f.ipad.setOffline(false);
  await f.ipad.relaunch();
  const reopened = f.ipad.open(pageId);
  const requests = recordOps(f.ipad);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  const sent = requests.flatMap(({ operations }) => operations);
  expect(sent.slice(0, 2)).toEqual(old);
  expect(sent).toHaveLength(3);
  expect(live(f, pageId).find(({ id }) => id === first)).toMatchObject({ items: 3 });
});

it("never writes to a notebook the server keeps in a newer version; it shows it read-only and keeps the queue", async () => {
  const f = await fixture();
  const { pageId, sync, first } = await notebook(f);
  f.ipad.setOffline(true);
  const second = await sync.addSheet();
  await sync.commit(first, [{ items: [stroke()] }]);
  f.db.$client.prepare("UPDATE surface_heads SET schema_version = 2 WHERE page_id = ?").run(pageId);
  const before = stored(f, pageId);
  const beforeReceipts = receipts(f, pageId);
  f.ipad.setOffline(false);
  const ops = vi.spyOn(f.ipad.transports.surfaces, "ops");
  const refusal = await sync.sync().catch((error) => error);
  expect(refusal).toMatchObject({ reason: "unsupported" });
  // The page shows the localized read-only line, not this error's English text.
  expect(quietSyncError(refusal)).toBe(true);
  expect(ops).not.toHaveBeenCalled();
  expect(sync.getSnapshot()).toMatchObject({ unsupported: true, editable: false, pending: 2, failed: 0 });
  await expect(sync.addSheet()).rejects.toMatchObject({ reason: "unsupported" });
  await expect(sync.setPaper(first, "grid")).rejects.toMatchObject({ reason: "unsupported" });
  // A gesture under way when the 409 arrived is journalled and waits with the rest; nothing is sent.
  const late = stroke(7);
  await sync.commit(first, [{ items: [late] }]);
  expect(sync.getSnapshot().pending).toBe(3);
  await expect(sync.sync()).rejects.toMatchObject({ reason: "unsupported" });
  expect(ops).not.toHaveBeenCalled();
  expect(stored(f, pageId)).toEqual(before);
  expect(receipts(f, pageId)).toBe(beforeReceipts);
  expect(await f.ipad.refused()).toEqual([]);
  // Discard never removes queued work, even when asked for it.
  const [queued] = await f.ipad.replica.read("SELECT sequence FROM surface_ink_ops WHERE page_id = ? ORDER BY sequence", [pageId]);
  await discardRefusedInk(f.ipad.replica, queued.sequence, pageId);
  expect(await f.ipad.replica.read("SELECT count(*) AS n FROM surface_ink_ops WHERE page_id = ?", [pageId])).toEqual([{ n: 3 }]);

  // Once the server speaks version 1 again (an update of the body, say), the queue goes out as it was.
  f.db.$client.prepare("UPDATE surface_heads SET schema_version = 1 WHERE page_id = ?").run(pageId);
  vi.restoreAllMocks();
  const requests = recordOps(f.ipad);
  await sync.sync();
  expect(sync.getSnapshot()).toMatchObject({ unsupported: false, editable: true, pending: 0, failed: 0 });
  expect(liveIds(f, pageId)).toEqual([first, second]);
  const sent = requests.flatMap(({ operations }) => operations).flatMap(({ mutations }) => mutations);
  expect(sent.map((mutation) => mutation.op)).toEqual(["addScope", "create", "create"]);
  expect(sent[2].item.id).toBe(late.id);
  expect(live(f, pageId).find(({ id }) => id === first)).toMatchObject({ items: 2 });
});
