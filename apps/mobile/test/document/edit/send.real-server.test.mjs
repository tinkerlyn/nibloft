import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { startMobileGeneration } from "../../../../server/src/mobile/changes/generation.ts";
import { Client, inviteUser } from "../../../../server/test/helpers.ts";
import { AccountRecovery } from "../../../src/account/recovery/flow";
import { ConnectionClient } from "../../../src/connection/client";
import { ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import { documentUpdateWire } from "../../../src/document/edit/send";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { DownloadQueue } from "../../../src/downloads/queue";
import { downloadWire } from "../../../src/downloads/wire";
import { ReplicaManager } from "../../../src/storage/manager";
import { replicaMigrations } from "../../../src/storage/migrations";
import { SyncEngine } from "../../../src/sync";
import { base64url, readCatalogState } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import { connectionTransport } from "../../../src/sync/wire";
import { startConnectionServers } from "../../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { scanReplica } from "./replica-scan";

const DAY = 86_400_000;
const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

/**
 * One server, an owner in the browser and a member signed in on the iPad as an editor of a shared space. Every
 * Document update request passes through `hook` and is recorded in `sent`. `advance` moves the clock of the client and
 * of the in-process server together.
 */
async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const sqlite = instance.app.db.$client;
  const root = makeTestTempDir("nibloft-document-journal-");
  cleanup.push(() => removeTestTempDir(root));
  const wall = Date.now.bind(Date);
  let offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
  const member = await inviteUser(instance.app, browser, { name: "Writer", email: "writer@example.test", password: "writer-password" });
  const memberId = await member.id();
  const workspaceId = ok(await browser.post("/api/workspaces", { name: "Notes" })).workspace.id;
  ok(await browser.put(`/api/workspaces/${workspaceId}/members`, { userId: memberId, role: "editor" }));

  const sent = [];
  const snapshots = [];
  let hook;
  let outage;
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
      if (outage?.(path)) throw new ConnectionError("offline");
      if (path.endsWith("/documents/snapshot")) snapshots.push(new URL(request.url).searchParams.get("id"));
      if (!path.endsWith("/documents/updates")) return local.transport(request);
      const body = JSON.parse(request.body);
      const entry = { pageId: body.id, updates: body.updates, status: "not sent" };
      sent.push(entry);
      const forward = async () => {
        const response = await local.transport(request);
        entry.status = response.status;
        entry.code = response.status === 200 ? undefined : JSON.parse(response.body).error;
        return response;
      };
      return hook ? hook(body, forward, entry) : forward();
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now() + offset, wallMs: Date.now(), bootId: "document-journal" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, member.cookie));
  const wire = documentUpdateWire(client, identity);
  let idSkew = 0;
  const newId = () => uuid7(randomBytes(16), Date.now() + idSkew);

  /** Opens the iPad's replica from `directory`. `kill` abandons it without closing, as a killed process would. */
  async function device(directory = join(root, "ipad"), migrations) {
    const files = nodeFiles(directory);
    const manager = new ReplicaManager(nodeSql, files, migrations);
    // As sync/native.ts registers them: they keep a replica holding unsent rows or recovery text from deletion.
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const replica = await manager.open({
      canonicalOrigin: identity.issuer,
      accountId: identity.userId,
      instanceId: identity.instanceId,
    });
    cleanup.push(() => replica.close().catch(() => undefined));
    let alive = true;
    const engine = SyncEngine.open(replica, {
      transport: connectionTransport(client, identity),
      randomBytes,
      now: () => Date.now(),
      digest: async (value) => createHash("sha256").update(value).digest(),
      jitter: () => 0.5,
    });
    // The iPad's wall clock makes its IDs; its monotonic clock, which `advance` moves too, paces its sender.
    const drafts = new DocumentDrafts(replica, () => alive, newId, () => true, () => Date.now() + idSkew, () => performance.now() + offset);
    const context = {
      wire: {
        send: (...args) => {
          if (!alive) throw new ConnectionError("cancelled");
          return wire.send(...args);
        },
        snapshot: wire.snapshot,
      },
      online: () => alive,
      refresh: async () => {
        if (alive) await engine.sync();
      },
    };
    const catalogState = () => replica.readSnapshot(readCatalogState);
    return {
      replica,
      manager,
      engine,
      drafts,
      flush: () => drafts.sender.flush(context),
      /** Downloads the page's body, which also indexes it for search, as pinning it does. */
      async download(pageId) {
        const queue = new DownloadQueue(replica, {
          wire: downloadWire(client, identity),
          now: () => Date.now(),
          freeBytes: async () => 8 * 1024 ** 3,
          network: () => "online",
          account: () => alive,
          randomId: files.randomId,
          digest: files.digest,
        });
        try {
          await queue.pin({ kind: "page", id: pageId }, true);
          await queue.settled();
          expect(queue.getStatuses().get(pageId)).toBe("ready");
        } finally {
          queue.stop();
          await queue.settled();
        }
      },
      recovered: (pageId) => replica.readSnapshot((tx) => readRecoveredText(tx, pageId)),
      kill() {
        alive = false;
        files.invalidate();
      },
      close: async () => {
        alive = false;
        await replica.close();
      },
      catalogState,
      /** Local rows of a page in sequence order. */
      rows: (pageId) =>
        replica.read(
          `SELECT u.operation_id AS id, hex(u.bytes) AS bytes, u.acknowledged, e.dispatched, e.operation_id IS NOT NULL AS edit
           FROM document_updates u LEFT JOIN document_edits e USING (operation_id)
           WHERE u.page_id = ? AND u.origin = 'local' ORDER BY u.sequence`,
          [pageId],
        ),
      head: async (pageId) => (await replica.read("SELECT blocked FROM document_heads WHERE page_id = ?", [pageId]))[0]?.blocked ?? null,
      /** An editing document started from the server's body, as the session would hold it. */
      async editor(pageId) {
        const state = await catalogState();
        const generation = state.watermark.incarnation;
        const doc = new Doc();
        cleanup.push(() => doc.destroy());
        applyUpdate(doc, (await wire.snapshot(pageId, generation)).update, "server");
        const updates = [];
        doc.on("update", (update, origin) => {
          if (origin !== "server") updates.push(update);
        });
        const blocks = doc.getXmlFragment("default");
        const textOf = (needle) => blocks.toArray().find((block) => block.toString().includes(needle)).get(0);
        return {
          doc,
          /** Takes in what the server holds now, as the session does when it receives an update. */
          async receive() {
            applyUpdate(doc, (await wire.snapshot(pageId, generation)).update, "server");
          },
          /** Adds text at the end of the paragraph that holds `needle`, and returns the one update it made. */
          extend(needle, text) {
            const target = textOf(needle);
            target.insert(target.length, text);
            expect(updates).toHaveLength(1);
            return updates.pop();
          },
          /** Enter after `offset` characters of the paragraph that holds `needle`: its tail moves to a new paragraph. */
          split(needle, offset) {
            doc.transact(() => {
              const target = textOf(needle);
              const tail = target.toString().slice(offset);
              target.delete(offset, tail.length);
              const paragraph = new XmlElement("paragraph");
              paragraph.insert(0, [new XmlText(tail)]);
              blocks.insert(blocks.toArray().findIndex((block) => block.get(0) === target) + 1, [paragraph]);
            });
            expect(updates).toHaveLength(1);
            return updates.pop();
          },
          /** Appends a paragraph and returns the one update it made. */
          edit(text) {
            const paragraph = new XmlElement("paragraph");
            paragraph.insert(0, [new XmlText(text)]);
            blocks.push([paragraph]);
            expect(updates).toHaveLength(1);
            return updates.pop();
          },
          queue(update, typed = "") {
            return drafts.journal.queue({ pageId, session: state.session, generation, update, typed });
          },
          type(text) {
            return this.queue(this.edit(text), text);
          },
          text: () => blocks.toString(),
          generation,
        };
      },
    };
  }

  /** The server's stored body as XML, read without the API so that reads never count against the rate limit. */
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
    client,
    sqlite,
    instance,
    identity,
    workspaceId,
    memberId,
    root,
    wire,
    sent,
    snapshots,
    device,
    serverText,
    setHook: (value) => {
      hook = value;
    },
    /** Requests to the paths `value` picks do not reach the server, while it is set. */
    setOutage: (value) => {
      outage = value;
    },
    advance: (ms) => {
      offset += ms;
    },
    skewIds: (ms) => {
      idSkew = ms;
    },
    /** Signs the iPad in again as the same member: a new device session. */
    async signInAgain() {
      const again = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      return client.completeAuthorization(again.handle, await instance.approve(again.authorizeUrl, member.cookie));
    },
    /** Every Document receipt with the device session and restore generation it belongs to. */
    keyedReceipts: () =>
      sqlite
        .prepare(
          "SELECT substr(command_id, 10) AS id, session_id AS session, incarnation FROM mobile_command_receipts WHERE command_id LIKE 'document:%' ORDER BY issued_at, command_id",
        )
        .all(),
    /** The stored body, to put back as a restore from a backup would. */
    state: (pageId) => sqlite.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId).state,
    rollback: (pageId, state) => sqlite.prepare("UPDATE pages SET content_state = ? WHERE id = ?").run(state, pageId),
    receipts: () =>
      sqlite
        .prepare("SELECT substr(command_id, 10) AS id, payload_hash AS hash, outcome FROM mobile_command_receipts WHERE command_id LIKE 'document:%' ORDER BY issued_at, command_id")
        .all(),
    body: (pageId) => sqlite.prepare("SELECT hex(content_state) AS state, updated_at FROM pages WHERE id = ?").get(pageId),
    versions: (pageId) => sqlite.prepare("SELECT count(*) AS n FROM page_snapshots WHERE page_id = ?").get(pageId).n,
    /** A Document the member may edit, with text the server wrote, known to the iPad's catalog. */
    async page(ipad, title = "Journal", text = "Written on the web") {
      const id = await browser.createPage(workspaceId, title);
      const content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
      ok(await browser.put(`/api/pages/${id}/content`, { content }));
      expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
      return id;
    },
    rotate: () => {
      sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
      startMobileGeneration(sqlite, join(instance.dataDir, "nibloft.db"));
    },
  };
}

