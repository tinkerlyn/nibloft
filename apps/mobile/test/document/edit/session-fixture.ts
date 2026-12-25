import { randomBytes } from "node:crypto";
import { afterAll } from "vitest";
import * as Y from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import { dispatchedRows, followBody } from "../../../src/document/edit/bodies";
import { documentDescriber } from "../../../src/document/edit/describe";
import { readPendingRows } from "../../../src/document/edit/journal";
import type { RemoteWire } from "../../../src/document/edit/remote";
import type { SendContext } from "../../../src/document/edit/send";
import { DocumentSessions, type DocumentPane } from "../../../src/document/edit/session";
import { blockText, type Acknowledgment, type Delivery, type Edit } from "../../../src/document/input/protocol";
import { DownloadQueue, type EditingHold } from "../../../src/downloads/queue";
import { DownloadFenced } from "../../../src/downloads/store";
import type { BodyDownloader } from "../../../src/downloads/wire";
import { bindDocument, DOCUMENT_FIELD } from "../../../src/reuse/document";
import type { Replica, Task, WriteTransaction } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { replaceCatalog } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import type { PageFrame } from "../../../src/sync/types";
import { identity, page, space } from "../../downloads/fixtures";
import { saveBody } from "../../search/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { FakeServer, refuse } from "./fake-server";
import { describeOptions, freshDisplay } from "./helpers";
import { describeRecords, recordCounts, RecordWatch } from "./record-check";
import { ViewModel } from "./view";

/** The rows of page "p" found on disk in this file's tests, with their records (`RecordWatch`); NIBLOFT_RECORDS=show prints them. */
export const foundRecords = recordCounts();
afterAll(() => {
  if (process.env.NIBLOFT_RECORDS === "show" && foundRecords.rows) console.log(describeRecords(foundRecords));
});

