import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { startMobileGeneration } from "../../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../../server/test/helpers.ts";
import { ConnectionClient } from "../../../src/connection/client";
import { DocumentDrafts } from "../../../src/document/drafts";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import { documentRemoteWire, PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { documentUpdateWire } from "../../../src/document/edit/send";
import { DocumentSessions } from "../../../src/document/edit/session";
import { blockText } from "../../../src/document/input/protocol";
import { DownloadQueue } from "../../../src/downloads/queue";
import { downloadWire } from "../../../src/downloads/wire";
import { ReplicaManager } from "../../../src/storage/manager";
import { SyncEngine } from "../../../src/sync";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import { connectionTransport } from "../../../src/sync/wire";
import { startConnectionServers } from "../../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { scanReplica } from "./replica-scan";
import { ViewModel } from "./view";
import { saveBody } from "../../search/fixtures";
import { readCatalogState } from "../../../src/sync/catalog";

/**
 * The editing session against the real server: the update, snapshot and changes routes, the catalog and the
 * download queue. The sessions' timers run on a manual clock that `advance` moves with the server's.
 */

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const sqlite = instance.app.db.$client;
  const root = makeTestTempDir("nibloft-document-session-");
  cleanup.push(() => removeTestTempDir(root));
  const wall = Date.now.bind(Date);
  let offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
  const member = await inviteUser(instance.app, browser, { name: "Writer", email: "writer@example.test", password: "writer-password" });
  const memberId = await member.id();
  const workspaceId = ok(await browser.post("/api/workspaces", { name: "Notes" })).workspace.id;
  ok(await browser.put(`/api/workspaces/${workspaceId}/members`, { userId: memberId, role: "editor" }));

  const requests = [];
  /** Every update request the server answered: its updates' bytes and the error code it refused with, if any. */
  const updateRequests = [];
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
      const path = new URL(request.url).pathname;
      const kind = ["updates", "snapshot", "changes"].find((name) => path.endsWith(`/documents/${name}`));
      if (kind) requests.push(kind);
      const response = await local.transport(request);
      if (kind === "updates") {
        const refusal = response.status === 200 ? undefined : JSON.parse(response.body).error;
        updateRequests.push({ updates: JSON.parse(request.body).updates.map(({ update }) => update), refusal });
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now() + offset, wallMs: Date.now(), bootId: "document-session" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, member.cookie));
  const updates = documentUpdateWire(client, identity);
  const remote = documentRemoteWire(client, identity);
  const newId = () => uuid7(randomBytes(16), Date.now());
  const mono = () => performance.now() + offset;

  // The sessions' timers: they run when `advance` passes their time.
  const timers = new Set();
  const manual = {
    setTimeout: (run, ms) => {
      const timer = { run, at: mono() + ms };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => void timers.delete(timer),
  };
  const quiet = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  async function tick() {
    for (;;) {
      const [next] = [...timers].filter(({ at }) => at <= mono()).sort((a, b) => a.at - b.at);
      if (!next) break;
      timers.delete(next);
      next.run();
      await quiet();
    }
  }

  /** The iPad, its replica in `directory`. `kill` abandons it without closing, as a killed process would. */
  async function device(directory = join(root, "ipad")) {
    const files = nodeFiles(directory);
    const manager = new ReplicaManager(nodeSql, files);
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const replica = await manager.open({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
    cleanup.push(() => replica.close().catch(() => undefined));
    let alive = true;
    const engine = SyncEngine.open(replica, {
      transport: connectionTransport(client, identity),
      randomBytes,
      now: () => Date.now(),
      digest: async (value) => createHash("sha256").update(value).digest(),
      jitter: () => 0.5,
    });
    const drafts = new DocumentDrafts(
      replica,
      () => alive,
      newId,
      () => true,
      () => Date.now(),
      mono,
    );
    const context = {
      wire: updates,
      online: () => alive,
      refresh: async () => {
        if (alive) await engine.sync();
      },
    };
    const queue = new DownloadQueue(replica, {
      wire: downloadWire(client, identity),
      now: () => Date.now(),
      freeBytes: async () => 8 * 1024 ** 3,
      network: () => "online",
      account: () => alive,
      randomId: files.randomId,
      digest: files.digest,
    });
    cleanup.push(async () => {
      queue.stop();
      await queue.settled().catch(() => undefined);
    });
    const sessions = new DocumentSessions({
      replica,
      drafts,
      downloads: queue,
      wire: remote,
      available: () => alive,
      active: () => alive,
      newId,
      tracking: { user: { id: memberId, name: "Writer" }, now: () => Date.now() },
      refresh: context.refresh,
      timers: manual,
      clock: mono,
    });
    cleanup.push(async () => sessions.destroy());

    /** Lets the download queue, the session and the journal finish what they started. */
    async function settle(pageId) {
      for (let round = 0; round < 3; round++) {
        await tick();
        await sessions.poller.settled();
        await queue.settled();
        await sessions.session(pageId)?.settled();
        await drafts.journal.settled();
        await quiet();
      }
    }

    /** A pane with the display a Swift view would hold. */
    function open(pageId) {
      let view;
      const acks = [];
      let sequence = 0;
      const pane = sessions.open(pageId, (delivery) => {
        if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
        else view?.receive(delivery);
        if (delivery.type === "acks") acks.push(...delivery.acks);
      });
      return {
        text: () => (view?.blocks ?? []).map(blockText),
        /** Types at the end of the text block at `index`, or of the last one. */
        type(text, index) {
          const blocks = view.blocks;
          const block = blocks[index ?? blocks.length - 1];
          pane.receive({
            type: "edits",
            revision: view.revision,
            edits: [{ sequence: ++sequence, edit: { type: "insert", at: { block: block.ref, offset: blockText(block).length }, text } }],
          });
          return acks.at(-1);
        },
        close: () => pane.close(),
      };
    }

    return {
      replica,
      engine,
      drafts,
      sessions,
      queue,
      open,
      settle,
      state: (pageId) => sessions.session(pageId)?.state,
      flush: async () => {
        await drafts.journal.settled();
        await drafts.sender.flush(context);
      },
      recovered: (pageId) => replica.readSnapshot((tx) => readRecoveredText(tx, pageId)),
      rows: (pageId) => replica.read("SELECT origin, acknowledged FROM document_updates WHERE page_id = ? ORDER BY sequence", [pageId]),
      kill() {
        alive = false;
        files.invalidate();
        sessions.destroy();
      },
    };
  }

  function serverText(pageId) {
    const { state } = sqlite.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId);
    const doc = new Doc();
    try {
      if (state?.length) applyUpdate(doc, state);
      return doc.getXmlFragment("default").toString();
    } finally {
      doc.destroy();
    }
  }

  return {
    browser,
    sqlite,
    instance,
    workspaceId,
    memberId,
    requests,
    updateRequests,
    device,
    serverText,
    /** Moves the client's and the server's clocks, then runs the sessions' timers that came due. */
    async advance(ms) {
      offset += ms;
      await tick();
    },
    tick,
    async page(ipad, text = "Written on the web") {
      const id = await browser.createPage(workspaceId, "Journal");
      ok(await browser.put(`/api/pages/${id}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] } }));
      expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
      return id;
    },
    /** A browser adds a paragraph through the server's Document route, merged into the stored body. */
    append: async (pageId, text) =>
      ok(await browser.post(`/api/pages/${pageId}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] } })),
    state: (pageId) => sqlite.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId).state,
    rollback: (pageId, state) => sqlite.prepare("UPDATE pages SET content_state = ? WHERE id = ?").run(state, pageId),
    rotate: () => {
      sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
      startMobileGeneration(sqlite, join(instance.dataDir, "nibloft.db"));
    },
  };
}