const lost = () => new ConnectionError("timeout", { delivery: "unknown" });
const ids = (entry) => entry.updates.map(({ id }) => id);

it("merges undispatched editor rows into one row with a new ID before the first request, then acknowledges it", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  const queued = [];
  for (const text of ["One", "Two", "Three"]) queued.push(await editor.type(text));
  expect(await ipad.rows(id)).toMatchObject(queued.map((operation) => ({ id: operation, dispatched: 0, acknowledged: 0 })));
  expect(queued.every((operation) => /^[0-9a-f-]{36}$/.test(operation) && operation[14] === "7")).toBe(true);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  const [merged] = ids(f.sent[0]);
  expect(ids(f.sent[0])).toHaveLength(1);
  expect(queued).not.toContain(merged);
  expect(f.sent[0].status).toBe(200);
  expect(f.serverText(id)).toBe(editor.text());
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ id: merged, acknowledged: 1, dispatched: null })]);
  expect(await ipad.replica.read("SELECT * FROM document_edits")).toEqual([]);
  expect(f.receipts().map(({ id }) => id)).toEqual([merged]);
}, 60_000);

it("resends the same IDs and bytes after a lost reply, and the replay changes neither the body nor the receipts", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  const dropReply = () =>
    f.setHook(async (_body, forward) => {
      f.setHook(undefined);
      await forward();
      throw lost();
    });
  await editor.type("Sent while the reply was lost");
  dropReply();
  await ipad.flush();
  const [first] = f.sent;
  expect(first.status).toBe(200);
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ id: first.updates[0].id, dispatched: 1, acknowledged: 0 })]);
  const body = f.body(id);
  const receipts = f.receipts();
  const versions = f.versions(id);
  expect(receipts.map(({ id }) => id)).toEqual([first.updates[0].id]);
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([200, 200]);
  expect(f.sent[1].updates).toEqual(first.updates);
  expect(f.body(id)).toEqual(body);
  expect(f.receipts()).toEqual(receipts);
  expect(f.versions(id)).toBe(versions);
  expect(f.serverText(id)).toBe(editor.text());
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ acknowledged: 1 })]);

  // Rows typed after a lost reply merge among themselves and go after the dispatched row, which stays unchanged.
  await editor.type("Lost again");
  dropReply();
  await ipad.flush();
  const dispatched = f.sent[2].updates[0];
  await editor.type("Typed after the second loss");
  await editor.type("And more");
  await ipad.flush();
  expect(f.sent[3].updates).toHaveLength(2);
  expect(f.sent[3].updates[0]).toEqual(dispatched);
  expect(f.serverText(id)).toBe(editor.text());
  expect(f.receipts()).toHaveLength(3);
}, 60_000);

/**
 * Each kill point abandons the replica without closing it, reopens it from the same files and sends again. Every
 * point must end with the same server state: the text typed, under exactly one receipt with the first request's ID.
 */
it.each(["written", "dispatched", "sent", "replied", "acknowledged"])(
  "ends in the same server state after a kill once the row is %s",
  async (point) => {
    const f = await fixture();
    let ipad = await f.device();
    const id = await f.page(ipad);
    const editor = await ipad.editor(id);
    await editor.type("First");
    await editor.type("Second");
    const before = await ipad.rows(id);
    const victim = ipad;
    if (point === "dispatched") {
      f.setHook(async () => {
        f.setHook(undefined);
        victim.kill();
        throw lost();
      });
    } else if (point === "sent") {
      f.setHook(async (_body, forward) => {
        f.setHook(undefined);
        await forward();
        victim.kill();
        throw lost();
      });
    } else if (point === "replied") {
      f.setHook(async (_body, forward) => {
        f.setHook(undefined);
        const response = await forward();
        victim.kill();
        return response;
      });
    }
    if (point !== "written") await ipad.flush();
    if (point === "acknowledged") {
      expect((await ipad.rows(id)).map(({ acknowledged }) => acknowledged)).toEqual([1]);
      ipad.kill();
    }
    if (point === "written") ipad.kill();

    ipad = await f.device();
    const reopened = await ipad.rows(id);
    if (point === "written") expect(reopened).toEqual(before);
    else {
      // From the moment of dispatch, the merged row keeps the ID and bytes of the first request.
      expect(reopened).toEqual([expect.objectContaining({ id: f.sent[0].updates[0].id })]);
      expect(Buffer.from(reopened[0].bytes, "hex").toString("base64url")).toBe(f.sent[0].updates[0].update);
      expect(reopened[0]).toMatchObject(
        point === "acknowledged" ? { acknowledged: 1, dispatched: null, edit: 0 } : { acknowledged: 0, dispatched: 1, edit: 1 },
      );
    }
    expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
    await ipad.flush();
    expect(f.sent.length).toBe({ written: 1, dispatched: 2, sent: 2, replied: 2, acknowledged: 1 }[point]);
    for (const entry of f.sent) expect(entry.updates).toEqual(f.sent[0].updates);
    expect(f.serverText(id)).toBe(editor.text());
    expect(f.receipts().map(({ id }) => id)).toEqual([f.sent[0].updates[0].id]);
    expect(await ipad.rows(id)).toEqual([expect.objectContaining({ acknowledged: 1 })]);
    expect(await ipad.replica.read("SELECT * FROM document_edits")).toEqual([]);
  },
  60_000,
);

it("blocks a page as locked on 423, keeps its rows, and sends the same IDs once the catalog shows it unlocked", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  await editor.type("Typed before the lock reached the iPad");
  ok(await f.browser.patch(`/api/pages/${id}`, { locked: true }));
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([423]);
  expect(await ipad.head(id)).toBe("locked");
  const blocked = await ipad.rows(id);
  expect(blocked).toEqual([expect.objectContaining({ id: f.sent[0].updates[0].id, dispatched: 1, acknowledged: 0 })]);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  // The catalog learns of the lock, then of the unlock. Only then is the block cleared.
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  expect(await ipad.head(id)).toBe("locked");
  ok(await f.browser.patch(`/api/pages/${id}`, { locked: false }));
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([423, 200]);
  expect(f.sent[1].updates).toEqual(f.sent[0].updates);
  expect(await ipad.head(id)).toBeNull();
  expect(f.serverText(id)).toBe(editor.text());
}, 60_000);

it("keeps the original IDs after a 404 and resumes after the exact editor check", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  await editor.type("Typed before the page went away for a moment");
  f.setHook(async () => {
    f.setHook(undefined);
    return { status: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not_found" }) };
  });
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual(["not sent"]);
  expect(await ipad.head(id)).toBeNull();
  const kept = await ipad.rows(id);
  expect(kept).toEqual([expect.objectContaining({ id: f.sent[0].updates[0].id, dispatched: 1, acknowledged: 0 })]);
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual(["not sent", 200]);
  expect(f.sent[1].updates).toEqual(f.sent[0].updates);
  expect(await ipad.head(id)).toBeNull();
  expect(f.serverText(id)).toBe(editor.text());
}, 60_000);

