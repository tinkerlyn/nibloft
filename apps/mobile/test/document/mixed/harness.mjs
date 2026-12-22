import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect, inject, onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { startMobileGeneration } from "../../../../server/src/mobile/changes/generation.ts";
import { CATALOG_DIGEST_INTERVAL_MS } from "../../../../server/src/mobile/changes/writes.ts";
import { encodeContent } from "../../../../server/src/collab.ts";
import { canonicalPayloadHash } from "../../../../server/src/page-creation.ts";
import { Client, inviteUser } from "../../../../server/test/helpers.ts";
import { ConnectionClient } from "../../../src/connection/client";
import { ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import { documentDescriber } from "../../../src/document/edit/describe";
import { documentRemoteWire, PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { documentUpdateWire } from "../../../src/document/edit/send";
import { DocumentSessions } from "../../../src/document/edit/session";
import { blockText } from "../../../src/document/input/protocol";
import { DownloadQueue } from "../../../src/downloads/queue";
import { downloadWire } from "../../../src/downloads/wire";
import { ReplicaManager } from "../../../src/storage/manager";
import { SyncEngine } from "../../../src/sync";
import { base64url } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import { connectionTransport } from "../../../src/sync/wire";
import { startConnectionServers } from "../../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { describeOptions } from "../edit/helpers";
import { ViewModel } from "../edit/view";
import { plainText, sameSeen, seen } from "./model.mjs";
import { waitUntil } from "./wait.mjs";
import { launchBrowser, webPerson } from "./web.mjs";

export { PROBE_INTERVAL };

function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

/**
 * One throwaway server serving the built web app, with collaboration rooms; the owner signed in to the web app in
 * headless Chromium; a writer of a shared space signed in on the iPad, whose code runs here under Node.
 *
 * Clocks: the iPad's timers (the editing session's probes, the sender's schedule and back-offs) run only when the
 * test moves its manual clock with `advance`, which moves the in-process server's clock by the same amount, so the
 * request and write budgets of both sides agree. The browser runs on real time; everything that waits for it waits
 * on observable state (`waitUntil`), never on a fixed delay.
 */
export async function mixedWorld() {
  const stack = [];
  onTestFinished(async () => {
    vi.restoreAllMocks();
    for (const stop of stack.splice(0).reverse()) await stop();
  });
  const cleanup = (stop) => stack.push(stop);

  const local = await startConnectionServers({ webDir: inject("mixedWebDir"), collab: true });
  cleanup(local.close);
  const instance = local.instances[0];
  const owner = new Client(instance.app);
  owner.cookie = instance.cookie;
  const sqlite = instance.app.db.$client;
  const collab = instance.app.collab;
  const root = makeTestTempDir("nibloft-mixed-");
  cleanup(() => removeTestTempDir(root));
  const wall = Date.now.bind(Date);
  let offset = 0;
  // Whole milliseconds, so that the clock's sums are exact: a timer set for `now + 10 s` must be due once the test moves
  // the clock by 10 s, which fractional sums do not guarantee.
  const start = Math.ceil(performance.now());
  vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
  const writer = await inviteUser(instance.app, owner, { name: "Writer", email: "writer@example.test", password: "writer-password" });
  const writerId = await writer.id();
  const ownerId = await owner.id();
  const workspaceId = ok(await owner.post("/api/workspaces", { name: "Notes" })).workspace.id;
  ok(await owner.put(`/api/workspaces/${workspaceId}/members`, { userId: writerId, role: "editor" }));

  // --- The browser ---------------------------------------------------------------------------------------------
  const launched = await launchBrowser();
  cleanup(() => launched.close());
  const web = await webPerson(launched, instance.issuer, instance.cookie);
  cleanup(() => web.close());
  /** The owner in a new browser profile: no IndexedDB copy of any page, as on another computer. */
  async function freshWeb() {
    const person = await webPerson(launched, instance.issuer, instance.cookie);
    cleanup(() => person.close());
    return person;
  }

  // --- The iPad's connection: the fixture transport, with faults -------------------------------------------------
  /** Every request the iPad made to the Document routes, with its body and outcome. */
  const requests = [];
  const network = {
    online: true,
    /**
     * Called with each Document update request before it leaves, and awaited. It may return "lose" (the request never
     * reaches the server and the iPad cannot tell), "drop" (the server applies it and the reply is lost) or a function
     * run once the server answered, before the reply reaches the iPad.
     */
    onUpdate: undefined,
    /** While true, Document update requests fail before they leave, as on a flaky link; reads still pass. */
    holdUpdates: false,
  };
  let catalogStore = { profiles: [], accounts: [] };
  const tokens = new Map();
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalogStore),
      saveCatalog: async (value) => {
        catalogStore = structuredClone(value);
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
      const url = new URL(request.url);
      const kind = ["updates", "snapshot", "changes"].find((name) => url.pathname.endsWith(`/documents/${name}`));
      if (!network.online && url.pathname.startsWith("/api/mobile")) throw new ConnectionError("offline", { delivery: "unsent" });
      if (kind !== "updates") {
        const entry = kind && { kind, pageId: url.searchParams.get("id") ?? undefined, status: "not sent" };
        if (entry) requests.push(entry);
        const response = await local.transport(request);
        if (entry) entry.status = response.status;
        return response;
      }
      if (network.holdUpdates) throw new ConnectionError("offline", { delivery: "unsent" });
      const body = JSON.parse(request.body);
      const entry = { kind, pageId: body.id, incarnation: body.incarnation, updates: body.updates, status: "not sent" };
      requests.push(entry);
      const fault = await network.onUpdate?.(entry);
      if (fault === "lose") {
        entry.status = "lost";
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      const response = await local.transport(request);
      entry.status = response.status;
      entry.code = response.status === 200 ? undefined : JSON.parse(response.body).error;
      entry.outcomes = response.status === 200 ? JSON.parse(response.body).outcomes : undefined;
      if (fault === "drop") {
        entry.dropped = true;
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      if (typeof fault === "function") await fault(entry);
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now() + offset, wallMs: Date.now(), bootId: "mixed-harness" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, writer.cookie));
  const updateWire = documentUpdateWire(client, identity);
  const remoteWire = documentRemoteWire(client, identity);
  const newId = () => uuid7(randomBytes(16), Date.now());
  // The iPad's monotonic clock moves only when the test moves it: no timer of the iPad comes due while the test waits
  // for the browser in real time.
  const mono = () => start + offset;

  // The iPad's timers: they run when `tick` finds them due.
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
    for (let ran = 0; ; ran++) {
      if (ran > 5_000) throw new Error("The iPad's timers loop");
      const [next] = [...timers].filter(({ at }) => at <= mono()).sort((a, b) => a.at - b.at);
      if (!next) break;
      timers.delete(next);
      next.run();
      await quiet();
    }
  }

  /**
   * The iPad, its replica in `directory`. `kill` abandons it without closing, as a killed process would: a later
   * `device(directory)` opens the same files, as a relaunch does.
   */
  /** `describer` makes the controller's describer for a document; the default labels dates relative to the run's day. */
  async function device(directory = join(root, "ipad"), { describer = (doc) => documentDescriber(doc, describeOptions) } = {}) {
    const files = nodeFiles(directory);
    const manager = new ReplicaManager(nodeSql, files);
    // As sync/native.ts registers them: they keep a replica holding unsent rows or recovery text from deletion.
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const replica = await manager.open({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
    cleanup(() => replica.close().catch(() => undefined));
    let alive = true;
    const online = () => alive && network.online;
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
      wire: {
        send: (...args) => {
          if (!alive) throw new ConnectionError("cancelled");
          return updateWire.send(...args);
        },
        snapshot: (...args) => {
          if (!alive) throw new ConnectionError("cancelled");
          return updateWire.snapshot(...args);
        },
      },
      online,
      refresh: async () => {
        if (online()) await engine.sync();
      },
    };
    const queue = new DownloadQueue(replica, {
      wire: downloadWire(client, identity),
      now: () => Date.now(),
      freeBytes: async () => 8 * 1024 ** 3,
      network: () => (online() ? "online" : "offline"),
      account: () => alive,
      randomId: files.randomId,
      digest: files.digest,
    });
    cleanup(async () => {
      queue.stop();
      await queue.settled().catch(() => undefined);
    });
    /** The editing document of each open page, as the session holds it now. */
    const documents = new Map();
    const sessions = new DocumentSessions({
      replica,
      drafts,
      downloads: queue,
      wire: remoteWire,
      available: () => alive,
      active: online,
      newId,
      tracking: { user: { id: writerId, name: "Writer" }, now: () => Date.now() },
      refresh: context.refresh,
      timers: manual,
      clock: mono,
      controller: (doc, pageId) => {
        documents.set(pageId, doc);
        const schedule = (run, ms) => {
          const timer = manual.setTimeout(run, ms);
          return () => manual.clearTimeout(timer);
        };
        return { describe: describer(doc), schedule };
      },
    });
    cleanup(async () => sessions.destroy());
    const detachSender = drafts.sender.attach(context, manual);
    cleanup(async () => detachSender());

    /** Lets the download queue, the sessions, the journal and the sender finish what they started. */
    async function settle() {
      for (let round = 0; round < 3; round++) {
        await tick();
        await sessions.poller.settled();
        await queue.settled();
        for (const pageId of documents.keys()) await sessions.session(pageId)?.settled();
        await drafts.journal.settled();
        await drafts.sender.settled();
        await quiet();
      }
    }

    /** A pane with the display a Swift view would hold, and edits sent as Swift sends them. */
    function open(pageId) {
      let view;
      const deliveries = [];
      let sequence = 0;
      const pane = sessions.open(pageId, (delivery) => {
        deliveries.push(delivery);
        if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
        else view?.receive(delivery);
      });
      const blocks = () => view?.blocks ?? [];
      /** The display block holding `needle`, and the offset right after it (or before it). */
      const find = (needle, before = false) => {
        const index = blocks().findIndex((block) => blockText(block).includes(needle));
        if (index < 0) throw new Error(`The iPad shows no "${needle}": ${JSON.stringify(blocks().map(blockText))}`);
        const at = blockText(blocks()[index]).indexOf(needle);
        return { index, block: blocks()[index], offset: at + (before ? 0 : needle.length) };
      };
      /**
       * One `edits` batch as Swift sends it: each edit computed against the scratch copy with the earlier members
       * applied. Returns the acknowledgments.
       */
      const batch = (edits) => {
        const at = deliveries.length;
        pane.receive({ type: "edits", revision: view?.revision ?? 0, edits: edits.map((edit) => ({ sequence: ++sequence, edit })) });
        const acks = deliveries.slice(at).find((delivery) => delivery.type === "acks");
        if (!acks) throw new Error("No acknowledgment");
        return acks.acks;
      };
      /** Keystrokes: one insertion member per character, each landing after the previous one. */
      const keys = (ref, offset, text) => batch([...text].map((char, index) => ({ type: "insert", at: { block: ref, offset: offset + index }, text: char })));
      return {
        pane,
        deliveries,
        get view() {
          return view;
        },
        blocks,
        text: () => blocks().map(blockText),
        find,
        batch,
        /** Types `text` key by key right after `needle` (before it with `before`), in one batch. */
        typeAt(needle, text, { before = false } = {}) {
          const { block, offset } = find(needle, before);
          return keys(block.ref, offset, text);
        },
        /** Types key by key at the end of the display block at `index`. */
        typeEnd(index, text) {
          const block = blocks().at(index);
          return keys(block.ref, blockText(block).length, text);
        },
        /** Enter right after `needle`. */
        splitAt(needle) {
          const { block, offset } = find(needle);
          return batch([{ type: "split", at: { block: block.ref, offset } }]);
        },
        /** Backspace at the start of the block holding `needle`. */
        joinBackward(needle) {
          const { block } = find(needle);
          return batch([{ type: "joinBackward", at: { block: block.ref, offset: 0 } }]);
        },
        close: () => pane.close(),
      };
    }

    return {
      directory,
      replica,
      engine,
      drafts,
      sessions,
      queue,
      documents,
      context,
      open,
      settle,
      /** The editing session's state for the page. */
      state: (pageId) => sessions.session(pageId)?.state,
      /** The editing document's plain text, as the iPad's model holds it. */
      modelText: (pageId) => plainText(documents.get(pageId)().getXmlFragment("default")),
      /** Waits for queued rows, then sends at once, as on pane close or connection return. */
      async flush() {
        await drafts.journal.settled();
        await drafts.sender.flush(context);
        await settle();
      },
      /** Update requests work again (reads never failed): the sender's backoff ends and the rows are sent at once. */
      async sendHeld() {
        drafts.sender.resume();
        await this.flush();
      },
      /** The connection returns, as the app reports it: backoffs end, then the rows are sent at once. */
      async reconnected() {
        sessions.resume();
        drafts.sender.resume();
        await this.flush();
      },
      /** The next probe: the clocks move by the probe interval and the session pulls what changed. */
      async poll() {
        offset += PROBE_INTERVAL;
        await settle();
      },
      /**
       * A catalog sync, as the app runs one on its own schedule. The clocks first move past the server's catalog
       * evaluation window (two seconds per account), inside which a further poll gets the quiet reply by design.
       */
      async syncCatalog() {
        offset += CATALOG_DIGEST_INTERVAL_MS;
        const state = await engine.sync();
        await settle();
        return state;
      },
      recovered: (pageId) => replica.readSnapshot((tx) => readRecoveredText(tx, pageId)),
      /** Every row of the page, in sequence order. */
      rows: (pageId) =>
        replica.read(
          `SELECT u.operation_id AS id, u.origin, u.acknowledged, u.bytes, e.dispatched, e.typed, e.server, e.session, e.generation
           FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
           WHERE u.page_id = ? ORDER BY u.sequence`,
          [pageId],
        ),
      /** The page as a relaunch would open it: the downloaded body and every row, in sequence order. */
      async stored(pageId) {
        const [body] = await replica.read("SELECT body FROM download_pages WHERE page_id = ?", [pageId]);
        const rows = await replica.read("SELECT bytes FROM document_updates WHERE page_id = ? ORDER BY sequence", [pageId]);
        const doc = new Y.Doc();
        doc.getXmlFragment("default");
        if (body?.body) Y.applyUpdate(doc, body.body);
        for (const { bytes } of rows) Y.applyUpdate(doc, bytes);
        return doc;
      },
      /** The process dies: nothing more of this launch reaches the replica or the server. */
      kill() {
        alive = false;
        files.invalidate();
        queue.stop();
        sessions.destroy();
        detachSender();
      },
      alive: () => alive,
    };
  }

  /** The server's copy: the live room when a browser has the page open, otherwise the stored body. */
  function serverDoc(pageId) {
    const room = collab.documentRoomState(pageId)?.room;
    if (room) return room;
    return storedDoc(pageId);
  }
  /** The stored body, as a fresh document. */
  function storedDoc(pageId) {
    const { state } = sqlite.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId);
    const doc = new Y.Doc();
    doc.getXmlFragment("default");
    if (state?.length) Y.applyUpdate(doc, state);
    return doc;
  }

  const roomDoc = (pageId) => collab.documentRoomState(pageId)?.room;

  /**
   * Brings the iPad, the server and the browser to the same state, waiting on each: the iPad sends what it holds, the
   * browser has nothing unsent, the server stores the room (its debounce), and the iPad's next probe pulls what the
   * browser added. Ends when the room, the stored body, the browser and the iPad's editing document have seen the
   * same: one state vector and one set of deletions (`seen`).
   */
  async function converge(pageId, ipad, tab) {
    for (let round = 0; ; round++) {
      await ipad.flush();
      await tab.ready();
      const room = roomDoc(pageId);
      await waitUntil(
        () => {
          const stored = storedDoc(pageId);
          try {
            return !room || sameSeen(seen(stored), seen(room));
          } finally {
            stored.destroy();
          }
        },
        { what: "the server to store its room" },
      );
      await ipad.poll();
      await tab.ready();
      const sides = { server: seen(serverDoc(pageId)), browser: await tab.seen(), ipad: seen(ipad.documents.get(pageId)()) };
      if (sameSeen(sides.browser, sides.server) && sameSeen(sides.ipad, sides.server)) return;
      if (round === 4) throw new Error(`No convergence: ${JSON.stringify(sides)}`);
    }
  }

  /** The page's text as each side holds it. */
  async function observe(pageId, ipad, pane, tab) {
    const stored = storedDoc(pageId);
    const replica = await ipad.stored(pageId);
    try {
      return {
        server: plainText(serverDoc(pageId).getXmlFragment("default")),
        stored: plainText(stored.getXmlFragment("default")),
        browser: await tab.plain(),
        page: await tab.dom(),
        ipadModel: ipad.modelText(pageId),
        ipadDisplay: pane.text().join("\n"),
        replica: plainText(replica.getXmlFragment("default")),
      };
    } finally {
      stored.destroy();
      replica.destroy();
    }
  }

  return {
    converge,
    observe,
    roomDoc,
    instance,
    owner,
    ownerId,
    writer,
    writerId,
    workspaceId,
    sqlite,
    collab,
    web,
    freshWeb,
    browserPid: launched.pid,
    network,
    requests,
    identity,
    device,
    tick,
    serverDoc,
    storedDoc,
    serverText: (pageId) => plainText(serverDoc(pageId).getXmlFragment("default")),
    storedText: (pageId) => {
      const doc = storedDoc(pageId);
      try {
        return plainText(doc.getXmlFragment("default"));
      } finally {
        doc.destroy();
      }
    },
    /** Moves the iPad's and the server's clocks, then runs the iPad's timers that came due. */
    async advance(ms) {
      offset += ms;
      await tick();
    },
    /** Creates a Document page in the shared space with these blocks (ProseMirror JSON), and lists it on the iPad. */
    async page(content, ipad, title = "Journal") {
      const id = await owner.createPage(workspaceId, title);
      ok(await owner.put(`/api/pages/${id}/content`, { content: { type: "doc", content } }));
      if (ipad) expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
      return id;
    },
    /** Waits until the stored body (what the changes route compares) holds every needle. */
    waitStored: (pageId, needles) =>
      waitUntil(
        () => {
          const text = (() => {
            const doc = storedDoc(pageId);
            try {
              return plainText(doc.getXmlFragment("default"));
            } finally {
              doc.destroy();
            }
          })();
          return needles.every((needle) => text.includes(needle));
        },
        { what: `the server to store ${needles.join(", ")}` },
      ),
    receipts: () =>
      sqlite
        .prepare("SELECT command_id AS id, payload_hash AS hash, outcome FROM mobile_command_receipts WHERE command_id LIKE 'document:%' ORDER BY command_id")
        .all(),
    /** The receipt the server keeps for a row of the page it applied: the row's command ID and the hash of its bytes. */
    receiptOf: (pageId, row) => ({ id: `document:${row.id}`, hash: canonicalPayloadHash(["documents", pageId, base64url(row.bytes)]) }),
    history: (pageId) => sqlite.prepare("SELECT id, authors, created_at AS at FROM page_snapshots WHERE page_id = ? ORDER BY created_at, id").all(pageId),
    /** The page's edit stamp: who saved it last, and when. */
    stamp: (pageId) => sqlite.prepare("SELECT updated_at AS at, updated_by AS by FROM pages WHERE id = ?").get(pageId),
    /** Applied Document updates the iPad sent, in order: one entry per row per successful request. */
    sentRows: () => requests.filter((entry) => entry.kind === "updates" && entry.status === 200).flatMap((entry) => entry.updates),
    rollback: (pageId, state) => sqlite.prepare("UPDATE pages SET content_state = ? WHERE id = ?").run(state, pageId),
    contentState: (pageId) => sqlite.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId).state,
    /**
     * Stores a Yjs update into the page's body as a web client's save does (no room may be open): for content today's
     * browser cannot write, such as what a newer web version would.
     */
    installBody(pageId, update) {
      if (roomDoc(pageId)) throw new Error("A room is open for the page");
      const doc = new Y.Doc();
      try {
        const stored = sqlite.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(pageId).state;
        if (stored) Y.applyUpdate(doc, stored);
        Y.applyUpdate(doc, update);
        collab.storeDocument(instance.app.db, pageId, encodeContent(doc), new Date(), ownerId);
      } finally {
        doc.destroy();
      }
    },
    /** Signs the iPad in again as the writer: a new device session in the same generation. */
    async signInAgain() {
      const again = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      return client.completeAuthorization(again.handle, await instance.approve(again.authorizeUrl, writer.cookie));
    },
    rotate: () => {
      sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
      startMobileGeneration(sqlite, join(instance.dataDir, "nibloft.db"));
    },
  };
}

/** A paragraph block of ProseMirror JSON. */
export const paragraph = (text) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : undefined });