const count = (text, needle) => text.split(needle).length - 1;

it("opens a page, journals and sends typing, merges a browser's edit on the next probe, and survives a kill", async () => {
  const f = await fixture();
  let ipad = await f.device();
  const id = await f.page(ipad);
  // The session holds the page's download: the queue fetches the body, and the session opens from it.
  let pane = ipad.open(id);
  await ipad.settle(id);
  expect(ipad.state(id)).toEqual({ status: "open", readOnly: null });
  expect(pane.text()).toEqual(["Written on the web"]);

  expect(pane.type(" and on the iPad")).toMatchObject({ status: "applied" });
  await ipad.flush();
  expect(count(f.serverText(id), "Written on the web and on the iPad")).toBe(1);
  expect((await ipad.rows(id)).every(({ acknowledged }) => acknowledged === 1)).toBe(true);
  // After its own send the page asks for a snapshot directly, without a probe first, and finds nothing else.
  let before = f.requests.length;
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  expect(f.requests.slice(before)).toEqual(["snapshot"]);
  expect((await ipad.rows(id)).filter(({ origin }) => origin === "remote")).toEqual([]);

  // A browser adds a paragraph; the next probe finds the change and merges it with a state-vector snapshot.
  await f.append(id, "Added in the browser");
  before = f.requests.length;
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  expect(f.requests.slice(before)).toEqual(["changes", "snapshot"]);
  expect(pane.text()).toEqual(["Written on the web and on the iPad", "Added in the browser"]);

  // Typing into the merged paragraph, journaled but not sent, survives a kill.
  expect(pane.type(" then typed", 1)).toMatchObject({ status: "applied" });
  await ipad.drafts.journal.settled();
  ipad.kill();
  ipad = await f.device();
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.queue.pin({ kind: "page", id }, true);
  await ipad.queue.settled();
  pane = ipad.open(id);
  await ipad.settle(id);
  expect(pane.text()).toEqual(["Written on the web and on the iPad", "Added in the browser then typed"]);
  await ipad.flush();
  const text = f.serverText(id);
  expect(count(text, "Written on the web and on the iPad")).toBe(1);
  expect(count(text, "Added in the browser then typed")).toBe(1);
  expect(await ipad.replica.read("SELECT * FROM document_edits")).toEqual([]);
  pane.close();
}, 90_000);