it("on 404 for a page in the trash keeps its rows with their IDs, and sends them with the same IDs once it is restored", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  const operation = await editor.type("Typed before the page went to the trash");
  ok(await f.browser.delete(`/api/pages/${id}`));
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([404]);
  // The 404 asked for a catalog refresh: the page left the catalog for the trash, which holds its unsent row.
  expect(await ipad.head(id)).toBeNull();
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ id: operation, dispatched: 1, acknowledged: 0 })]);
  expect(await ipad.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: id }]);
  expect(await ipad.replica.read("SELECT * FROM sync_detached_updates")).toEqual([]);
  expect(await ipad.recovered(id)).toBeUndefined();
  f.advance(61_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  ok(await f.browser.post(`/api/pages/${id}/restore`, {}));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.replica.read("SELECT * FROM document_trash")).toEqual([]);
  f.advance(61_000);
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([404, 200]);
  expect(f.sent[1].updates).toEqual(f.sent[0].updates);
  expect(await ipad.head(id)).toBeNull();
  expect(f.serverText(id)).toBe(editor.text());
  expect(f.receipts().map(({ id: value }) => value)).toEqual([operation]);
  expect(await ipad.recovered(id)).toBeUndefined();
}, 60_000);

it("keeps a shared page’s unsent rows locked when it disappears from the trash", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad, "Journal", "Owner wrote qzxserverword here");
  await ipad.download(id);
  const editor = await ipad.editor(id);
  const split = editor.split("qzxserverword", 6);
  await editor.queue(split, "\n");
  const typed = editor.edit("kvwipadword");
  await editor.queue(typed, "kvwipadword");
  await ipad.drafts.journal.settled();
  ok(await f.browser.delete(`/api/pages/${id}`));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect((await ipad.rows(id)).length).toBe(2);
  expect(await ipad.recovered(id)).toBeUndefined();
  ok(await f.browser.delete(`/api/pages/${id}/permanent`));
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.recovered(id)).toBeUndefined();
  expect(await ipad.rows(id)).toHaveLength(2);
  expect(await ipad.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: id }]);
  expect(await ipad.replica.read("SELECT operation_id FROM sync_detached_updates WHERE page_id = ?", [id])).toEqual([]);
  await ipad.flush();
  expect(f.sent).toEqual([]);
}, 60_000);

it("stops on loss of edit rights without touching the rows, and sends them unchanged once the right returns", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  await editor.type("Typed while the role changed");
  ok(await f.browser.put(`/api/workspaces/${f.workspaceId}/members`, { userId: f.memberId, role: "viewer" }));
  await ipad.flush();
  // The server answers a missing edit right as it answers a missing page.
  expect(f.sent.map(({ status }) => status)).toEqual([404]);
  expect(await ipad.head(id)).toBeNull();
  const kept = await ipad.rows(id);
  expect(kept).toEqual([expect.objectContaining({ id: f.sent[0].updates[0].id, dispatched: 1, acknowledged: 0 })]);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  expect(await ipad.rows(id)).toEqual(kept);
  ok(await f.browser.put(`/api/workspaces/${f.workspaceId}/members`, { userId: f.memberId, role: "editor" }));
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([404, 200]);
  expect(f.sent[1].updates).toEqual(f.sent[0].updates);
  expect(f.serverText(id)).toBe(editor.text());
}, 60_000);

it("after a restore to a new generation, sends the rows the restored body lacks once under new IDs and recovers the rows that cannot integrate", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  const dropReply = () =>
    f.setHook(async (_body, forward) => {
      f.setHook(undefined);
      await forward();
      throw lost();
    });
  const queued = [await editor.type("Accepted before the backup")];
  await ipad.flush();
  queued.push(await editor.type("Applied before the backup"));
  dropReply();
  await ipad.flush();
  const backup = f.state(id);
  queued.push(await editor.type("Applied after the backup"));
  f.advance(61_000);
  dropReply();
  await ipad.flush();
  // A browser adds a paragraph after the backup; this iPad receives it and types into it, then types a new paragraph.
  ok(await f.browser.post(`/api/pages/${id}/content`, { content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Added on the web" }] }] } }));
  await editor.receive();
  queued.push(await editor.queue(editor.extend("Added on the web", " and typed into"), " and typed into"));
  queued.push(await editor.queue(editor.edit("Typed last"), "\nTyped last"));
  expect(f.serverText(id)).toContain("Added on the web");
  f.rollback(id, backup);
  f.rotate();
  const sentBefore = new Set([...queued, ...f.sent.flatMap(ids)]);
  f.advance(61_000);
  await ipad.flush();
  expect(f.sent.at(-1).code).toBe("mobile_generation_changed");
  for (const value of ids(f.sent.at(-1))) sentBefore.add(value);
  const refused = f.sent.length;
  const generation = (await ipad.catalogState()).watermark.incarnation;
  f.advance(61_000);
  await ipad.flush();
  const after = f.sent.slice(refused);
  expect(after.map(({ status }) => status)).toEqual([200]);
  expect(ids(after[0])).toHaveLength(1);
  const [renumbered] = ids(after[0]);
  expect(sentBefore.has(renumbered)).toBe(false);
  // The server holds receipts in the new generation for the new ID only.
  expect(f.keyedReceipts().filter(({ incarnation }) => incarnation === generation).map(({ id: value }) => value)).toEqual([renumbered]);
  const text = f.serverText(id);
  for (const line of ["Written on the web", "Accepted before the backup", "Applied before the backup", "Applied after the backup"]) {
    expect(text.split(line).length - 1, line).toBe(1);
  }
  expect(text).not.toContain("typed into");
  expect(text).not.toContain("Typed last");
  expect(await ipad.recovered(id)).toBe(" and typed into\nTyped last");
  expect(await ipad.replica.read("SELECT * FROM document_edits")).toEqual([]);
  expect(await ipad.replica.read("SELECT operation_id FROM document_updates WHERE page_id = ? AND acknowledged = 0", [id])).toEqual([]);
  expect(await ipad.drafts.read(id)).toEqual({ text: " and typed into\nTyped last", issue: "dependencies", recovered: true });
}, 90_000);

it("after signing in again, reconciles the rows of the earlier session against the downloaded body and what the server acknowledged", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  // The body is downloaded before anything below reaches the server.
  await ipad.download(id);
  const editor = await ipad.editor(id);
  const acknowledged = await editor.type("Acknowledged before signing in again");
  await ipad.flush();
  expect(f.sent.at(-1).status).toBe(200);
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ acknowledged: 1 })]);
  const applied = await editor.type("Applied before signing in again");
  f.setHook(async (_body, forward) => {
    f.setHook(undefined);
    await forward();
    throw lost();
  });
  f.advance(61_000);
  await ipad.flush();
  // Typed at the end of the acknowledged paragraph, which the downloaded body lacks.
  const extended = await editor.queue(editor.extend("Acknowledged before signing in again", " and extended"), " and extended");
  const waiting = await editor.type("Typed before signing in again");
  await ipad.drafts.journal.settled();
  const earlier = (await ipad.catalogState()).session;
  await f.signInAgain();
  expect(await ipad.engine.resumeExpiredSession(earlier)).toMatchObject({ phase: "idle" });
  const session = (await ipad.catalogState()).session;
  expect(session).not.toBe(earlier);
  const before = f.sent.length;
  const snapshots = f.snapshots.length;
  f.advance(61_000);
  await ipad.flush();
  // The downloaded body with the acknowledged row is a complete copy: no snapshot to place the rows. The one read is
  // the one before the send: the last typing is in a paragraph that holds nothing the server holds.
  expect(f.snapshots.length).toBe(snapshots + 1);
  const after = f.sent.slice(before);
  expect(after.map(({ status }) => status)).toEqual([200]);
  const [renumbered] = ids(after[0]);
  expect(ids(after[0])).toHaveLength(1);
  expect([acknowledged, applied, extended, waiting]).not.toContain(renumbered);
  expect(f.keyedReceipts().filter(({ session: value }) => value === session).map(({ id: value }) => value)).toEqual([renumbered]);
  const text = f.serverText(id);
  expect(text.split("Acknowledged before signing in again and extended").length - 1).toBe(1);
  expect(text.split("Applied before signing in again").length - 1).toBe(1);
  expect(text.split("Typed before signing in again").length - 1).toBe(1);
  expect(await ipad.recovered(id)).toBeUndefined();
  expect((await ipad.rows(id)).filter(({ acknowledged: value }) => !value)).toEqual([]);
}, 90_000);

