import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, inject, onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { startMobileGeneration } from "../../../../server/src/mobile/changes/generation.ts";
import { CATALOG_DIGEST_INTERVAL_MS } from "../../../../server/src/mobile/changes/writes.ts";
import { encodeContent } from "../../../../server/src/collab.ts";
import { canonicalPayloadHash } from "../../../../server/src/page-creation.ts";
import { Client, inviteUser } from "../../../../server/test/helpers.ts";
import { AccountRecovery } from "../../../src/account/recovery/flow";
import { ConnectionClient } from "../../../src/connection/client";
import { ConnectionError } from "../../../src/connection/errors";
import { uploadTransport } from "../../../src/database/files/transport";
import { profileKey } from "../../../src/connection/types";
import { DocumentDrafts } from "../../../src/document/drafts";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import { DocumentEditing } from "../../../src/document/edit/editing";
import { documentRemoteWire, PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { documentUpdateWire } from "../../../src/document/edit/send";
import { blockText, plainText as copiedText, sliceRuns } from "../../../src/document/input/protocol";
import { personColor } from "../../../src/document/live/presence";
import { liveRoutes } from "../../../src/document/live/protocol";
import { DownloadQueue } from "../../../src/downloads/queue";
import { downloadWire } from "../../../src/downloads/wire";
import { ReplicaManager } from "../../../src/storage/manager";
import { SyncEngine } from "../../../src/sync";
import { base64url } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import { connectionTransport } from "../../../src/sync/wire";
import { startConnectionServers } from "../../connection/real-server.mjs";
import { chunkRequest } from "../../fixtures/upload-chunk.mjs";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { wsTransport } from "../../connection/ws-transport.mjs";
import { ViewModel } from "../edit/view";
import { plainText, sameSeen, seen } from "./model.mjs";
import { limited, stopAll, waitUntil, within } from "./wait.mjs";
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
 * request and write budgets of both sides agree. (The harness moves it itself in one case: a read waits for the
 * session's request budget, see `finished`.) The browser runs on real time; everything that waits for it waits
 * on observable state (`waitUntil`), never on a fixed delay.
 */
export async function mixedWorld() {
  const stack = [];
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await stopAll(stack.splice(0).reverse());
  });
  const cleanup = (stop, what) => stack.push({ stop, what });

  const local = await within(startConnectionServers({ webDir: inject("mixedWebDir"), collab: true }), "the throwaway server to start");
  cleanup(local.close, "the throwaway server");
  const instance = local.instances[0];
  const session = new Client(instance.app);
  session.cookie = instance.cookie;
  const owner = limited(session, "the owner's request to the server");
  const sqlite = instance.app.db.$client;
  const collab = instance.app.collab;
  const root = makeTestTempDir("nibloft-mixed-");
  cleanup(() => removeTestTempDir(root), "the removal of the iPad's folder");
  const wall = Date.now.bind(Date);
  let offset = 0;
  // Whole milliseconds, so that the clock's sums are exact: a timer set for `now + 10 s` must be due once the test moves
  // the clock by 10 s, which fractional sums do not guarantee.
  const start = Math.ceil(performance.now());
  vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
  const writer = limited(
    await within(inviteUser(instance.app, owner, { name: "Writer", email: "writer@example.test", password: "writer-password" }), "the writer's account"),
    "the writer's request to the server",
  );
  const writerId = await writer.id();
  const ownerId = await owner.id();
  const workspaceId = ok(await owner.post("/api/workspaces", { name: "Notes" })).workspace.id;
  ok(await owner.put(`/api/workspaces/${workspaceId}/members`, { userId: writerId, role: "editor" }));

  // --- The browser ---------------------------------------------------------------------------------------------
  const launched = await launchBrowser();
  cleanup(() => launched.close(), "the browser");
  const web = await webPerson(launched, instance.issuer, instance.cookie);
  cleanup(() => web.close(), "the browser profile");
  /** The owner in a new browser profile: no IndexedDB copy of any page, as on another computer. */
  async function freshWeb() {
    const person = await webPerson(launched, instance.issuer, instance.cookie);
    cleanup(() => person.close(), "the fresh browser profile");
    return person;
  }

  // --- The iPad's sockets to live rooms, over Node's `ws` ------------------------------------------------------
  const live = wsTransport(readFileSync(local.caPath));
  /** Every socket the iPad opened, with its frames both ways (`wsTransport`). */
  const { sockets } = live;

  // --- The iPad's connection: the fixture transport, with faults -------------------------------------------------
  /** Every request the iPad made to the Document routes, with its body and outcome. */
  const requests = [];
  /** Every launch of the iPad's app (`device`), dead ones among them. */
  const launches = new Set();
  let connected = true;
  const network = {
    get online() {
      return connected;
    },
    /** The connection drops or returns: each launch hears of it, as `onConnectionPathChanged` tells `sync/native.ts`. */
    set online(value) {
      if (connected === value) return;
      connected = value;
      if (!value) for (const socket of sockets) socket.drop();
      for (const launch of launches) launch.pathChanged();
    },
    /**
     * Called with each Document update request before it leaves, and awaited. It may return "lose" (the request never
     * reaches the server and the iPad cannot tell), "drop" (the server applies it and the reply is lost) or a function
     * run once the server answered, before the reply reaches the iPad.
     */
    onUpdate: undefined,
    /** While true, Document update requests fail before they leave, as on a flaky link; reads still pass. */
    holdUpdates: false,
    /**
     * Called with each Document read (`snapshot`, `changes`) before it leaves, and awaited: "lose" (it never reaches the
     * server and the iPad cannot tell), "drop" (the server answers and the reply is lost), or nothing.
     */
    onRead: undefined,
    /** While true, the server's discovery document leaves out Document updates, as a server without them would. */
    withoutUpdates: false,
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
      if (url.pathname === "/api/mobile/discovery" && network.withoutUpdates) {
        // Asked afresh, so that no cached copy of the full document answers for it.
        const { "if-none-match": _cached, ...headers } = request.headers ?? {};
        const response = await local.transport({ ...request, headers });
        if (response.status !== 200) return response;
        const payload = JSON.parse(response.body);
        if (payload.operations?.documents) payload.operations.documents = { ...payload.operations.documents, updates: false };
        const { etag: _etag, ...kept } = response.headers;
        return { ...response, headers: kept, body: JSON.stringify(payload) };
      }
      if (kind !== "updates") {
        const entry = kind && { kind, pageId: url.searchParams.get("id") ?? undefined, status: "not sent" };
        if (entry) requests.push(entry);
        const fault = entry && (await network.onRead?.(entry));
        if (fault === "lose") {
          entry.status = "lost";
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
        const response = await local.transport(request);
        if (entry) entry.status = response.status;
        if (fault === "drop") {
          entry.dropped = true;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
        return response;
      }
      if (network.holdUpdates) throw new ConnectionError("offline", { delivery: "unsent" });
      const body = JSON.parse(request.body);
      const entry = { kind, pageId: body.id, incarnation: body.incarnation, updates: body.updates, strict: body.strict === true, status: "not sent" };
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
    // The parts of files that the iPad sends.
    assetTransport: async (request) => {
      if (!network.online) throw new ConnectionError("offline", { delivery: "unsent" });
      return local.transport(await chunkRequest(request));
    },
    socketTransport: (url, events) => {
      if (network.online) return live.transport(url, events);
      setImmediate(() => events.closed({ code: 0, reason: "", error: "offline" }));
      return { send: () => undefined, close: () => undefined };
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now() + offset, wallMs: Date.now(), bootId: "mixed-harness" }),
  });
  // The harness's own calls on the connection, with a limit; the product code below holds the client itself.
  const connection = limited(client, "the iPad's connection");
  const approve = (url) => within(instance.approve(url, writer.cookie), "the writer's approval of the iPad");
  const profile = await connection.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await connection.completeAuthorization(handle, await approve(authorizeUrl));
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

  /** Moves the clocks by `ms`, and runs what a launch does when its permission to show pages runs out on the way. */
  async function pass(ms) {
    const expired = [...launches].map((launch) => launch.expires(ms)).filter(Boolean);
    offset += ms;
    for (const run of expired) await run();
  }

  /**
   * The iPad, its replica in `directory`, opened as `sync/native.ts` opens an account's slot: one `DocumentDrafts` with
   * the slot's gates, its sender attached with the slot's online checks, and the editor screen's `DocumentEditing`.
   * `kill` abandons it without closing, as a killed process would: a later `device(directory)` opens the same files, as
   * a relaunch does.
   *
   * `describer` replaces the controller's describer for a document (the golden files' describer, which shows dates as
   * stored); by default the editing's own describer runs, with the labels the screen sets. `strict`: the sender sends
   * strict updates while discovery advertises them, as `sync/native.ts` wires it. MIXED_STRICT=0 makes plain updates the
   * default, as against a server that does not offer strict ones. `live`: the pages on screen join their live rooms, as
   * the app's do. It is left out by default, for the scenarios that count reads or decide when the iPad reads;
   * MIXED_LIVE=1 makes it the default.
   */
  async function device(directory = join(root, "ipad"), { describer, strict = process.env.MIXED_STRICT !== "0", live = process.env.MIXED_LIVE === "1" } = {}) {
    const files = nodeFiles(directory);
    const manager = new ReplicaManager(nodeSql, files);
    // As sync/native.ts registers them: they keep a replica holding unsent rows or recovery text from deletion.
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
    const replica = await within(manager.open(replicaIdentity), "the iPad's replica to open");
    cleanup(() => replica.close().catch(() => undefined), "the iPad's replica");
    let alive = true;
    // The slot's state (`sync/native.ts`): `ending` once the account's recovery begins, `foreground` while the app is.
    let ending = false;
    let foreground = true;
    /** The person's name to others on a page, as the connection knows it from the server. */
    const displayName = () => client.getSnapshot().accounts.find((entry) => entry.identity.userId === identity.userId)?.displayName ?? "";
    const canRead = () => alive && !ending;
    // `documentsOnline`: the account online, the app in the foreground (or not, for a send while it moves there).
    const online = () => canRead() && foreground && network.online;
    const backgroundOnline = () => canRead() && network.online;
    /** The sender's own reads (before a send, after a refusal), which the session's pulls do not count in. */
    let senderReads = 0;
    const engine = SyncEngine.open(replica, {
      transport: connectionTransport(client, identity),
      commentUploads: uploadTransport(client, identity),
      randomBytes,
      now: () => Date.now(),
      digest: async (value) => createHash("sha256").update(value).digest(),
      jitter: () => 0.5,
    });
    // The slot's gates: drafts read only while the slot can and the replica is not a device backup's copy, and send only
    // while the server's discovery document advertises Document updates.
    const supported = () =>
      client
        .getSnapshot()
        .profiles.some(({ profile }) => profileKey(profile) === profileKey(identity) && profile.descriptor.operations.documents?.updates === true);
    const drafts = new DocumentDrafts(
      replica,
      () => canRead() && !replica.restoredFromBackup,
      newId,
      supported,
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
          senderReads++;
          return updateWire.snapshot(...args);
        },
      },
      online,
      backgroundOnline,
      refresh: async () => {
        if (online()) await engine.syncTaskChanges();
      },
      ...(strict && {
        strict: () =>
          client
            .getSnapshot()
            .profiles.some(({ profile }) => profileKey(profile) === profileKey(identity) && profile.descriptor.operations.documents?.strictUpdates === true),
        refreshDiscovery: () => client.checkServerProfile(identity),
      }),
    };
    const queue = new DownloadQueue(replica, {
      wire: downloadWire(client, identity),
      now: () => Date.now(),
      freeBytes: async () => 8 * 1024 ** 3,
      network: () => (online() ? "online" : "offline"),
      account: canRead,
      randomId: files.randomId,
      digest: files.digest,
    });
    cleanup(async () => {
      queue.stop();
      await queue.settled().catch(() => undefined);
    }, "the iPad's download queue");
    /** The editing document of each page opened, as the session holds it now (the harness's reference, for assertions). */
    const documents = new Map();
    // `openDocumentEditing`: the account's sessions with the slot's gates. `available` is not `restoredFromBackup`: a
    // restored replica's sessions open read-only as `restored`, saying why.
    const editing = new DocumentEditing(
      {
        replica,
        drafts,
        downloads: queue,
        wire: remoteWire,
        available: canRead,
        active: online,
        newId,
        tracking: { user: { id: writerId, name: "Writer" }, now: () => Date.now() },
        refresh: context.refresh,
        timers: manual,
        clock: mono,
      },
      identity.issuer,
      // As `openDocumentEditing` in sync/native.ts. The rooms' timers run on the iPad's clock too.
      live
        ? {
            discovery: () =>
              liveRoutes(
                client.getSnapshot().profiles.find(({ profile }) => profileKey(profile) === profileKey(identity))?.profile.descriptor.operations.documents,
              ),
            online,
            connect: async (path, options) => (await client.pinAccount(identity)).openSocket(path, options),
            user: () => ({ name: displayName() || "?", color: personColor(identity.userId) }),
            digest: async (text) => new Uint8Array(createHash("sha256").update(text).digest()),
            randomBytes: (length) => new Uint8Array(randomBytes(length)),
            refresh: context.refresh,
            timers: manual,
            clock: mono,
            jitter: () => 0.5,
          }
        : undefined,
    );
    // The labels the screen sets (`EditablePage`). A link stores no title: the screen looks up what the page is called.
    const pageTitle = (pageId) => sqlite.prepare("SELECT title FROM pages WHERE id = ?").pluck().get(pageId);
    editing.setLabels({ locale: "en", dateOrder: "mdy", pageTitle });
    const sessions = editing.sessions;
    // The editing's controller options, with the card previews' refresh on the manual clock and, for golden files, a
    // describer that shows dates as stored.
    const production = sessions.options.controller;
    sessions.options.controller = (doc, pageId) => {
      documents.set(pageId, doc);
      const made = production(doc, pageId);
      const schedule = (run, ms) => {
        const timer = manual.setTimeout(run, ms);
        return () => manual.clearTimeout(timer);
      };
      return { ...made, ...(describer && { describe: describer(doc) }), schedule };
    };
    cleanup(async () => editing.destroy(), "the iPad's editing");
    const detachSender = drafts.sender.attach(context, manual);
    cleanup(async () => detachSender(), "the iPad's sender");

    // The account's recovery, as the slot runs it (`beginRecovery` and `updateAccount` in `sync/native.ts`), with the
    // recovery journal in memory.
    let journaled = null;
    const recovery = new AccountRecovery(
      manager,
      replicaIdentity,
      {
        load: async () => structuredClone(journaled),
        save: async (intent) => {
          journaled = structuredClone(intent);
        },
        remove: async () => {
          journaled = null;
        },
      },
      () => client.confirmsAccountDeletion(identity),
      () => client.finishAccountDeletion(identity),
    );
    const beginRecovery = async (_identity, reason) => {
      ending = true;
      engine.freeze(reason === "sign_out");
      editing.destroy();
      try {
        if (reason === "sign_out" || reason === "session_revoked") await recovery.begin(reason);
        await recovery.begin(reason, replica);
      } finally {
        if (reason === "sign_out") engine.endPolicySession();
      }
    };
    client.configureAccountRecovery(beginRecovery, () => recovery.settledAtLockedChoice());

    // The account's sync as the app runs it by itself (`startAccountSync` and `updateAccount` in `sync/native.ts`): at
    // launch, when the connection returns, when the app comes to the foreground and when the access token was renewed,
    // each time reading the policy again and then sending what waits. `settle` runs it. The app's pass every 30 seconds
    // in between is `syncCatalog`, which a scenario calls where the catalog's news matter.
    let owed = true;
    const stopRenewals = client.subscribeBearerRenewal(() => {
      owed = true;
    });
    cleanup(async () => stopRenewals(), "the iPad's watch for a new access token");
    const syncOwed = async () => {
      if (!owed || !online()) return;
      owed = false;
      const { phase } = await within(engine.sync(), "the iPad's own catalog sync");
      if (phase === "idle" && online()) await finished(drafts.sender.flush(context), "the iPad's sender to flush after its sync");
    };
    /** The launch's own sync, for a scenario where the person opens a page only once it is done. */
    const launched = () => within(engine.sync(), "the iPad's sync at launch");
    launches.add({
      pathChanged() {
        if (!alive) return;
        drafts.setOffline(!network.online);
        engine.invalidatePolicy();
        owed = true;
        if (online()) editing.live?.wake();
        else editing.live?.changed();
      },
      /**
       * The clock is about to move by `ms`: returns what the app does if its permission to show pages runs out on the way.
       * Online, the pass every 30 seconds has renewed it before that; offline, the engine's own timer, which runs on the
       * real clock, takes the pages away.
       */
      expires(ms) {
        if (!canRead() || !(engine.policies?.nextExpiry() <= ms)) return undefined;
        return () => within(online() ? engine.sync() : engine.checkPolicyDeadlines(), "the iPad's policy deadline");
      },
    });

    // A session's read waits while its 10 requests a minute are used up, and that minute passes on the iPad's clock,
    // which stands still while a scenario waits for the iPad. Such a wait would never end (it was the rare hang of the
    // scenarios with two text nodes: they open the page again until two random client IDs come in the order they need,
    // a request each time). So the clock moves to where the budget has room, as time does in the app, and only then.
    const { poller } = sessions;
    const acquire = poller.acquire.bind(poller);
    let waiting = 0;
    poller.acquire = async () => {
      waiting++;
      try {
        await acquire();
      } finally {
        waiting--;
      }
    };
    async function finished(work, what) {
      let ended = false;
      const end = within(work, what).finally(() => {
        ended = true;
      });
      end.catch(() => undefined);
      while (!ended) {
        await Promise.race([end, new Promise((resolve) => setTimeout(resolve, 250))]);
        const room = Math.max(sessions.requests.next(), poller.waitUntil);
        if (ended || !waiting || room <= mono()) continue;
        offset += room - mono();
        await tick();
      }
      return end;
    }

    /** Lets the download queue, the sessions, the journal and the sender finish what they started. */
    async function settle() {
      for (let round = 0; round < 3; round++) {
        await tick();
        await syncOwed();
        await finished(poller.settled(), "the iPad's probes to settle");
        await within(queue.settled(), "the iPad's download queue to settle");
        for (const pageId of documents.keys()) await within(Promise.resolve(sessions.session(pageId)?.settled()), "the iPad's editing session to settle");
        await within(drafts.journal.settled(), "the iPad's journal to settle");
        await finished(drafts.sender.settled(), "the iPad's sender to settle");
        await quiet();
      }
    }

    /**
     * A pane, opened through the editing as `DocumentEditor` opens it, with the display a Swift view would hold, and
     * edits sent as Swift sends them. As the screen does, every change of the session's state away from `open` clears
     * the display (the screen unmounts the native view), and the next snapshot mounts it again.
     */
    function open(pageId) {
      let view;
      const deliveries = [];
      /** The session's states, in order, from the one the pane opened in. */
      const states = [];
      let sequence = 0;
      const pane = editing.open(pageId, (delivery) => {
        deliveries.push(delivery);
        if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
        else view?.receive(delivery);
      });
      const follow = (state) => {
        states.push(state);
        if (state.status !== "open") view = undefined;
      };
      follow(pane.session.state);
      const stopFollowing = pane.session.subscribe(follow);
      const room = editing.joinEditor(pageId, pane);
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
        states,
        get view() {
          return view;
        },
        blocks,
        text: () => blocks().map(blockText),
        find,
        batch,
        /** What a copy of the range puts on the pasteboard: the view the text, and beside it the forms it gets for its `copy`. */
        copy(range) {
          const [first, last] = [range.from, range.to].map(({ block }) => blocks().findIndex(({ ref }) => ref === block));
          const covered = blocks().slice(first, last + 1);
          const text = copiedText(
            covered.map((block, index) => {
              const [from, to] = [index ? 0 : range.from.offset, index === last - first ? range.to.offset : blockText(block).length];
              return "runs" in block ? { ...block, runs: sliceRuns(block.runs, from, to) } : block;
            }),
          );
          const id = ++sequence;
          pane.receive({ type: "copy", id, revision: view.revision, range });
          const { fragment, html } = deliveries.find((delivery) => delivery.type === "copied" && delivery.id === id && !delivery.stale);
          return { text, fragment, html: `<meta charset="utf-8">${html}` };
        },
        /** Who the names above the page say is there. */
        people: () => room?.peers().map(({ name }) => name) ?? [],
        /** The caret right after `needle` with the keyboard's focus, or without it, as the native view reports it. */
        select(needle, focused = true) {
          const { block, offset } = find(needle);
          const point = { block: block.ref, offset };
          const selection = { from: point, to: point };
          room?.select(selection, focused);
          pane.receive({ type: "selection", selectionIntent: { revision: view.revision, selection, focused } });
        },
        /** Opens (or closes) the toggle whose title holds `needle`, as a tap on its arrow does. */
        disclose(needle, open = true) {
          pane.receive({ type: "disclose", block: find(needle).block.ref, open });
        },
        /** Opens every toggle of the page, those inside another one too. */
        openToggles() {
          for (let index = 0; index < blocks().length; index++)
            if (blocks()[index].toggle === "closed") pane.receive({ type: "disclose", block: blocks()[index].ref, open: true });
        },
        /** Where `needle` ends (or starts) in the display now: a block ref and an offset, for keys sent later. */
        target(needle, { before = false } = {}) {
          const { block, offset } = find(needle, before);
          return { ref: block.ref, offset };
        },
        /** Keys at a target taken earlier, as a view that has not drawn a later change would send them. */
        typeInto({ ref, offset }, text) {
          return keys(ref, offset, text);
        },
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
        close: () => {
          stopFollowing();
          room?.close();
          pane.close();
        },
      };
    }

    /** The page in the read view, as `DocumentReader` shows it to someone who cannot edit it: once its text is there, it joins the room. */
    function read(pageId) {
      const leave = queue.viewPage(pageId);
      let room;
      return {
        async text() {
          const document = await queue.readDocument(pageId);
          if (!document) return undefined;
          room ??= editing.joinReader(pageId, () => queue.readAgain(pageId));
          const doc = new Y.Doc();
          Y.applyUpdate(doc, document.body);
          const text = plainText(doc.getXmlFragment("default"));
          doc.destroy();
          return text;
        },
        people: () => room?.peers().map(({ name }) => name) ?? [],
        /** What a view that cannot be edited would report if the person tapped in its text. */
        select: (selection) => room?.select(selection, true),
        close: () => {
          room?.close();
          leave();
        },
      };
    }

    return {
      directory,
      manager: limited(manager, "the iPad's replica manager"),
      replica: limited(replica, "the iPad's replica"),
      engine: limited(engine, "the iPad's sync engine"),
      drafts: limited(drafts, "the iPad's drafts", { deep: ["journal", "sender"] }),
      editing,
      sessions,
      queue: limited(queue, "the iPad's download queue"),
      documents,
      context,
      open,
      read,
      settle,
      launched,
      /**
       * The app moves to the background, as `startAccountSync` handles it: the editor's queued updates commit and are
       * sent while the app still runs; probes and scheduled sends stop.
       */
      async background() {
        foreground = false;
        editing.live?.changed();
        await within(drafts.background(), "the iPad's drafts to go to the background");
        await settle();
      },
      /**
       * The app returns to the foreground: the policy is read again, backoffs end, the sessions probe and the sender runs
       * at once.
       */
      async foreground() {
        foreground = true;
        engine.invalidatePolicy();
        await within(engine.checkPolicyDeadlines(), "the iPad's policy deadline");
        drafts.sender.resume();
        sessions.resume();
        editing.live?.wake();
        owed = true;
        await settle();
        await this.flush();
      },
      /** The account's recovery journal, as the slot keeps it. */
      recoveryIntent: () => recovery.getIntent(),
      /**
       * What the slot does next with an account whose recovery began (`updateAccount` in `sync/native.ts`): drains the
       * engine, signs a credential out if one is left, and finishes the recovery (the replica is deleted, or scrubbed but
       * for the unsent work it keeps, locked, when it holds any).
       */
      async finishRecovery() {
        const intent = await within(recovery.getIntent(), "the iPad's recovery journal");
        if (!intent) return;
        ending = true;
        engine.freeze();
        editing.destroy();
        await within(engine.drain(), "the iPad's sync engine to drain");
        const state = client.getSnapshot().accounts.find((entry) => entry.identity.userId === identity.userId)?.state;
        if (intent.phase !== "reauth") {
          if (await within(recovery.credentialToRetire(state), "the credential the iPad's recovery retires")) await connection.signOut(identity);
          await within(recovery.finish(), "the iPad's recovery to finish");
        }
        await quiet();
      },
      /**
       * After `signInAgain`: the slot asks the server and opens the account again, as `updateAccount` does. Resolves with
       * whether it did. The editing ended with the account: the pages open again in the next launch.
       */
      async resumeRecovery() {
        const resumed = await within(recovery.resumeAfterSignIn(replicaIdentity, engine), "the iPad's recovery to resume");
        if (resumed) ending = false;
        return resumed;
      },
      /**
       * The person agrees to erase the account's locked work. The app offers that only once the server confirmed that the
       * account was deleted: otherwise this resolves with false and changes nothing.
       */
      async eraseLocked() {
        await within(client.settleAccountDeletion(identity), "the answer whether the account was deleted");
        return (await within(recovery.reviewErase(), "the review of the erase")) && within(recovery.eraseLocked(), "the erase");
      },
      /** Whether the account's slot is ending (its recovery began). */
      ending: () => ending,
      /** The editing session's state for the page. */
      state: (pageId) => sessions.session(pageId)?.state,
      senderReads: () => senderReads,
      /**
       * What the page says of its unsent edits (`PageStatus`), an entry each time that changes: the status, or `sent`
       * once nothing is left to send, or `hidden` when its edits are locked.
       */
      unsent(pageId) {
        const said = [];
        const show = (status, sent) => said.push(status ?? (sent ? "sent" : "hidden"));
        const stop = drafts.watchUnsent(pageId, show, mono, { set: manual.setTimeout, clear: manual.clearTimeout });
        cleanup(async () => stop(), "the iPad's status of unsent edits");
        return said;
      },
      /** The editing document's plain text, as the iPad's model holds it. */
      modelText: (pageId) => plainText(documents.get(pageId)().getXmlFragment("default")),
      /** Waits for queued rows, then sends at once, as on pane close or connection return. */
      async flush() {
        await within(drafts.journal.settled(), "the iPad's journal to settle before a send");
        await finished(drafts.sender.flush(context), "the iPad's sender to flush");
        await settle();
      },
      /** Update requests work again (reads never failed): the sender's backoff ends and the rows are sent at once. */
      async sendHeld() {
        drafts.sender.resume();
        await this.flush();
      },
      /**
       * The connection is back, as the app reports it: backoffs end and the sessions and the sender ask at once, the
       * catalog and the policy are read again, and then the rows are sent.
       */
      async reconnected() {
        drafts.sender.resume();
        sessions.resume();
        await settle();
        await this.flush();
      },
      /** The next probe: the clocks move by the probe interval and the session pulls what changed. */
      async poll() {
        await pass(PROBE_INTERVAL);
        await settle();
      },
      /**
       * A catalog sync, as the app runs one on its own schedule. The clocks first move past the server's catalog
       * evaluation window (two seconds per account), inside which a further poll gets the quiet reply by design.
       */
      async syncCatalog() {
        await pass(CATALOG_DIGEST_INTERVAL_MS);
        const state = await within(engine.sync(), "the iPad's catalog sync");
        await settle();
        return state;
      },
      recovered: (pageId) =>
        within(
          replica.readSnapshot((tx) => readRecoveredText(tx, pageId)),
          "the iPad's recovery text",
        ),
      /** Every row of the page, in sequence order. */
      rows: (pageId) =>
        within(
          replica.read(
            `SELECT u.operation_id AS id, u.origin, u.acknowledged, u.bytes, e.dispatched, e.typed, e.server, e.session, e.generation
             FROM document_updates u LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id
             WHERE u.page_id = ? ORDER BY u.sequence`,
            [pageId],
          ),
          "the iPad's rows of the page",
        ),
      /** The page as a relaunch would open it: the downloaded body and every row, in sequence order. */
      async stored(pageId) {
        const read = (sql) => within(replica.read(sql, [pageId]), "the iPad's stored copy of the page");
        const [body] = await read("SELECT body FROM download_pages WHERE page_id = ?");
        const rows = await read("SELECT bytes FROM document_updates WHERE page_id = ? ORDER BY sequence");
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
        editing.destroy();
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
    sockets,
    /** The iPad's and the server's clock, which only the test moves. */
    now: mono,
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
    /**
     * Whether the server's discovery document advertises Document updates (it does unless a scenario says otherwise); the
     * iPad reads it again, as it does after an error or on its own schedule.
     */
    async advertiseUpdates(on) {
      network.withoutUpdates = !on;
      await connection.checkServerProfile(identity);
    },
    /**
     * The replica in `directory` comes back from a device backup on a new install: the install's marker, which a backup
     * does not carry, is gone, so the next `device(directory)` opens the replica as restored from a backup.
     */
    restoreFromBackup(directory = join(root, "ipad")) {
      rmSync(join(directory, "install-id"));
    },
    /** Moves the iPad's and the server's clocks, then runs the iPad's timers that came due. */
    async advance(ms) {
      await pass(ms);
      await tick();
    },
    /** Creates a Document page in the shared space with these blocks (ProseMirror JSON), and lists it on the iPad. */
    async page(content, ipad, title = "Journal") {
      const id = await owner.createPage(workspaceId, title);
      ok(await owner.put(`/api/pages/${id}/content`, { content: { type: "doc", content } }));
      if (ipad) expect(await ipad.syncCatalog()).toEqual({ phase: "idle" });
      return id;
    },
    /** Creates a database in the shared space, for a page to embed. */
    database: async (title) => ok(await owner.post("/api/databases", { workspaceId, title })).database.id,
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
    /** The person signs out on the iPad: the connection ends the account and the slot's recovery begins. */
    signOut: () => connection.signOut(identity),
    /** The connection's handle on an account deletion made on this iPad (`pinAccountDeletion`). */
    pinDeletion: async () => limited(await connection.pinAccountDeletion(identity), "the iPad's account deletion"),
    /** Signs the iPad in again as the writer: a new device session in the same generation. */
    async signInAgain() {
      const again = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
      return connection.completeAuthorization(again.handle, await approve(again.authorizeUrl));
    },
    rotate: () => {
      sqlite.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
      startMobileGeneration(sqlite, join(instance.dataDir, "nibloft.db"));
    },
  };
}

/** A paragraph block of ProseMirror JSON. */
export const paragraph = (text) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : undefined });