it("an open page with no changes makes one request every 10 seconds", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  ipad.open(id);
  await ipad.settle(id);
  const before = f.requests.length;
  for (let i = 0; i < 6; i++) {
    await f.advance(PROBE_INTERVAL);
    await ipad.settle(id);
  }
  expect(f.requests.slice(before)).toEqual(Array(6).fill("changes"));
}, 90_000);

it("after a restore to a new generation, reopens from the restored body with what the iPad typed and had not sent", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const pane = ipad.open(id);
  await ipad.settle(id);
  const backup = f.state(id);
  expect(pane.type(" typed after the backup")).toMatchObject({ status: "applied" });
  await ipad.drafts.journal.settled();
  f.rollback(id, backup);
  f.rotate();
  // The catalog shows the new generation: the session closes its document and waits for the sender to reconcile.
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.settle(id);
  await f.advance(61_000);
  await ipad.flush();
  await ipad.settle(id);
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  expect(ipad.state(id)).toEqual({ status: "open", readOnly: null });
  expect(pane.text()).toEqual(["Written on the web typed after the backup"]);
  await ipad.flush();
  expect(count(f.serverText(id), "Written on the web typed after the backup")).toBe(1);
  expect(await ipad.replica.read("SELECT * FROM document_edits")).toEqual([]);
}, 90_000);

it("when access is revoked while a pane is open, ends the session and keeps the original edit locked", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad, "Owner wrote qzxserverword here");
  const pane = ipad.open(id);
  await ipad.settle(id);
  expect(pane.type(" kvwipadword")).toMatchObject({ status: "applied" });
  await ipad.drafts.journal.settled();
  ok(await f.browser.delete(`/api/workspaces/${f.workspaceId}/members/${f.memberId}`));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.settle(id);
  expect(ipad.state(id)).toEqual({ status: "ended" });
  expect(pane.type("x")).toMatchObject({ status: "refused", reason: "read-only" });
  expect(await ipad.recovered(id)).toBeUndefined();
  expect(await ipad.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: id }]);
  expect(await scanReplica(ipad.replica, ["qzxserverword"])).toEqual([]);
  // Nothing more is asked of the server for the page.
  const before = f.requests.length;
  await f.advance(PROBE_INTERVAL * 3);
  await ipad.settle(id);
  expect(f.requests.slice(before)).toEqual([]);
}, 90_000);

// The server refuses the typed row ahead of the journaled row it needs. The sender's repair holds the same server
// state, from the iPad's remote row, and the journaled row is deleted in the write that puts the repair first
// (`serverStateFirst`); otherwise the same update is accepted under two IDs. The fake-server test of the same case is
// in session.test.ts.
it("sends the server state the server lost once, also when a row typed on it waits in front of it", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const pane = ipad.open(id);
  await ipad.settle(id);
  const backup = f.state(id);
  // A browser adds a paragraph; the iPad pulls it and types into it. Nothing is sent yet.
  await f.append(id, "Added in the browser");
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  expect(pane.text()).toEqual(["Written on the web", "Added in the browser"]);
  expect(pane.type(" then typed", 1)).toMatchObject({ status: "applied" });
  await ipad.drafts.journal.settled();
  // The server loses the paragraph, as a server that stopped before saving it would, and saves a later change: the next
  // probe finds the page changed, and its snapshot lacks what the iPad pulled. The session journals that part again,
  // behind the typed row that builds on it.
  f.rollback(id, backup);
  await f.append(id, "Later");
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  expect((await ipad.rows(id)).filter(({ origin, acknowledged }) => origin === "local" && !acknowledged)).toHaveLength(2);
  await ipad.flush();
  // Each round of a refusal for a missing dependency waits before the rows go again.
  await f.advance(5_000);
  await ipad.flush();
  await ipad.settle(id);
  const text = f.serverText(id);
  expect(count(text, "Added in the browser then typed")).toBe(1);
  expect(await ipad.replica.read("SELECT * FROM document_edits")).toEqual([]);
  // The server refuses the typed row ahead of the row it needs: the update route checks each update in order.
  expect(f.updateRequests[0]?.refusal).toBe("document_dependencies_missing");
  // What the server lost is sent once: never the same bytes under two IDs.
  const accepted = f.updateRequests.filter(({ refusal }) => !refusal).flatMap(({ updates }) => updates);
  expect(accepted.length - new Set(accepted).size).toBe(0);
}, 90_000);