// A row that carries server state is a copy of what the iPad stored, journaled because the server lost it: that copy
// cannot show that the server has the text again. The row goes once under the new session, whether or not it does.
// Signing in again locks a shared page and takes the stored copy until its access is confirmed: it is downloaded again.
it.each([true, false])("after signing in again, sends a row of lost server state exactly once, and a server that holds it (%s) keeps its body as it was", async (holds) => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const backup = f.state(id);
  const paragraphs = ["Written on the web", "Typed in the browser"].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] }));
  ok(await f.browser.put(`/api/pages/${id}/content`, { content: { type: "doc", content: paragraphs } }));
  const generation = (await ipad.catalogState()).watermark.incarnation;
  const lostState = (await f.wire.snapshot(id, generation)).update;
  await ipad.download(id);
  const earlier = (await ipad.catalogState()).session;
  const row = await ipad.drafts.journal.queue({ pageId: id, session: earlier, generation, update: lostState, typed: "", server: true });
  await f.signInAgain();
  expect(await ipad.engine.resumeExpiredSession(earlier)).toMatchObject({ phase: "idle" });
  const { session } = await ipad.catalogState();
  expect(await ipad.replica.read("SELECT 1 FROM document_edit_holds")).toEqual([]);
  expect(await ipad.replica.read("SELECT 1 FROM download_pages WHERE page_id = ?", [id])).toEqual([]);
  await ipad.download(id);
  if (!holds) f.rollback(id, backup);
  const before = { sent: f.sent.length, body: f.body(id), text: f.serverText(id), versions: f.versions(id) };
  f.advance(61_000);
  await ipad.flush();
  f.advance(61_000);
  await ipad.flush();
  const after = f.sent.slice(before.sent);
  expect(after.map(({ status }) => status)).toEqual([200]);
  expect(ids(after[0])).toHaveLength(1);
  expect(ids(after[0])[0]).not.toBe(row);
  expect(after[0].updates[0].update).toBe(base64url(lostState));
  expect(f.keyedReceipts().filter(({ session: value }) => value === session).map(({ id: value }) => value)).toEqual(ids(after[0]));
  expect(f.serverText(id).split("Typed in the browser")).toHaveLength(2);
  if (holds) {
    expect(f.body(id)).toEqual(before.body);
    expect(f.serverText(id)).toBe(before.text);
    expect(f.versions(id)).toBe(before.versions);
  }
  expect((await ipad.rows(id)).filter(({ acknowledged }) => !acknowledged)).toEqual([]);
  expect(await ipad.recovered(id)).toBeUndefined();
}, 90_000);

// Without a stored copy the server's own decides, and it can show that the server has the text again.
it.each([true, false])("after signing in again without a stored copy, a row of lost server state goes only to a server that lacks it (it holds it: %s)", async (holds) => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const backup = f.state(id);
  const paragraphs = ["Written on the web", "Typed in the browser"].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] }));
  ok(await f.browser.put(`/api/pages/${id}/content`, { content: { type: "doc", content: paragraphs } }));
  const { session: earlier, watermark } = await ipad.catalogState();
  const lostState = (await f.wire.snapshot(id, watermark.incarnation)).update;
  await ipad.download(id);
  const whole = f.serverText(id);
  if (!holds) f.rollback(id, backup);
  await ipad.drafts.journal.queue({ pageId: id, session: earlier, generation: watermark.incarnation, update: lostState, typed: "", server: true });
  const locked = [];
  const stop = ipad.replica.subscribe(({ changes }) => locked.push(...changes.filter(({ table }) => table === "document_edit_holds").map(({ key }) => key)));
  await f.signInAgain();
  expect(await ipad.engine.resumeExpiredSession(earlier)).toMatchObject({ phase: "idle" });
  stop();
  expect(locked).toContain(id);
  expect(await ipad.replica.read("SELECT 1 FROM document_edit_holds")).toEqual([]);
  expect(await ipad.replica.read("SELECT 1 FROM download_pages WHERE page_id = ?", [id])).toEqual([]);
  const before = { sent: f.sent.length, body: f.body(id), versions: f.versions(id) };
  for (let i = 0; i < 2; i++) {
    f.advance(61_000);
    await ipad.flush();
  }
  const after = f.sent.slice(before.sent);
  expect(after.map(({ status, updates }) => [status, updates.map(({ update }) => update)])).toEqual(holds ? [] : [[200, [base64url(lostState)]]]);
  if (holds) {
    expect(f.body(id)).toEqual(before.body);
    expect(f.versions(id)).toBe(before.versions);
  }
  expect(f.serverText(id)).toBe(whole);
  expect((await ipad.rows(id)).filter(({ acknowledged }) => !acknowledged)).toEqual([]);
  expect(await ipad.recovered(id)).toBeUndefined();
}, 90_000);

/** A page with text only its owner wrote, downloaded and indexed on the iPad, and two unsent rows: one copies some of that text. */
async function unsentOnServerText(f, ipad) {
  const id = await f.page(ipad, "Private", "Owner wrote qzxserverword here");
  await ipad.download(id);
  expect(await scanReplica(ipad.replica, ["qzxserverword"])).not.toEqual([]);
  const editor = await ipad.editor(id);
  const split = editor.split("qzxserverword", 6);
  await editor.queue(split, "\n");
  const typed = editor.edit("kvwipadword");
  await editor.queue(typed, "kvwipadword");
  await ipad.drafts.journal.settled();
  return { id, split, typed };
}

/** The account recovery export of this replica, parsed. */
async function recoveryExport(ipad, identity) {
  let intent = null;
  const recovery = new AccountRecovery(ipad.manager, { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId }, {
    load: async () => intent,
    save: async (value) => void (intent = value),
    remove: async () => void (intent = null),
  });
  let content = "";
  await recovery.exportBeforeDeletion(async (value) => {
    content = value;
    return true;
  }, String);
  return { recovery, content };
}

it("preserves queued Document bytes and blocks export and discard after grant revocation", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const { id } = await unsentOnServerText(f, ipad);
  const rows = await ipad.rows(id);
  ok(await f.browser.delete(`/api/workspaces/${f.workspaceId}/members/${f.memberId}`));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.recovered(id)).toBeUndefined();
  expect(await ipad.rows(id)).toEqual(rows);
  expect(await ipad.replica.read("SELECT page_id FROM download_pages WHERE page_id = ?", [id])).toEqual([]);
  expect((await recoveryExport(ipad, f.identity)).content).toBe("");
  expect((await ipad.engine.readSidebarSnapshot()).tree.documentRecovery ?? []).toEqual([]);
  expect(await ipad.drafts.read(id)).toBeUndefined();
  await expect(ipad.drafts.discard(id)).rejects.toMatchObject({ code: "forbidden" });
  expect(await ipad.rows(id)).toEqual(rows);
}, 90_000);

it("when the page stops being a Document, recovers the typed text and removes the body", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const { id, split, typed } = await unsentOnServerText(f, ipad);
  // Only a migration or a restore could change a page's type: the API and the database refuse to, so this test lifts
  // the database's guard on its own server.
  f.sqlite.exec("DROP TRIGGER page_type_immutable");
  f.sqlite.prepare("UPDATE pages SET page_type = 'whiteboard' WHERE id = ?").run(id);
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["unsupported_page_type"]);
  expect(await ipad.recovered(id)).toBe("kvwipadword");
  expect(await ipad.rows(id)).toEqual([]);
  expect((await ipad.catalogState()).watermark).toBeDefined();
  expect((await ipad.replica.read("SELECT frame->>'pageType' AS type FROM sync_frames WHERE key = 'page:' || ?", [id]))[0]?.type).toBe("whiteboard");
  expect(await scanReplica(ipad.replica, ["qzxserverword", split, typed])).toEqual([]);
  f.advance(61_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
}, 90_000);