export const START = 1_800_000_000_000;
export const RESTORED = "c".repeat(32);
type Catalog = Parameters<typeof replaceCatalog>[3];
type Timers = { setTimeout: (run: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };

/**
 * Time the test moves: a monotonic clock and the wall clock advance together, and timers run in order as it passes.
 * Replica reads and writes in tests are synchronous SQLite behind promises, so waiting for `setImmediate` lets every
 * piece of work started so far finish or reach a timer.
 */
export function manualTime() {
  let mono = 1_000;
  let real = START;
  let nextId = 0;
  const pending = new Map<number, { at: number; run: () => void; stack?: string }>();
  // NIBLOFT_TIMER_STACKS=1 records where each timer was set, for the error a timer loop throws.
  const stacks = !!process.env.NIBLOFT_TIMER_STACKS;
  const quiet = async () => {
    for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const timers: Timers = {
    setTimeout: (run, ms) => {
      const id = ++nextId;
      pending.set(id, { at: mono + Math.max(0, ms), run, stack: stacks ? new Error().stack : undefined });
      return id;
    },
    clearTimeout: (handle) => void pending.delete(handle as number),
  };
  return {
    now: () => mono,
    real: () => real,
    timers,
    quiet,
    /** Lets `ms` pass, running each timer that comes due and letting its work finish. */
    async advance(ms: number) {
      const end = mono + ms;
      await quiet();
      // A timer that sets itself again for the same moment would never let time pass: fail instead of hanging.
      let ran = 0;
      let at = mono;
      for (;;) {
        let next: [number, { at: number; run: () => void; stack?: string }] | undefined;
        for (const entry of pending) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        if (next[1].at !== at) ran = 0;
        at = next[1].at;
        if (++ran > 5_000) throw new Error(`Timers loop at ${at}${next[1].stack ? `, set at ${next[1].stack}` : ""}`);
        pending.delete(next[0]);
        real += Math.max(0, next[1].at - mono);
        mono = Math.max(mono, next[1].at);
        next[1].run();
        await quiet();
      }
      real += end - mono;
      mono = end;
      await quiet();
    },
  };
}
export type ManualTime = ReturnType<typeof manualTime>;

const trashed = (id: string) => ({ id, workspaceId: "w", pageType: null, title: id, icon: null, deletedAt: "2027-01-15T10:00:00.000Z" });

/** A paragraph-writing author: a browser, or the server's own copy, handing out the update of each change. */
export function author(clientID?: number) {
  const doc = new Y.Doc();
  if (clientID !== undefined) doc.clientID = clientID;
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  let last: Uint8Array | undefined;
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== "remote") last = update;
  });
  const paragraph = (text: string) => {
    const element = new Y.XmlElement("paragraph");
    element.insert(0, [new Y.XmlText(text)]);
    return element;
  };
  const take = () => {
    const update = last!;
    last = undefined;
    return update;
  };
  return {
    doc,
    append(text: string) {
      fragment.push([paragraph(text)]);
      return take();
    },
    /** Adds text at the end of the paragraph at `index`. */
    extend(index: number, text: string) {
      const target = (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
      target.insert(target.length, text);
      return take();
    },
    /** Inserts text at `offset` of the paragraph at `index`. */
    insert(index: number, offset: number, text: string) {
      const target = (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
      target.insert(offset, text);
      return take();
    },
    receive(update: Uint8Array) {
      Y.applyUpdate(doc, update, "remote");
    },
    state: () => Y.encodeStateAsUpdate(doc),
    destroy: () => doc.destroy(),
  };
}

/** The text of each paragraph in a document, from the model. */
export function paragraphs(doc: Y.Doc): string[] {
  return doc
    .getXmlFragment(DOCUMENT_FIELD)
    .toArray()
    .map((node) =>
      node instanceof Y.XmlElement
        ? node
            .toArray()
            .map((child) => (child instanceof Y.XmlText ? child.toString() : ""))
            .join("")
        : "",
    );
}

/** The display a fresh adapter shows for the document now. */
export function freshFlattening(doc: Y.Doc) {
  const binding = bindDocument(doc.getXmlFragment(DOCUMENT_FIELD));
  try {
    return freshDisplay(doc, binding);
  } finally {
    binding.destroy();
  }
}

export type Fault = {
  snapshot?: (pageId: string) => Error | "lose" | undefined;
  /** The sender's read before a send (`MoveRepair`), which `snapshot` does not see. */
  senderSnapshot?: (pageId: string) => Error | "lose" | undefined;
  changes?: () => Error | undefined;
  send?: (pageId: string, updates: readonly { id: string; update: string }[], strict: boolean) => Error | "lose" | undefined;
};

/**
 * A server, a clock and an iPad whose replica survives kills. Each launch opens the replica again with its own
 * drafts, sender and editing sessions, as the app does after a relaunch. The catalog the iPad holds changes only when
 * a launch publishes it.
 */
/**
 * `clientIds`: the Yjs client ID each editing document takes before its first edit, which its session's move tracker
 * learns as this iPad's own. Yjs orders concurrent inserts by client ID, so a run that should repeat exactly draws them
 * from its seed.
 */
/**
 * `strict`: the server's discovery advertises strict updates, and the sender sends them (the README, "Sending and
 * refusals"); a launch can say otherwise. `team`: the pages are in a shared space, not one of the account's own.
 */
export async function world(
  cleanup: (() => Promise<unknown>)[], pages: PageFrame[] = [page("p")], options: { clientIds?: () => number; team?: boolean; strict?: boolean; records?: boolean } = {},
) {
  const time = manualTime();
  const server = new FakeServer(() => time.real());
  cleanup.push(async () => server.destroy());
  const newId = () => uuid7(randomBytes(16), time.real());
  /** Another iPad of the same account, with its own replica, catalog, faults and request log, on the same server. */
  const device = () => ipad(cleanup, time, server, newId, pages, options);
  return { time, server, newId, device, ...device() };
}

function ipad(
  cleanup: (() => Promise<unknown>)[], time: ManualTime, server: FakeServer, newId: () => string, pages: PageFrame[],
  { clientIds, team = false, strict: strictDefault = false, records: checked = true }: { clientIds?: () => number; team?: boolean; strict?: boolean; records?: boolean },
) {
  const seeded = new WeakSet<Y.Doc>();
  const root = makeTestTempDir("nibloft-session-");
  cleanup.push(() => removeTestTempDir(root));
  const catalog = { session: "session", generation: server.generation, frames: pages, trash: [] as string[], seq: 1 };
  const fault: Fault = {};
  const log: { kind: "changes" | "snapshot" | "send"; pageId?: string; at: number; vector?: boolean }[] = [];
  /**
   * Every update this iPad's sender delivered to the server, with the time and the page's head on the server's Document
   * clock after it, which orders it among every write to the page.
   */
  const sent: { at: number; order: number; id: string; update: Uint8Array }[] = [];
  /**
   * The page's head on the server's Document clock at each read whose answer reached this iPad: its sessions' pulls
   * (`session`), its body downloads (`body`), its sender's read before a send for moves (`moves`), all of which the iPad
   * stores, and the sender's other reads (`sender`), which leave its document as it was. A read with a lower head than
   * a send (`sent`) came before it.
   */
  // Every row's record is checked at the end of each write. `records: false` leaves that out, for a test that measures
  // the write; so does NIBLOFT_RECORDS=0, to run these tests on sources that write none.
  const records = !checked || process.env.NIBLOFT_RECORDS === "0" ? undefined : new RecordWatch(foundRecords);
  const reads: { kind: "session" | "body" | "moves" | "sender"; pageId: string; order: number }[] = [];

  /**
   * `realQueue`: the session holds the page through a real `DownloadQueue`, which downloads a missing body itself
   * (a held page is selected like an open reader) and serves `readDocument`; otherwise a stand-in hold, and bodies come
   * only from `download`. `followBodies: false`: the real queue is given no `newId`, so it stores a newer body under
   * unsent editor rows as it did before `followBody`. `staleDiscovery`: reading discovery again leaves it as it was, as
   * a server whose discovery still advertises strict updates while its update route refuses the field does.
   */
  async function launch(options: { online?: () => boolean; realQueue?: boolean; followBodies?: boolean; strict?: boolean; staleDiscovery?: boolean } = {}) {
    const files = nodeFiles(root);
    const manager = new ReplicaManager(nodeSql, files);
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const replica = await manager.open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    let alive = true;
    let online = options.online ?? (() => true);
    const available = () => alive;
    const drafts = new DocumentDrafts(replica, available, newId, () => true, time.real, time.now);
    let refreshes = 0;
    let discoveryReads = 0;
    let strict = options.strict ?? strictDefault;
    const sendContext: SendContext = {
      wire: {
        send: async (pageId, wireGeneration, updates, beforeSend, strictRequest = false) => {
          const guard = await beforeSend();
          const start = async () => {
            log.push({ kind: "send", pageId, at: time.now() });
            const failure = fault.send?.(pageId, updates, strictRequest);
            if (failure instanceof Error) throw failure;
            // The device session this iPad signed in with: the server binds its receipts to it.
            server.session = catalog.session;
            server.handle(pageId, wireGeneration, updates, strictRequest);
            for (const { id, update } of updates)
              sent.push({ at: time.now(), order: Number(server.sequence(pageId)), id, update: Buffer.from(update, "base64url") });
            if (failure === "lose") throw new ConnectionError("timeout", { delivery: "unknown" });
          };
          await (guard ? guard(start) : start());
        },
        // Only the read before a send for moves (`repairMoves` in send.ts) passes a state vector (these pages' are never
        // over its limit); the sender's other reads (a strict round, reconciling, expired IDs, missing dependencies)
        // pass none.
        snapshot: async (pageId, wireGeneration, stateVector, beforeSend) => {
          const guard = await beforeSend?.();
          const start = async () => {
            const failure = fault.senderSnapshot?.(pageId);
            if (failure instanceof Error) throw failure;
            const snapshot = server.snapshotAt(pageId, wireGeneration, stateVector);
            if (failure === "lose") throw new ConnectionError("timeout", { delivery: "unknown" });
            reads.push({ kind: stateVector ? "moves" : "sender", pageId, order: Number(server.sequence(pageId)) });
            if (!stateVector && pageId === "p") records?.senderRead(snapshot.update);
            // As `documentUpdateWire` answers it: without the page's sequence and revision.
            return { update: snapshot.update, stateVector: snapshot.stateVector };
          };
          return guard ? guard(start) : start();
        },
      },
      online: () => alive && online(),
      refresh: async () => {
        refreshes++;
      },
      strict: () => strict,
      refreshDiscovery: async () => {
        discoveryReads++;
        if (!options.staleDiscovery) strict = server.strictUpdates;
      },
    };
    const detachSender = drafts.sender.attach(sendContext, time.timers);
    const holds = new Map<string, number>();
    /** Per held page, its sessions, as the queue asks them for a newer body (`holdForEditing`). */
    const applying = new Map<string, Set<EditingHold>>();
    const released: string[] = [];
    let queue: DownloadQueue | undefined;
    if (options.realQueue) {
      const bodies: BodyDownloader = {
        kind: "document",
        async fetch({ pageId, generation: wanted, beforeSend }) {
          await beforeSend?.();
          beforeSend?.checkAtDispatch?.();
          if (wanted !== server.generation) throw refuse(409, "mobile_generation_changed");
          if (server.access.get(pageId) === "hidden") throw refuse(404, "not_found");
          reads.push({ kind: "body", pageId, order: Number(server.sequence(pageId)) });
          return { version: server.sequence(pageId), bytes: server.snapshot(pageId).update, dependencies: [], requiredAssets: [] };
        },
        verify: () => true,
        bytes: (body) => body.bytes.length,
      };
      queue = new DownloadQueue(replica, {
        wire: {
          bodies: new Map([["document", bodies]]),
          manifest: async () => [],
          changes: async (wanted, documents) => server.changes(wanted, documents),
          chunk: async () => ({ bytes: new Uint8Array(), restart: false }),
        },
        now: time.real,
        freeBytes: async () => 8 * 1024 ** 3,
        randomId: files.randomId,
        ...(options.followBodies === false ? {} : { newId }),
        network: () => (alive && online() ? "online" : "offline"),
        account: () => alive,
        digest: (path) => files.digest(path),
        fingerprint: files.fingerprint,
      });
      const stopping = queue;
      cleanup.push(async () => {
        stopping.stop();
        await stopping.settled().catch(() => undefined);
      });
    }
    const wire: RemoteWire = {
      changes: async (generation, documents, beforeSend) => {
        await beforeSend();
        beforeSend.checkAtDispatch?.();
        log.push({ kind: "changes", at: time.now() });
        const failure = fault.changes?.();
        if (failure) throw failure;
        return server.changes(generation, documents);
      },
      snapshot: async (pageId, generation, stateVector, beforeSend) => {
        await beforeSend();
        beforeSend.checkAtDispatch?.();
        log.push({ kind: "snapshot", pageId, at: time.now(), vector: !!stateVector });
        const failure = fault.snapshot?.(pageId);
        if (failure instanceof Error) throw failure;
        const snapshot = server.snapshotAt(pageId, generation, stateVector);
        if (failure === "lose") throw new ConnectionError("timeout", { delivery: "unknown" });
        reads.push({ kind: "session", pageId, order: Number(server.sequence(pageId)) });
        return snapshot;
      },
    };
    const documents = new Map<string, () => Y.Doc>();
    const sessions = new DocumentSessions({
      replica,
      drafts,
      downloads: {
        holdForEditing(pageId, hold) {
          holds.set(pageId, (holds.get(pageId) ?? 0) + 1);
          const set = applying.get(pageId) ?? new Set<EditingHold>();
          if (hold) set.add(hold);
          applying.set(pageId, set);
          const release = queue?.holdForEditing(pageId, hold);
          let held = true;
          return () => {
            if (!held) return;
            held = false;
            if (hold) set.delete(hold);
            holds.set(pageId, holds.get(pageId)! - 1);
            released.push(pageId);
            release?.();
          };
        },
      },
      wire,
      available,
      active: () => alive && online(),
      newId,
      tracking: { user: { id: "ipad", name: "iPad" }, now: time.real },
      controller: (doc, pageId) => {
        documents.set(pageId, doc);
        if (clientIds && !seeded.has(doc())) {
          seeded.add(doc());
          doc().clientID = clientIds();
          // The build's move tracker took the document's first client ID as this iPad's own; the app never changes it.
          // Without the new one, the tracker would count this iPad's typing as another replica's: nothing to follow,
          // and no read before a send for it.
          (sessions as unknown as { sessions: Map<string, { tracker?: { addOwn(client: number): void } }> }).sessions
            .get(pageId)
            ?.tracker?.addOwn(doc().clientID);
        }
        // Card previews refresh on the manual clock, after the controller's debounce.
        const schedule = (run: () => void, ms: number) => {
          const handle = time.timers.setTimeout(run, ms);
          return () => time.timers.clearTimeout(handle);
        };
        return { describe: documentDescriber(doc, describeOptions), schedule };
      },
      refresh: async () => {
        refreshes++;
      },
      timers: time.timers,
      clock: time.now,
    });
    cleanup.push(async () => {
      sessions.destroy();
      detachSender();
    });
    records?.watch({ drafts, sessions });
    const writeFaults = records?.checkWrites(replica);
    const checkRecords = async () => {
      const faults = [...(writeFaults?.() ?? []), ...(alive ? ((await records?.check(replica)) ?? []) : [])];
      if (faults.length) throw new Error(`Records on disk:\n${faults.join("\n")}`);
    };

    async function publish(update: Partial<Omit<typeof catalog, "seq">> = {}) {
      Object.assign(catalog, update);
      const list = [
        {
          type: "sidebar",
          hidden: [],
          homePageId: null,
          inboxPageId: null,
          captureTargetPageId: null,
          trash: { pages: catalog.trash.map(trashed), more: false },
        },
        { ...space(), kind: team ? "shared" : "account" },
        ...catalog.frames,
      ] as Catalog;
      catalog.seq++;
      await replaceCatalog(
        replica,
        catalog.session,
        { incarnation: catalog.generation, seq: String(catalog.seq), frameCount: list.length, proof: "x".repeat(43) },
        list,
        time.real(),
      );
    }

    if (!(await replica.read("SELECT 1 FROM sync_catalog")).length) await publish();

    /** A pane on a page, with the display a Swift view would hold. */
    function open(pageId = "p") {
      let view: ViewModel | undefined;
      const deliveries: Delivery[] = [];
      let sequence = 0;
      const pane: DocumentPane = sessions.open(pageId, (delivery) => {
        deliveries.push(delivery);
        if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
        else view?.receive(delivery);
      });
      const lastText = () => {
        const blocks = view!.blocks;
        for (let index = blocks.length - 1; index >= 0; index--) if (blocks[index]!.kind !== "card" && blocks[index]!.kind !== "divider") return index;
        throw new Error("No text block");
      };
      const edit = (value: Edit): Acknowledgment => {
        const at = deliveries.length;
        pane.receive({ type: "edits", revision: view?.revision ?? 0, edits: [{ sequence: ++sequence, edit: value }] });
        const acks = deliveries.slice(at).find((delivery) => delivery.type === "acks");
        if (!acks || acks.type !== "acks") throw new Error("No acknowledgment");
        return acks.acks[0]!;
      };
      return {
        pane,
        deliveries,
        get view() {
          return view;
        },
        /** The display's text blocks. */
        text: () => view?.blocks.map(blockText) ?? [],
        edit,
        /** Types at the end of the last text block, or of the block at `index`. */
        type(text: string, index?: number) {
          const block = view!.blocks[index ?? lastText()]!;
          return edit({ type: "insert", at: { block: block.ref, offset: blockText(block).length }, text });
        },
        /** Types at an offset of the block at `index`. */
        insert(index: number, offset: number, text: string) {
          return edit({ type: "insert", at: { block: view!.blocks[index]!.ref, offset }, text });
        },
        /** Enter at the end of the last text block. */
        enter() {
          const block = view!.blocks[lastText()]!;
          return edit({ type: "split", at: { block: block.ref, offset: blockText(block).length } });
        },
        paste(text: string) {
          const block = view!.blocks[lastText()]!;
          const point = { block: block.ref, offset: blockText(block).length };
          return edit({ type: "paste", range: { from: point, to: point }, text });
        },
        /** Deletes `from` to `to` of the block at `index`. */
        remove(index: number, from: number, to: number) {
          const ref = view!.blocks[index]!.ref;
          return edit({ type: "delete", range: { from: { block: ref, offset: from }, to: { block: ref, offset: to } } });
        },
        /** Several edits in one batch, as Swift sends the edits it queued while one was in flight. */
        batch(values: readonly Edit[]): readonly Acknowledgment[] {
          const at = deliveries.length;
          pane.receive({ type: "edits", revision: view?.revision ?? 0, edits: values.map((value) => ({ sequence: ++sequence, edit: value })) });
          const acks = deliveries.slice(at).find((delivery) => delivery.type === "acks");
          if (!acks || acks.type !== "acks") throw new Error("No acknowledgment");
          return acks.acks;
        },
        undo: () => edit({ type: "undo" }),
        redo: () => edit({ type: "redo" }),
        close: () => pane.close(),
      };
    }

    return {
      manager,
      replica,
      drafts,
      sessions,
      holds,
      released,
      documents,
      sendContext,
      refreshes: () => refreshes,
      /** How often the sender read the server's discovery again. */
      discoveryReads: () => discoveryReads,
      /** What the sender did with strict sends. */
      strictCounts: () => drafts.sender.strictCounts(),
      publish,
      open,
      setOnline(value: () => boolean) {
        online = value;
      },
      /**
       * Stores the server's current state of the page as its downloaded body, at the server's sequence, as the download
       * queue does (`saveMetadata`): through the page's session once it has read the page, in one write with what the body
       * calls for, or in a write of the queue's own, with the rebuild (`followBody`). Resolves with whether the body is
       * stored: a disk error leaves it to a later download, as the queue's backoff does. `left`: the rows that had left
       * when the body was asked for, all of them by default.
       */
      async download(pageId = "p", left?: ReadonlySet<string>): Promise<boolean> {
        const { update } = server.snapshot(pageId);
        const version = server.sequence(pageId);
        const session = () => [...(applying.get(pageId) ?? [])].find((hold) => hold.applies());
        const write = (applied: boolean) =>
          function* (tx: WriteTransaction): Task<boolean> {
            if (!applied && session()) return false;
            if (!applied) {
              const dispatched = yield* tx.all<{ operation_id: string }>(dispatchedRows, [pageId]);
              yield* followBody(tx, replica, pageId, update, newId, left ?? new Set(dispatched.map((row) => row.operation_id)));
            }
            yield* saveBody(tx, pageId, update, catalog.generation);
            yield* tx.run({ table: "download_pages", key: pageId }, "UPDATE download_pages SET version = ? WHERE page_id = ?", [version, pageId]);
            return true;
          };
        try {
          for (;;) {
            const stored = await session()?.store({ bytes: update, version }, write(true));
            if (stored === false) return false;
            if (!stored && !(await replica.write(write(false)))) continue;
            reads.push({ kind: "body", pageId, order: Number(version) });
            return true;
          }
        } catch (error) {
          if (error instanceof DownloadFenced || /disk I\/O error/.test(String(error))) return false;
          throw error;
        }
      },
      /** Waits for queued edits, then runs one sending pass. */
      async send() {
        await drafts.journal.settled();
        await drafts.sender.flush(sendContext);
        await time.quiet();
      },
      /** Waits for the sessions' loads, merges and journal writes, and the download queue's work. */
      async settle() {
        await time.advance(0);
        await queue?.settled();
        for (const pageId of [...holds.keys()]) await sessions.session(pageId)?.settled();
        await drafts.journal.settled();
        await queue?.settled();
        await time.advance(0);
        await checkRecords();
      },
      /** The real download queue, with `realQueue`. */
      queue,
      /** The process dies: nothing more of this launch reaches the replica. */
      kill() {
        alive = false;
        queue?.stop();
        files.invalidate();
      },
      alive: () => alive,
      /** Throws when a row of page "p" on disk has no record that agrees with it. */
      checkRecords,
      rows: (pageId = "p") => replica.readSnapshot((tx) => readPendingRows(tx, pageId)),
      allRows: (pageId = "p") =>
        replica.read<{ sequence: number; operation_id: string; origin: string; acknowledged: number; bytes: Uint8Array }>(
          "SELECT sequence, operation_id, origin, acknowledged, bytes FROM document_updates WHERE page_id = ? ORDER BY sequence",
          [pageId],
        ),
      edits: (pageId = "p") =>
        replica.read<{ operation_id: string; typed: string; session: string; generation: string }>(
          "SELECT e.operation_id, e.typed, e.session, e.generation FROM document_edits e JOIN document_updates u ON u.operation_id = e.operation_id AND u.page_id = e.page_id WHERE e.page_id = ? ORDER BY u.sequence",
          [pageId],
        ),
      recovered: (pageId = "p") => replica.readSnapshot((tx) => readRecoveredText(tx, pageId)),
      head: async (pageId = "p") =>
        (
          await replica.read<{ generation: string; sequence: string; revision: string; blocked: string | null }>(
            "SELECT generation, sequence, revision, blocked FROM document_heads WHERE page_id = ?",
            [pageId],
          )
        )[0],
      /** The page as a relaunch would open it: the downloaded body and every row, in sequence order. */
      async stored(pageId = "p") {
        const [body] = await replica.read<{ body: Uint8Array }>("SELECT body FROM download_pages WHERE page_id = ?", [pageId]);
        const rows = await replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = ? ORDER BY sequence", [pageId]);
        const doc = new Y.Doc();
        doc.getXmlFragment(DOCUMENT_FIELD);
        if (body) Y.applyUpdate(doc, body.body);
        for (const { bytes } of rows) Y.applyUpdate(doc, bytes);
        return doc;
      },
    };
  }

  return { root, catalog, fault, log, sent, reads, launch };
}
export type Device = ReturnType<typeof ipad>;
export type World = Awaited<ReturnType<typeof world>>;
export type Launch = Awaited<ReturnType<World["launch"]>>;
export type TestPane = ReturnType<Launch["open"]>;

/** Counts whole-word occurrences of `word` in `text`. */
export const occurrences = (text: string, word: string) => text.match(new RegExp(`(?<![\\w-])${word}(?![\\w-])`, "g"))?.length ?? 0;

/** A replica handle for scanning. */
export type { Replica };