// Seed 61243 of session.random, reduced; the fake-server test of the same name is in session.test.ts. The person types
// into browser text the server has not kept; moving the page to the trash purges the iPad's copy of that text (the
// body and the remote row) and keeps the typed row; then the server loses the text. The real update route refuses the
// row for a missing dependency, as the fake one does, and neither the snapshot nor the iPad holds what it was typed
// into. At the third refusal the row becomes recovery text, and the session opens again on the server's copy.
it("offers typing as recovery text when what it was typed into is gone from the server and from the iPad's copy", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const pane = ipad.open(id);
  await ipad.settle(id);
  const backup = f.state(id);
  await f.append(id, "Added in the browser");
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  expect(pane.text()).toEqual(["Written on the web", "Added in the browser"]);
  expect(pane.type(" then typed", 1)).toMatchObject({ status: "applied" });
  await ipad.drafts.journal.settled();
  expect(f.updateRequests).toEqual([]);
  ok(await f.browser.delete(`/api/pages/${id}`));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.settle(id);
  expect(ipad.state(id)).toEqual({ status: "ended" });
  expect(await ipad.rows(id)).toEqual([{ origin: "local", acknowledged: 0 }]);
  f.rollback(id, backup);
  ok(await f.browser.post(`/api/pages/${id}/restore`, {}));
  // The catalog lists the page again on the first pull after its throttle.
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.settle(id);
  expect(await ipad.replica.read("SELECT * FROM document_trash")).toEqual([]);
  for (const wait of [0, 5_000, 10_000]) {
    await f.advance(wait);
    await ipad.flush();
    await ipad.settle(id);
  }
  expect(f.updateRequests.map(({ refusal }) => refusal)).toEqual(Array(3).fill("document_dependencies_missing"));
  expect(await ipad.recovered(id)).toBe(" then typed");
  expect(await ipad.rows(id)).toEqual([]);
  expect(ipad.state(id)).toEqual({ status: "open", readOnly: null });
  expect(pane.text()).toEqual(["Written on the web"]);
  expect(count(f.serverText(id), "then typed")).toBe(0);
}, 90_000);

// The third review's R1 against the real server. The download queue stores a newer body that holds "Added"; the
// browser then adds "More" after it, which the session pulls as a remote row; the person types into "More". The
// stored body becomes unreadable and the server loses both paragraphs, with the editor closed. The iPad's stored copy
// builds on text that no copy holds: the repair sends only what the server can place, so the rounds end at the third
// refusal with the typing as recovery text, instead of journaling "More" again in every round.
it("ends the refusal rounds when the stored copy builds on text that no copy holds", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  let pane = ipad.open(id);
  await ipad.settle(id);
  const backup = f.state(id);
  await f.append(id, "Added");
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  // The download queue stores a newer body holding "Added", as it does for a held page whose version moved.
  const withAdded = f.state(id);
  await ipad.replica.write(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    yield* saveBody(tx, id, withAdded, catalog.watermark.incarnation);
  });
  // A new build drops the remote rows the body covers.
  pane.close();
  await ipad.settle(id);
  pane = ipad.open(id);
  await ipad.settle(id);
  await f.append(id, "More");
  await f.advance(PROBE_INTERVAL);
  await ipad.settle(id);
  expect(pane.text()).toEqual(["Written on the web", "Added", "More"]);
  expect(pane.type(" typed", 2)).toMatchObject({ status: "applied" });
  await ipad.drafts.journal.settled();
  pane.close();
  await ipad.settle(id);
  await ipad.replica.write((tx) =>
    tx.run({ table: "download_pages", key: id }, "UPDATE download_pages SET reason = 'body_unavailable' WHERE page_id = ?", [id]),
  );
  f.rollback(id, backup);
  const unsent = [];
  for (let i = 0; i < 12; i++) {
    await f.advance(i === 0 ? 0 : 10_000);
    await ipad.flush();
    await ipad.settle(id);
    unsent.push((await ipad.rows(id)).filter(({ origin, acknowledged }) => origin === "local" && !acknowledged).length);
  }
  expect(f.updateRequests.map(({ updates, refusal }) => [updates.length, refusal ?? "ok"])).toEqual(Array(3).fill([1, "document_dependencies_missing"]));
  expect(unsent).toEqual([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(await ipad.recovered(id)).toBe(" typed");
  expect(count(f.serverText(id), "typed")).toBe(0);
}, 120_000);