it("keeps mixed Document rows held through terminal account recovery", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const { id } = await unsentOnServerText(f, ipad);
  const kept = await ipad.rows(id);
  expect(kept).toEqual([
    expect.objectContaining({ dispatched: 0, acknowledged: 0 }),
    expect.objectContaining({ dispatched: 0, acknowledged: 0 }),
  ]);
  ok(await f.browser.post("/api/admin/settings/revoke-device-sessions", {}));
  const snapshots = f.snapshots.length;
  await ipad.flush();
  // The rows hold a split, so the sender reads the server before it sends them: that read meets the ended session, and
  // the client makes no request after it.
  expect(f.snapshots.slice(snapshots)).toEqual([id]);
  expect(f.sent).toEqual([]);
  expect(await ipad.rows(id)).toEqual(kept);
  const { recovery } = await recoveryExport(ipad, f.identity);
  await recovery.begin("session_revoked", ipad.replica);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice", scrubbed: true });
  expect(await ipad.recovered(id)).toBeUndefined();
  expect(await ipad.rows(id)).toEqual(kept);
  expect(await ipad.replica.read("SELECT page_id FROM download_pages WHERE page_id = ?", [id])).toEqual([]);
  const share = vi.fn(async () => true);
  expect(await recovery.export(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
}, 90_000);

it("on 409 document_dependencies_missing takes a snapshot each round, waits between rounds, and makes a row nothing can place recovery text at the third", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  // The editor holds a change the journal lost. The next row depends on it, and neither the server nor the iPad's
  // stored copy holds that change.
  editor.edit("Lost before it was journaled");
  await editor.type("Depends on the lost change");
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["document_dependencies_missing"]);
  // Every round waits before the rows go again: 5 seconds, then 10.
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  f.advance(5_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(2);
  f.advance(5_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(2);
  f.advance(5_000);
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(Array(3).fill("document_dependencies_missing"));
  for (const entry of f.sent) expect(entry.updates).toEqual(f.sent[0].updates);
  // The editor's own snapshot, then one for each round.
  expect(f.snapshots.filter((page) => page === id)).toHaveLength(4);
  expect(await ipad.rows(id)).toEqual([]);
  expect(await ipad.recovered(id)).toBe("Depends on the lost change");
  expect(await ipad.head(id)).toBeNull();
  f.advance(60_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(3);
}, 60_000);

it("on 409 document_dependencies_missing sends the session's repair first, once the round's wait has passed", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  // The session holds a change the journal lost. The next row depends on it.
  const missing = editor.edit("Lost before it was journaled");
  await editor.type("Depends on the lost change");
  ipad.drafts.sender.setRepair(id, () => missing);
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["document_dependencies_missing"]);
  expect(f.snapshots.filter((page) => page === id)).toHaveLength(2);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  f.advance(5_000);
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["document_dependencies_missing", undefined]);
  const [repair, row] = f.sent[1].updates;
  expect(row).toEqual(f.sent[0].updates[0]);
  expect(Buffer.from(repair.update, "base64url")).toEqual(Buffer.from(missing));
  expect(f.serverText(id)).toBe(editor.text());
  expect((await ipad.rows(id)).map(({ acknowledged }) => acknowledged)).toEqual([1, 1]);
}, 60_000);

it("on 409 document_update_id_reused gives the head row a new ID once and sends it", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  const other = new Doc();
  applyUpdate(other, encodeStateAsUpdate(editor.doc));
  const operation = await editor.type("Mine");
  // Another update reached the server under the same ID.
  const updates = [];
  other.on("update", (update) => updates.push(update));
  const paragraph = new XmlElement("paragraph");
  paragraph.insert(0, [new XmlText("Someone else's")]);
  other.getXmlFragment("default").push([paragraph]);
  other.destroy();
  await f.wire.send(id, editor.generation, [{ id: operation, update: base64url(updates[0]) }], () => undefined);
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual([undefined, "document_update_id_reused", undefined]);
  const renumbered = f.sent[2].updates[0];
  expect(renumbered.id).not.toBe(operation);
  expect(renumbered.update).toBe(f.sent[1].updates[0].update);
  expect(f.serverText(id)).toContain("Mine");
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ id: renumbered.id, acknowledged: 1 })]);
}, 60_000);

it("on 409 document_update_expired acknowledges a row the server holds and renumbers a row it lacks", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  // The server holds this change under another ID; the iPad's row for it is more than 30 days old.
  const held = editor.edit("Already on the server");
  await f.wire.send(id, editor.generation, [{ id: uuid7(randomBytes(16), Date.now()), update: base64url(held) }], () => undefined);
  f.skewIds(-31 * DAY);
  const old = await editor.queue(held, "Already on the server");
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual([undefined, "document_update_expired"]);
  expect(f.sent[1].updates.map(({ id }) => id)).toEqual([old]);
  expect(f.snapshots.filter((page) => page === id)).toHaveLength(2);
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ id: old, acknowledged: 1 })]);

  const stale = await editor.type("Not on the server");
  f.setHook(async (_body, forward) => {
    // The renumbered row gets a current ID.
    f.skewIds(0);
    f.setHook(undefined);
    return forward();
  });
  await ipad.flush();
  expect(f.sent.map(({ code }) => code).slice(2)).toEqual(["document_update_expired", undefined]);
  expect(ids(f.sent[2])).toEqual([stale]);
  const fresh = f.sent[3].updates[0];
  expect(fresh.id).not.toBe(stale);
  expect(fresh.update).toBe(f.sent[2].updates[0].update);
  expect(f.serverText(id)).toBe(editor.text());
  expect((await ipad.rows(id)).map(({ id, acknowledged }) => [id, acknowledged])).toEqual([
    [old, 1],
    [fresh.id, 1],
  ]);
  expect(f.receipts().map(({ id }) => id)).not.toContain(old);
}, 60_000);

it("on 409 document_clock_skew keeps the row and sends it under a new ID once the iPad's clock is corrected", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  // The iPad's clock runs ten minutes fast.
  f.skewIds(10 * 60_000);
  const ahead = await editor.type("Typed with a fast clock");
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["document_clock_skew"]);
  expect(await ipad.head(id)).toBe("clock");
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ id: ahead, dispatched: 1, acknowledged: 0 })]);
  // A wait, not a block: explicit sends leave the row for 30 seconds, then send it again under its ID.
  f.advance(29_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  f.advance(1_000);
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["document_clock_skew", "document_clock_skew"]);
  expect(ids(f.sent[1])).toEqual([ahead]);
  // The clock is corrected, which ends the wait. Refused once more, now with an ID ahead of the iPad's clock, the row
  // gets a new ID: the server checks receipts before the clock, so it holds none under the old one.
  f.skewIds(0);
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["document_clock_skew", "document_clock_skew", "document_clock_skew", undefined]);
  expect(ids(f.sent[2])).toEqual([ahead]);
  const fresh = f.sent[3].updates[0];
  expect(fresh.id).not.toBe(ahead);
  expect(fresh.update).toBe(f.sent[0].updates[0].update);
  expect(await ipad.head(id)).toBeNull();
  expect(f.serverText(id)).toBe(editor.text());
  expect(f.receipts().map(({ id }) => id)).toEqual([fresh.id]);
}, 60_000);

it("on 409 document_clock_skew accepts the row under its first ID when the clock is corrected after longer than it was ahead", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  f.skewIds(10 * 60_000);
  const ahead = await editor.type("Typed with a fast clock");
  await ipad.flush();
  expect(await ipad.head(id)).toBe("clock");
  // Fifteen minutes later the clock is corrected: the server's clock has passed the row's ID time.
  f.advance(15 * 60_000);
  f.skewIds(0);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent.map(({ code }) => code)).toEqual(["document_clock_skew", undefined]);
  expect(ids(f.sent[1])).toEqual([ahead]);
  expect(f.receipts().map(({ id }) => id)).toEqual([ahead]);
  expect(await ipad.head(id)).toBeNull();
  expect(f.serverText(id)).toBe(editor.text());
}, 60_000);

it("on 413 halves the batch down to one row, sends the rows before an oversized row and blocks at it", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  await editor.type("Small before");
  await editor.type(randomBytes(105_000).toString("base64url"));
  await editor.type("Small after");
  const queued = await ipad.rows(id);
  await ipad.flush();
  expect(f.sent.map(({ updates, status }) => [updates.length, status])).toEqual([
    [3, 413],
    [1, 200],
    [1, 413],
  ]);
  expect(ids(f.sent[0])).toEqual(queued.map(({ id }) => id));
  expect(await ipad.head(id)).toBe("too-large");
  expect((await ipad.rows(id)).map(({ acknowledged }) => acknowledged)).toEqual([1, 0, 0]);
  expect(f.serverText(id)).toContain("Small before");
  expect(f.serverText(id)).not.toContain("Small after");
}, 60_000);

it("waits for Retry-After on 429 and then sends the same IDs and bytes", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  await editor.type("Sent after the limit");
  // Spend the session's request allowance on reads.
  for (let used = f.snapshots.length; used < 30; used++) await f.wire.snapshot(id, editor.generation);
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([429]);
  f.advance(20_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  f.advance(45_000);
  await ipad.flush();
  expect(f.sent.map(({ status }) => status)).toEqual([429, 200]);
  expect(f.sent[1].updates).toEqual(f.sent[0].updates);
  expect(f.serverText(id)).toBe(editor.text());
}, 60_000);

it("waits five seconds after 503 catalog_checkpoint_unavailable and recovers the receipts with the same IDs", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await f.page(ipad);
  const editor = await ipad.editor(id);
  await editor.type("Committed before the checkpoint failed");
  // The server commits the batch, then cannot publish its catalog checkpoint.
  f.setHook(async (_body, forward) => {
    f.setHook(undefined);
    await forward();
    return { status: 503, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "catalog_checkpoint_unavailable" }) };
  });
  await ipad.flush();
  const receipts = f.receipts();
  const body = f.body(id);
  expect(receipts).toHaveLength(1);
  f.advance(4_000);
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  f.advance(1_500);
  await ipad.flush();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1].updates).toEqual(f.sent[0].updates);
  expect(f.receipts()).toEqual(receipts);
  expect(f.body(id)).toEqual(body);
  expect(await ipad.rows(id)).toEqual([expect.objectContaining({ acknowledged: 1 })]);

  // Any other 5xx is a lost reply: an explicit send tries again with the same IDs.
  await editor.type("Sent through a failing proxy");
  f.setHook(async () => {
    f.setHook(undefined);
    return { status: 502, headers: {}, body: "" };
  });
  await ipad.flush();
  await ipad.flush();
  expect(f.sent.slice(2).map(({ status }) => status)).toEqual(["not sent", 200]);
  expect(f.sent[3].updates).toEqual(f.sent[2].updates);
  expect(f.serverText(id)).toBe(editor.text());
}, 60_000);

it("sends a draft's rows before later editor rows, in sequence order", async () => {
  const f = await fixture();
  const ipad = await f.device();
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  const id = randomUUID();
  await new SidebarEdits(ipad.engine).create({ id, workspaceId: f.workspaceId, parentId: null, title: "Made on the iPad", linkInParent: false });
  const base = await ipad.drafts.save(id, "Draft line one");
  await ipad.drafts.save(id, "Draft line one\nDraft line two", base);
  const draftRows = await ipad.rows(id);
  expect(draftRows.map(({ edit }) => edit)).toEqual([0, 0]);
  // The editor opens the draft from its rows and types after it.
  const doc = new Doc();
  cleanup.push(() => doc.destroy());
  for (const { bytes } of draftRows) applyUpdate(doc, Buffer.from(bytes, "hex"), "server");
  const updates = [];
  doc.on("update", (update, origin) => origin !== "server" && updates.push(update));
  const state = await ipad.catalogState();
  for (const text of ["Editor line one", "Editor line two"]) {
    const paragraph = new XmlElement("paragraph");
    paragraph.insert(0, [new XmlText(text)]);
    doc.getXmlFragment("default").push([paragraph]);
    await ipad.drafts.journal.queue({ pageId: id, session: state.session, generation: state.watermark.incarnation, update: updates.pop(), typed: text });
  }
  expect((await ipad.rows(id)).map(({ edit }) => edit)).toEqual([0, 0, 1, 1]);
  // Nothing is sent before the server has created the page.
  await ipad.flush();
  expect(f.sent).toEqual([]);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent).toHaveLength(1);
  const sentIds = ids(f.sent[0]);
  expect(sentIds.slice(0, 2)).toEqual(draftRows.map(({ id }) => id));
  expect(sentIds).toHaveLength(3);
  expect(f.serverText(id)).toBe(doc.getXmlFragment("default").toString());
  expect(f.serverText(id).indexOf("Draft line two")).toBeLessThan(f.serverText(id).indexOf("Editor line one"));
}, 60_000);

/** A page created on the iPad, its first line sent; the pane stays open, so the draft is not retired. */
async function sentDraft(f, ipad, line = "Draft line one") {
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  const id = randomUUID();
  await new SidebarEdits(ipad.engine).create({ id, workspaceId: f.workspaceId, parentId: null, title: "Made on the iPad", linkInParent: false });
  ipad.drafts.retain(id);
  await ipad.drafts.save(id, line);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(f.sent.at(-1).status).toBe(200);
  expect(f.serverText(id)).toBe(`<paragraph>${line}</paragraph>`);
  return id;
}

const draftSession = async (ipad, id) => (await ipad.replica.read("SELECT session, retired FROM document_drafts WHERE page_id = ?", [id]))[0];

it("after signing in again, sends a draft row of the earlier session once under a new ID, and keeps the draft", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await sentDraft(f, ipad);
  await ipad.drafts.save(id, "Draft line one\nDraft line two", (await ipad.drafts.read(id)).base);
  const [unsent] = (await ipad.rows(id)).filter(({ acknowledged }) => !acknowledged);
  const earlier = (await ipad.catalogState()).session;
  await f.signInAgain();
  expect(await ipad.engine.resumeExpiredSession(earlier)).toMatchObject({ phase: "idle" });
  const session = (await ipad.catalogState()).session;
  expect(session).not.toBe(earlier);
  const before = f.sent.length;
  f.advance(61_000);
  await ipad.flush();
  const after = f.sent.slice(before);
  expect(after.map(({ status }) => status)).toEqual([200]);
  expect(ids(after[0])).toHaveLength(1);
  expect(ids(after[0])).not.toContain(unsent.id);
  expect(
    f
      .keyedReceipts()
      .filter(({ session: value }) => value === session)
      .map(({ id: value }) => value),
  ).toEqual(ids(after[0]));
  expect(f.serverText(id)).toBe("<paragraph>Draft line one</paragraph><paragraph>Draft line two</paragraph>");
  expect(await draftSession(ipad, id)).toEqual({ session, retired: 0 });
  expect(await ipad.recovered(id)).toBeUndefined();
  const release = ipad.drafts.retain(id);
  await ipad.download(id);
  const read = await ipad.drafts.read(id);
  expect(read).toMatchObject({ text: "Draft line one\nDraft line two", issue: undefined });
  // The draft goes on in the new session.
  await ipad.drafts.save(id, "Draft line one\nDraft line two\nDraft line three", read.base);
  f.advance(61_000);
  await ipad.flush();
  expect(f.serverText(id)).toBe("<paragraph>Draft line one</paragraph><paragraph>Draft line two</paragraph><paragraph>Draft line three</paragraph>");
  await release();
}, 90_000);

it("resumes the original draft update after a fresh editor grant", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await sentDraft(f, ipad);
  // The owner adds a line in the browser; the iPad downloads the body that holds it.
  const content = {
    type: "doc",
    content: ["Draft line one", "Owner wrote qzxserverword here"].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
  };
  ok(await f.browser.put(`/api/pages/${id}/content`, { content }));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.download(id);
  const read = await ipad.drafts.read(id);
  expect(read.text).toBe("Draft line one\nOwner wrote qzxserverword here");
  // Enter in the owner's line moves its end into a new paragraph of the iPad's, and the member types on.
  await ipad.drafts.save(id, "Draft line one\nOwner wrote \nqzxserverword here and mine", read.base);
  const kept = (await ipad.rows(id)).filter(({ acknowledged }) => !acknowledged);
  expect(kept).toHaveLength(1);
  ok(await f.browser.delete(`/api/workspaces/${f.workspaceId}/members/${f.memberId}`));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.recovered(id)).toBeUndefined();
  expect(await ipad.drafts.read(id)).toBeUndefined();
  expect(await ipad.rows(id)).toEqual(kept);
  expect((await recoveryExport(ipad, f.identity)).content).toBe("");

  ok(await f.browser.put(`/api/workspaces/${f.workspaceId}/members`, { userId: f.memberId, role: "editor" }));
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([]);
  await ipad.flush();
  expect(f.sent.at(-1).updates.map(({ id: operationId }) => operationId)).toEqual(kept.map(({ id: operationId }) => operationId));
  expect(f.serverText(id)).toContain("qzxserverword here and mine");
  expect(await ipad.recovered(id)).toBeUndefined();
}, 90_000);

it("keeps a shared page's draft locked while the list that would prove its grant cannot be read, and offers and sends it once when it can", async () => {
  const f = await fixture();
  let ipad = await f.device();
  const other = await f.page(ipad, "Another page of the space");
  const id = await sentDraft(f, ipad);
  const listed = () => ipad.replica.read("SELECT key FROM sync_frames WHERE key = ?", [`page:${other}`]);
  expect(await listed()).toHaveLength(1);
  const typed = "Draft line one\nTyped on the iPad";
  const base = await ipad.drafts.save(id, typed, (await ipad.drafts.read(id)).base);
  const requests = f.sent.length;

  // Another page leaves the space, which has the iPad read its whole list again, and that request fails.
  ok(await f.browser.delete(`/api/pages/${other}`));
  f.setOutage((path) => path.endsWith("/catalog/snapshot"));
  f.advance(61_000);
  await ipad.engine.sync();
  expect(await listed()).toEqual([]);
  expect((await ipad.catalogState()).reset).toBe("access_changed");
  // The words typed as it did are stored with the rest.
  await ipad.drafts.save(id, `${typed} and more`, base);
  const unsent = async () => (await ipad.rows(id)).filter(({ acknowledged }) => !acknowledged);
  const kept = await unsent();
  expect(kept).toHaveLength(2);
  const holds = () => ipad.replica.read("SELECT page_id FROM document_edit_holds");
  const expectLocked = async () => {
    expect(await ipad.drafts.authored(id)).toBe(false);
    expect(await ipad.drafts.read(id)).toBeUndefined();
    await expect(ipad.drafts.discard(id)).rejects.toMatchObject({ code: "forbidden" });
    expect((await ipad.engine.readSidebarSnapshot()).tree.documentRecovery ?? []).toEqual([]);
    f.advance(61_000);
    await ipad.engine.sync();
    await ipad.flush();
    expect(f.sent).toHaveLength(requests);
    expect(await unsent()).toEqual(kept);
  };
  await expectLocked();
  expect(await holds()).toEqual([]);
  // Started again, the iPad has no confirmed policy either, so the edits are locked until the server's exact proof.
  await ipad.close();
  ipad = await f.device();
  await expectLocked();
  expect(await holds()).toEqual([{ page_id: id }]);

  f.setOutage(undefined);
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await holds()).toEqual([]);
  expect(await ipad.drafts.authored(id)).toBe(true);
  expect(await unsent()).toEqual(kept);
  const release = ipad.drafts.retain(id);
  await ipad.flush();
  await ipad.flush();
  expect(f.sent.slice(requests).flatMap(ids)).toEqual(kept.map(({ id: operationId }) => operationId));
  expect(f.serverText(id)).toBe("<paragraph>Draft line one</paragraph><paragraph>Typed on the iPad and more</paragraph>");
  await ipad.download(id);
  expect(await ipad.drafts.read(id)).toMatchObject({ text: `${typed} and more`, issue: undefined });
  await release();
}, 90_000);

it("opens a replica the previous schema and the old sender wrote, and sends only what the old sender would have sent", async () => {
  const f = await fixture();
  const position = replicaMigrations.findIndex(({ id }) => id === 602);
  // The schema before 602; the upgraded app applies 602 and every migration after it, the trash holds (603) among them.
  expect(position).toBeGreaterThan(0);
  expect(replicaMigrations.slice(position).map(({ id }) => id)).toEqual(expect.arrayContaining([602, 603]));
  const directory = join(f.root, "upgraded");
  const old = await f.device(directory, replicaMigrations.slice(0, position));
  expect(await old.engine.sync()).toEqual({ phase: "idle" });
  const titles = ["Unsent", "Lost reply", "Rejected", "Gone", "Dependencies", "Refused without a reason"];
  const pages = {};
  const edits = new SidebarEdits(old.engine);
  for (const title of titles) {
    pages[title] = randomUUID();
    await edits.create({ id: pages[title], workspaceId: f.workspaceId, parentId: null, title, linkInParent: false });
    await old.drafts.save(pages[title], `${title} line one\n${title} line two`);
  }
  expect(await old.engine.sync()).toEqual({ phase: "idle" });
  const { watermark } = await old.catalogState();
  // The old sender sent this row and the server applied it, but the reply was lost.
  const [lostRow] = await old.replica.read("SELECT operation_id AS id, bytes FROM document_updates WHERE page_id = ? AND origin = 'local'", [pages["Lost reply"]]);
  await f.wire.send(pages["Lost reply"], watermark.incarnation, [{ id: lostRow.id, update: base64url(lostRow.bytes) }], () => undefined);
  const receipt = f.receipts().filter(({ id }) => id === lostRow.id);
  expect(receipt).toHaveLength(1);
  // Requests of the upgraded app.
  const before = f.sent.length;
  const sent = () => f.sent.slice(before);
  // The old sender's refusals, as it stored them: with the catalog at the refusal, and without one for dependencies.
  const refuse = (title, refusal, stamp) =>
    old.replica.write((tx) =>
      tx.run({ table: "document_drafts", key: pages[title] }, "UPDATE document_drafts SET blocked = 1, refusal = ?, refused_catalog = ? WHERE page_id = ?", [refusal, stamp, pages[title]]),
    );
  await refuse("Rejected", "rejected", JSON.stringify(watermark));
  await refuse("Gone", "gone", JSON.stringify(watermark));
  await refuse("Dependencies", "dependencies", null);
  await refuse("Refused without a reason", null, JSON.stringify(watermark));
  expect(await old.replica.read("SELECT count(*) AS n FROM document_updates WHERE origin = 'local' AND acknowledged = 0")).toEqual([{ n: 6 }]);
  await old.close();

  const ipad = await f.device(directory);
  expect(await ipad.replica.read("SELECT * FROM document_edits")).toEqual([]);
  expect(await ipad.replica.read("SELECT * FROM document_heads")).toEqual([]);
  expect(await ipad.replica.read("SELECT * FROM document_trash")).toEqual([]);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  const issues = async () => Object.fromEntries(await Promise.all(titles.map(async (title) => [title, (await ipad.drafts.read(pages[title]))?.issue ?? null])));
  expect(await issues()).toEqual({
    Unsent: null,
    "Lost reply": null,
    Rejected: "rejected",
    Gone: "gone",
    Dependencies: "dependencies",
    "Refused without a reason": "forbidden",
  });
  await ipad.flush();
  expect(sent().map((entry) => [entry.pageId, entry.status])).toEqual([
    [pages.Unsent, 200],
    [pages["Lost reply"], 200],
  ]);
  // The row whose reply was lost went again under its ID, as a replay: the server kept its one receipt.
  expect(ids(sent()[1])).toEqual([lostRow.id]);
  expect(f.receipts().filter(({ id }) => id === lostRow.id)).toEqual(receipt);
  // A newer catalog that keeps the pages writable clears only what the old sender cleared with it: a refusal stored
  // without a reason, which both read as forbidden.
  ok(await f.browser.patch(`/api/pages/${pages.Unsent}`, { title: "Renamed on the web" }));
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.flush();
  expect(sent().map((entry) => [entry.pageId, entry.status]).slice(2)).toEqual([[pages["Refused without a reason"], 200]]);
  expect(await issues()).toEqual({
    Unsent: null,
    "Lost reply": null,
    Rejected: "rejected",
    Gone: "gone",
    Dependencies: "dependencies",
    "Refused without a reason": null,
  });
  for (const title of ["Unsent", "Lost reply", "Refused without a reason"]) expect(f.serverText(pages[title])).toContain(`${title} line two`);
  // Retry sends a refused draft again, under the ID the old sender used.
  const [rejected] = await ipad.rows(pages.Rejected);
  await ipad.drafts.retry(pages.Rejected);
  await ipad.flush();
  expect(f.sent.at(-1).pageId).toBe(pages.Rejected);
  expect(ids(f.sent.at(-1))).toEqual([rejected.id]);
  expect(await issues()).toMatchObject({ Rejected: null });
}, 60_000);

/**
 * Seeds 7101 and 7117 of send.random, through the real server. A draft "Cc / Aa / Bb" made on the iPad, sent; Bob's
 * line "Bob kq" saved above it in the browser, downloaded; then `save`, unsent, from what the iPad read. The page goes
 * to the trash, which removes its downloaded body on the iPad, and is restored. The draft's row builds on that body:
 * until it is downloaded again, the draft offers no text and refuses saves, and nothing is lost.
 */
async function restoredBeforeItsBody(save) {
  const f = await fixture();
  const ipad = await f.device();
  const id = await sentDraft(f, ipad, "Cc");
  await ipad.drafts.save(id, "Cc\nAa\nBb", (await ipad.drafts.read(id)).base);
  f.advance(61_000);
  await ipad.flush();
  expect(f.serverText(id)).toBe("<paragraph>Cc</paragraph><paragraph>Aa</paragraph><paragraph>Bb</paragraph>");
  const web = new Doc();
  applyUpdate(web, f.state(id));
  const line = new XmlElement("paragraph");
  line.insert(0, [new XmlText("Bob kq")]);
  web.getXmlFragment("default").insert(0, [line]);
  f.rollback(id, Buffer.from(encodeStateAsUpdate(web)));
  web.destroy();
  await ipad.download(id);
  const read = await ipad.drafts.read(id);
  expect(read.text).toBe("Bob kq\nCc\nAa\nBb");
  await ipad.drafts.save(id, save, read.base);
  ok(await f.browser.delete(`/api/pages/${id}`));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.replica.read("SELECT page_id FROM download_pages WHERE page_id = ?", [id])).toEqual([]);
  ok(await f.browser.post(`/api/pages/${id}/restore`, {}));
  // The catalog lists the page again on the first pull after its throttle.
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.replica.read("SELECT page_id FROM document_trash")).toEqual([]);
  expect(await ipad.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
  const before = await ipad.rows(id);
  await expect(ipad.drafts.save(id, "Aa\nCc")).rejects.toMatchObject({ code: "cancelled" });
  expect(await ipad.rows(id)).toEqual(before);
  return { f, ipad, id };
}

/** Each line is on the server once, and no update was accepted under two IDs. */
function once(f, id, lines) {
  const text = f.serverText(id);
  for (const line of lines) expect(text.split(line).length - 1, `${line} in ${text}`).toBe(1);
  const accepted = f.sent.filter(({ status, pageId }) => status === 200 && pageId === id).flatMap(({ updates }) => updates.map(({ update }) => update));
  expect(new Set(accepted).size).toBe(accepted.length);
}

it("a draft restored from the trash before its body is downloaded again keeps what was typed into the person's own line", async () => {
  const { f, ipad, id } = await restoredBeforeItsBody("Bb\nBob kq\nCc km\nAa");
  f.advance(61_000);
  await ipad.flush();
  once(f, id, ["Bb", "Bob kq", "Cc km", "Aa"]);
  expect(await ipad.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
  await ipad.download(id);
  const read = await ipad.drafts.read(id);
  expect(read).toMatchObject({ text: "Bb\nBob kq\nCc km\nAa", issue: undefined });
  await ipad.drafts.save(id, `${read.text}\nmore`, read.base);
  f.advance(61_000);
  await ipad.flush();
  expect(f.serverText(id)).toBe(
    "<paragraph>Bb</paragraph><paragraph>Bob kq</paragraph><paragraph>Cc km</paragraph><paragraph>Aa</paragraph><paragraph>more</paragraph>",
  );
  once(f, id, ["more"]);
}, 90_000);

it("a draft restored from the trash before its body is downloaded again keeps Bob's line that a save moved", async () => {
  const { f, ipad, id } = await restoredBeforeItsBody("Aa km\nCc\nBob kq\nBb");
  // Downloaded before the row is sent: the row then applies on the body, and the draft is whole again.
  await ipad.download(id);
  const read = await ipad.drafts.read(id);
  expect(read).toMatchObject({ text: "Aa km\nCc\nBob kq\nBb", issue: undefined });
  await ipad.drafts.save(id, "Aa km\nCc and on\nBob kq\nBb", read.base);
  f.advance(61_000);
  await ipad.flush();
  once(f, id, ["Aa km", "Cc and on", "Bob kq", "Bb"]);
  expect(await ipad.rows(id)).toEqual(expect.not.arrayContaining([expect.objectContaining({ acknowledged: 0 })]));
}, 90_000);

/**
 * A draft "Cc / Aa / Bb" made on the iPad, sent; `web` edits it in the browser, and the iPad downloads that. The page
 * goes to the trash, which removes its downloaded body on the iPad, and is restored. The draft's rows need nothing of
 * the body, but they alone show the page as it was before the web edit: until a body is downloaded again, the draft
 * offers no text and refuses saves.
 */
async function restoredAfterWebEdit(web, seen) {
  const f = await fixture();
  const ipad = await f.device();
  const id = await sentDraft(f, ipad, "Cc");
  await ipad.drafts.save(id, "Cc\nAa\nBb", (await ipad.drafts.read(id)).base);
  f.advance(61_000);
  await ipad.flush();
  const doc = new Doc();
  applyUpdate(doc, f.state(id));
  web(doc.getXmlFragment("default"));
  f.rollback(id, Buffer.from(encodeStateAsUpdate(doc)));
  doc.destroy();
  await ipad.download(id);
  expect((await ipad.drafts.read(id)).text).toBe(seen);
  ok(await f.browser.delete(`/api/pages/${id}`));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.replica.read("SELECT page_id FROM download_pages WHERE page_id = ?", [id])).toEqual([]);
  ok(await f.browser.post(`/api/pages/${id}/restore`, {}));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  expect(await ipad.replica.read("SELECT page_id FROM document_trash")).toEqual([]);
  expect(await ipad.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
  const before = await ipad.rows(id);
  await expect(ipad.drafts.save(id, "Cc\nAa typed now\nBb")).rejects.toMatchObject({ code: "cancelled" });
  expect(await ipad.rows(id)).toEqual(before);
  await ipad.download(id);
  const read = await ipad.drafts.read(id);
  expect(read).toMatchObject({ text: seen, issue: undefined });
  expect(read.base).toBeDefined();
  return { f, ipad, id, read };
}

const lines = (f, id) => f.serverText(id).replace(/<paragraph>/g, "").replace(/<\/paragraph>/g, "\n").trimEnd();
const webLine = (text) => {
  const line = new XmlElement("paragraph");
  line.insert(0, [new XmlText(text)]);
  return line;
};

it("a draft restored from the trash after a web edit shows Bob's line no row touched only with the whole page", async () => {
  const { f, ipad, id, read } = await restoredAfterWebEdit((fragment) => fragment.insert(0, [webLine("Bob kq")]), "Bob kq\nCc\nAa\nBb");
  await ipad.drafts.save(id, `${read.text}\nmore`, read.base);
  f.advance(61_000);
  await ipad.flush();
  expect(lines(f, id)).toBe("Bob kq\nCc\nAa\nBb\nmore");
}, 90_000);

it("a draft restored from the trash after a web edit never offers again a line Bob deleted", async () => {
  const { f, ipad, id, read } = await restoredAfterWebEdit((fragment) => fragment.delete(1, 1), "Cc\nBb");
  await ipad.drafts.save(id, "Cc typed now\nBb", read.base);
  f.advance(61_000);
  await ipad.flush();
  expect(lines(f, id)).toBe("Cc typed now\nBb");
}, 90_000);

it("a draft restored from the trash after a web edit shows the words Bob typed into the person's line", async () => {
  const { f, ipad, id, read } = await restoredAfterWebEdit((fragment) => fragment.get(1).get(0).insert(2, " bobwords"), "Cc\nAa bobwords\nBb");
  await ipad.drafts.save(id, "Cc\nAa bobwords\nBb and mine", read.base);
  f.advance(61_000);
  await ipad.flush();
  expect(lines(f, id)).toBe("Cc\nAa bobwords\nBb and mine");
}, 90_000);

it("a draft whose page the open reader's refresh finds unavailable before the catalog does waits, and typing into a line Bob deleted is not lost", async () => {
  const f = await fixture();
  const ipad = await f.device();
  const id = await sentDraft(f, ipad, "Cc");
  await ipad.drafts.save(id, "Cc\nAa\nBb", (await ipad.drafts.read(id)).base);
  f.advance(61_000);
  await ipad.flush();
  const doc = new Doc();
  applyUpdate(doc, f.state(id));
  doc.getXmlFragment("default").delete(1, 1);
  f.rollback(id, Buffer.from(encodeStateAsUpdate(doc)));
  doc.destroy();
  await ipad.download(id);
  expect((await ipad.drafts.read(id)).text).toBe("Cc\nBb");
  // Bob moves the page to the trash on the web; the iPad's open reader refreshes before its next catalog sync, and the
  // queue writes `body_unavailable` onto the stored body in place.
  ok(await f.browser.delete(`/api/pages/${id}`));
  f.advance(6 * 60_000);
  const queue = new DownloadQueue(ipad.replica, {
    wire: downloadWire(f.client, f.identity),
    now: () => Date.now(),
    freeBytes: async () => 8 * 1024 ** 3,
    network: () => "online",
    account: () => true,
    randomId: () => randomUUID(),
    digest: async () => new Uint8Array(32),
  });
  const close = queue.viewPage(id);
  queue.wake();
  await queue.settled();
  close();
  queue.stop();
  await queue.settled();
  expect(await ipad.replica.read("SELECT reason, body IS NOT NULL AS body FROM download_pages WHERE page_id = ?", [id])).toEqual([
    { reason: "body_unavailable", body: 1 },
  ]);
  expect(await ipad.drafts.read(id)).toEqual({ text: "", awaitingBody: true });
  const before = await ipad.rows(id);
  await expect(ipad.drafts.save(id, "Cc\nAa typed now\nBb")).rejects.toMatchObject({ code: "cancelled" });
  expect(await ipad.rows(id)).toEqual(before);
  ok(await f.browser.post(`/api/pages/${id}/restore`, {}));
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  f.advance(61_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  // The queue tries the body again after the refresh's backoff.
  f.advance(5 * 60_000);
  expect(await ipad.engine.sync()).toEqual({ phase: "idle" });
  await ipad.download(id);
  const read = await ipad.drafts.read(id);
  expect(read).toMatchObject({ text: "Cc\nBb", issue: undefined });
  await ipad.drafts.save(id, "Cc typed now\nBb", read.base);
  f.advance(61_000);
  await ipad.flush();
  expect(lines(f, id)).toBe("Cc typed now\nBb");
}, 120_000);
