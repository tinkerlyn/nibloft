import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, mergeUpdates, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { draftTexts, readRecoveredText } from "../../../src/document/edit/access";
import { discardDocumentEdits, setHeadBlock } from "../../../src/document/edit/journal";
import type { DocumentSnapshot, SendContext, StrictCounts } from "../../../src/document/edit/send";
import { SidebarEdits } from "../../../src/sidebar/edits";
import type { Replica } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { replaceCatalog } from "../../../src/sync/catalog";
import { uuid7 } from "../../../src/sync/outbox";
import { generation as firstGeneration, identity, page } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { FakeServer, refuse, type Access } from "./fake-server";
import { rerunnable } from "./helpers";
import { scanReplica } from "./replica-scan";
import { describeRecords, recordCounts, RecordWatch } from "./record-check";
import { typedIn } from "./record-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

const DAY = 86_400_000;
const MINUTE = 60_000;
const EDITORS = ["alpha", "beta"];
/** Over every seed: the editors' rows found on disk. */
const recordsFound = recordCounts();
/**
 * NIBLOFT_SEND_STRICT=1: the server advertises strict updates and checks strict batches (the README, "Sending and
 * refusals"); each seed prints what the senders did with them, fallbacks by reason included.
 */
const STRICT = process.env.NIBLOFT_SEND_STRICT === "1";
const RESTORED = "c".repeat(32);
const TOKEN = /[txd]\d+-\d+/g;
/** Letters only someone else's web lines on the draft page use: a record holding one holds a fragment of their text. */
const FOREIGN = "KQXZJV";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** What the runs generated, over every seed, so the last test can show that each case occurred. */
const events: Record<string, number> = {};
const count = (event: string) => {
  events[event] = (events[event] ?? 0) + 1;
};

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { next, below, chance: (p: number) => next() < p, pick: <T>(items: readonly T[]) => items[below(items.length)]! };
}

/**
 * Whether recovery text holds the token `name`, and not only as the start of a longer token: not followed by a digit,
 * or followed by `glued`, the digit the next record starts with, where the token ends its own record.
 */
const holds = (text: string, name: string, glued?: string) => new RegExp(`${name}(?!\\d)`).test(text) || (glued !== undefined && text.includes(name + glued));
const occurrences = (text: string, name: string) => text.match(new RegExp(`(?<![\\w-])${name}(?![\\w-])`, "g"))?.length ?? 0;
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const engineFor = (replica: Replica) =>
  SyncEngine.open(replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes });

type Device = { replica: Replica; drafts: DocumentDrafts; alive: () => boolean; kill: () => void };
/** The page created on this iPad, and the pane the person types in: its text and the base of its last accepted save. */
type Draft = { id: string; generation: string; open: boolean; pane?: { text: string; base: Uint8Array } };
type Catalog = Parameters<typeof replaceCatalog>[3];

/**
 * Two pages edited in the editor and one page created on this iPad, sent by one sender through a server that applies
 * the route's rules, with faults on the way: lost replies, kills, timeouts, 5xx before and after the server applied,
 * 408, 413 from a proxy, 429, the checkpoint 503, receipts that bind an ID to other bytes, clocks ahead and behind,
 * edits a month old, web edits the server loses and the session repairs, content the server refuses, pages that
 * become missing, locked or read-only, a restore to a new generation the sender reconciles, pages moved to the trash
 * and restored, pages whose access ends (deleted from the trash, access revoked, no longer a Document) and comes
 * back, the iPad signing in again with unsent editor and draft rows, Retry and Discard. On the page created on this
 * iPad, web lines from someone else, and saves that type at the end, start a line, press Enter in a line and type on,
 * move a line (typing in the same save or not), save from a second pane on an older text, or were written by an earlier
 * build without their typed text.
 */
/** Two senders' strict counts added up. */
function addCounts(a: StrictCounts, b: StrictCounts): StrictCounts {
  const fallbacks = { ...a.fallbacks };
  for (const [reason, count] of Object.entries(b.fallbacks)) fallbacks[reason as keyof typeof fallbacks] += count;
  return {
    strict: a.strict + b.strict,
    refusals: a.refusals + b.refusals,
    rounds: a.rounds + b.rounds,
    named: a.named + b.named,
    recovered: a.recovered + b.recovered,
    discovery: a.discovery + b.discovery,
    fallbacks,
  };
}

async function run(seed: number, steps: number) {
  const rng = random(seed);
  const root = makeTestTempDir("nibloft-journal-random-");
  cleanup.push(() => removeTestTempDir(root));
  // Real time, the iPad's and the server's error against it, and the iPad's monotonic clock.
  let real = 1_800_000_000_000;
  let mono = 1_000;
  let deviceSkew = 0;
  let serverSkew = 0;
  const wall = () => real + deviceSkew;
  const advance = (ms: number) => {
    real += ms;
    mono += ms;
  };
  const newId = () => uuid7(randomBytes(16), wall());
  const server = new FakeServer(() => real + serverSkew);
  cleanup.push(async () => server.destroy());
  const log: string[] = [];
  const violations: string[] = [];
  const violate = (message: string) => violations.push(message);
  let faults = true;
  let sick: string | undefined;
  let sickRequests = 0;
  let token = 0;

  // Content the server refuses for a lasting reason.
  const poison = new Set<string>();
  server.invalid = (bytes) => [...poison].some((marker) => bytes.includes(marker));

  /** Every launch's sender, for the strict counts. */
  const senders: DocumentDrafts["sender"][] = [];
  // The editors' rows are written with Yjs alone here, so their records tell the typed name and nothing else.
  // NIBLOFT_RECORDS=0 leaves their check out, to run the walk on sources that write none.
  const watched = process.env.NIBLOFT_RECORDS === "0" ? [] : EDITORS;
  const writeFaults: (() => string[])[] = [];
  const watches = watched.map((pageId) => ({ pageId, records: new RecordWatch(recordsFound, { told: false }) }));
  async function open(): Promise<Device> {
    const files = nodeFiles(root);
    const replica = await new ReplicaManager(nodeSql, files).open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    let alive = true;
    const drafts = new DocumentDrafts(
      replica,
      () => alive,
      newId,
      () => true,
      wall,
      () => mono,
    );
    for (const pageId of EDITORS) drafts.sender.setRepair(pageId, repair(pageId));
    for (const { pageId, records } of watches) {
      records.watch({ drafts }, pageId);
      writeFaults.push(records.checkWrites(replica, pageId));
    }
    senders.push(drafts.sender);
    return {
      replica,
      drafts,
      alive: () => alive,
      kill() {
        alive = false;
        files.invalidate();
      },
    };
  }

  // The catalog the iPad holds. It follows the server's generation and access only when published.
  let seq = 1;
  let deviceGeneration = firstGeneration;
  let deviceSession = server.session;
  let sessions = 0;
  const draftPages: string[] = [];
  // Pages out of the catalog: in the trash, gone (deleted for good or access revoked), or no longer a Document.
  const out = new Map<string, "trash" | "gone" | "whiteboard">();
  // Editor pages whose editing session closed when the catalog showed a new generation; it reopens once the sender
  // has reconciled the page's rows.
  const stale = new Set<string>();
  function frame(id: string) {
    const access = server.access.get(id);
    const frame = out.get(id) === "whiteboard" ? { ...page(id), pageType: "whiteboard" } : page(id);
    if (access === "locked") return { ...frame, locked: true } as typeof frame;
    if (access === "forbidden") return { ...frame, role: "viewer" } as typeof frame;
    // A page the server reports missing stays listed: the catalog lags, or the route and the catalog disagree.
    return frame;
  }
  async function publish(replica: Replica) {
    // A new generation purges acknowledged rows; note them first.
    await record(replica);
    const trash = [...out].flatMap(([id, state]) =>
      state === "trash" ? [{ id, workspaceId: "w", pageType: null, title: id, icon: null, deletedAt: "2027-01-15T10:00:00.000Z" }] : [],
    );
    const frames = [
      { type: "sidebar", hidden: [], homePageId: "home", inboxPageId: null, captureTargetPageId: null, trash: { pages: trash, more: false } },
      // The pages are under Home, whose workspace has no space frame.
      page("home"),
      ...[...EDITORS, ...draftPages].filter((id) => out.get(id) !== "trash" && out.get(id) !== "gone").map(frame),
    ] as Catalog;
    seq++;
    await replaceCatalog(
      replica,
      server.session,
      { incarnation: server.generation, seq: String(seq), frameCount: frames.length, proof: "x".repeat(43) },
      frames,
      real,
    );
    const restore = deviceGeneration !== server.generation;
    if (restore || deviceSession !== server.session) for (const pageId of EDITORS) stale.add(pageId);
    // The sessions reopen from the new generation's body: what they received in the old one may not be in it.
    if (restore) pulled.clear();
    deviceGeneration = server.generation;
    deviceSession = server.session;
    // The download queue fetches the new generation's bodies.
    if (restore) for (const pageId of EDITORS) if (rng.chance(0.5)) await download(replica, pageId);
  }

  /**
   * The download queue stores the page's body of the catalog's generation, which the sender reconciles rows with.
   * The server keeps what it served, so the step that loses its last web edit no longer applies to that edit.
   */
  async function download(replica: Replica, pageId: string) {
    if (out.has(pageId) || server.access.get(pageId) === "hidden" || deviceGeneration !== server.generation) return;
    await replica.write((tx) =>
      tx.run(
        { table: "download_pages", key: pageId },
        `INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, ?, ?)
         ON CONFLICT(page_id) DO UPDATE SET generation = excluded.generation, version = excluded.version, body = excluded.body, reason = NULL`,
        [pageId, server.generation, String(seq), server.snapshot(pageId).update],
      ),
    );
    if (lastWeb?.pageId === pageId) lastWeb = undefined;
    count("download");
    const waiting = await replica.read("SELECT 1 FROM document_edits WHERE page_id = ? AND (session <> ? OR generation <> ?)", [
      pageId,
      deviceSession,
      deviceGeneration,
    ]);
    if (waiting.length) count("download before reconcile");
  }

  // What every request carried under each ID; IDs a refusal proved the server holds no receipt for; acknowledged IDs.
  const carried = new Map<string, string>();
  // The device session and restore generation each ID was last sent under: the server keeps receipts per both.
  const carriedUnder = new Map<string, string>();
  const proof = new Set<string>();
  // Snapshot requests per page.
  const snapshots = new Map<string, number>();
  const acked = new Set<string>();
  const discardedIds = new Set<string>();
  // IDs whose rows were pending when access to their page ended.
  const endedIds = new Set<string>();
  const inFlight = new Set<string>();

  function transport(device: Device, pageId: string, incarnation: string, updates: readonly { id: string; update: string }[], strict = false) {
    if (inFlight.has(pageId)) violate(`two requests in flight for ${pageId}`);
    for (const { id, update } of updates) {
      if ((carried.get(id) ?? update) !== update) violate(`ID ${id} was sent with other bytes`);
      carried.set(id, update);
      carriedUnder.set(id, `${server.session}:${incarnation}`);
    }
    let fault = faults ? rng.below(26) : -1;
    if (sick === pageId) fault = [11, 10, 5, 13][sickRequests++ % 4]!;
    log.push(`send ${pageId} ${updates.map(({ id }) => id.slice(-6)).join(",")} fault ${fault}`);
    if (fault === 0) throw new ConnectionError("timeout", { delivery: "unknown" });
    if (fault === 1) {
      device.kill();
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    if (fault === 2) throw refuse(502, "bad_gateway");
    if (fault === 3) throw refuse(429, "too_many_requests", 1_000 + rng.below(5_000));
    if (fault === 4 && updates.length > 1) throw apiError(413, "<html>Request Entity Too Large</html>");
    if (fault === 11) throw refuse(500, "internal");
    if (fault === 13) throw apiError(408, "<html>Request Timeout</html>");
    if (fault === 12) {
      // A receipt that binds a row's ID to other bytes, as a UUID collision would.
      const row = updates.find(({ id }) => server.receipt(pageId, id) === undefined);
      if (row) server.plant(pageId, row.id, "other");
    }
    inFlight.add(pageId);
    try {
      server.handle(pageId, incarnation, updates, strict);
    } catch (error) {
      const code = error instanceof ConnectionError ? (error.details.serverCode ?? error.code) : "unknown";
      count(code);
      log.push(`refused ${code}`);
      if (updates.length === 1 && (code === "document_update_id_reused" || code === "document_clock_skew")) proof.add(updates[0]!.id);
      // No receipt binds the row's bytes to its ID: a receipt for other bytes proves it as well.
      if (code === "document_update_expired") for (const { id, update } of updates) if (server.receipt(pageId, id) !== update) proof.add(id);
      throw error;
    } finally {
      inFlight.delete(pageId);
    }
    // A receipt now exists: no later refusal can prove otherwise.
    for (const { id } of updates) proof.delete(id);
    if (draftPages.includes(pageId)) count("draft rows sent");
    if (fault === 5 || fault === 6) throw new ConnectionError("timeout", { delivery: "unknown" });
    if (fault === 7) {
      device.kill();
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    if (fault === 8) {
      // The reply arrives, but the process dies before it acknowledges.
      device.kill();
      return;
    }
    if (fault === 9) throw refuse(503, "catalog_checkpoint_unavailable");
    if (fault === 10) {
      count("502 after apply");
      throw refuse(502, "bad_gateway");
    }
  }

  const context = (device: Device): SendContext => ({
    wire: {
      async send(pageId, incarnation, updates, beforeSend, strict) {
        if (!device.alive()) throw new ConnectionError("cancelled");
        // Every request carries the head of the page's rows, in order, all of the generation it names.
        const pending = await device.replica.read<{ id: string; generation: string | null; session: string | null }>(
          `SELECT u.operation_id AS id, coalesce(e.generation, d.generation) AS generation, coalesce(e.session, d.session) AS session FROM document_updates u
           LEFT JOIN document_edits e ON e.page_id = u.page_id AND e.operation_id = u.operation_id
           LEFT JOIN document_drafts d ON d.page_id = u.page_id
           WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
          [pageId],
        );
        const head = pending.slice(0, updates.length);
        if (updates.some(({ id }, i) => head[i]?.id !== id)) violate(`${pageId} sent rows that are not its head`);
        if (head.some((row) => row.generation !== incarnation)) violate(`${pageId} sent a row of another generation`);
        if (head.some((row) => row.session !== deviceSession)) violate(`${pageId} sent a row of another session`);
        const guard = await beforeSend();
        if (strict && !STRICT) violate(`${pageId} sent strict to a server that does not advertise it`);
        const start = async () => transport(device, pageId, incarnation, updates, strict);
        return guard ? guard(start) : start();
      },
      snapshot: async (pageId, incarnation) => {
        snapshots.set(pageId, (snapshots.get(pageId) ?? 0) + 1);
        if (incarnation !== server.generation) throw refuse(409, "mobile_generation_changed");
        return server.snapshot(pageId);
      },
    },
    online: () => device.alive(),
    refresh: async () => {
      if (device.alive() && rng.chance(0.6)) await publish(device.replica);
    },
    strict: () => STRICT,
  });

  // The editing documents, and the server state the iPad received for each page. After a relaunch a document is
  // rebuilt from that state, the server body and the journal, as the session does.
  const docs = new Map<string, Doc>();
  const pulled = new Map<string, Uint8Array>();
  const fresh = new Map<string, Uint8Array[]>();
  cleanup.push(async () => docs.forEach((doc) => doc.destroy()));
  const remember = (pageId: string, update: Uint8Array) => {
    const known = pulled.get(pageId);
    pulled.set(pageId, known ? mergeUpdates([known, update]) : update);
  };
  function pull(pageId: string) {
    const { update } = server.snapshot(pageId);
    applyUpdate(docs.get(pageId)!, update, "remote");
    remember(pageId, update);
  }
  async function rebuild(device: Device, pageId: string) {
    const doc = new Doc();
    const known = pulled.get(pageId);
    if (known) applyUpdate(doc, known, "remote");
    const { update } = server.snapshot(pageId);
    applyUpdate(doc, update, "remote");
    remember(pageId, update);
    const rows = await device.replica.read<{ bytes: Uint8Array }>(
      "SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
      [pageId],
    );
    for (const { bytes } of rows) applyUpdate(doc, bytes, "remote");
    docs.get(pageId)?.destroy();
    docs.set(pageId, doc);
    fresh.set(pageId, []);
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "remote") fresh.get(pageId)!.push(update);
    });
  }
  function insert(doc: Doc, name: string, near?: string) {
    const blocks = doc.getXmlFragment("default");
    const target = near ? blocks.toArray().findIndex((block) => block.toString().includes(` ${near} `)) : -1;
    if (target >= 0) {
      // Right after `near`, so that the edit depends on it.
      const text = (blocks.get(target) as XmlElement).get(0) as XmlText;
      text.insert(text.toString().indexOf(` ${near} `) + near!.length + 2, ` ${name} `);
    } else if (blocks.length && rng.chance(0.4)) {
      const paragraph = blocks.get(rng.below(blocks.length)) as XmlElement;
      const text = paragraph.get(0) as XmlText;
      // At either end, so that no token is split.
      text.insert(rng.chance(0.5) ? 0 : text.length, ` ${name} `);
    } else {
      const paragraph = new XmlElement("paragraph");
      paragraph.insert(0, [new XmlText(` ${name} `)]);
      blocks.insert(rng.below(blocks.length + 1), [paragraph]);
    }
  }

  /** The session's repair: the server state it received that the server lacks, or nothing when it holds none. */
  function repair(pageId: string) {
    return (_id: string, snapshot: DocumentSnapshot) => {
      const known = pulled.get(pageId);
      if (!known || !rng.chance(0.7)) return undefined;
      const doc = new Doc();
      const probe = new Doc();
      try {
        applyUpdate(doc, known);
        const missing = encodeStateAsUpdate(doc, snapshot.stateVector);
        applyUpdate(probe, snapshot.update);
        let changed = false;
        probe.on("update", () => {
          changed = true;
        });
        applyUpdate(probe, missing);
        if (!changed) return undefined;
        count("repair");
        return missing;
      } finally {
        doc.destroy();
        probe.destroy();
      }
    };
  }

  // A browser editing the same pages. Its unsaved state survives a server that loses its last save.
  const browsers = new Map(EDITORS.map((id) => [id, new Doc()]));
  cleanup.push(async () => browsers.forEach((doc) => doc.destroy()));
  const webTokens = new Set<string>();
  const webTokensOf = new Map(EDITORS.map((id) => [id, new Set<string>()]));
  let lastWeb: { pageId: string; before: Uint8Array; after: Uint8Array; name: string } | undefined;
  function webEdit(pageId: string) {
    const before = server.snapshot(pageId);
    const doc = new Doc();
    try {
      applyUpdate(doc, before.update);
      const name = `w${seed}-${token++}`;
      insert(doc, name);
      const update = encodeStateAsUpdate(doc, before.stateVector);
      server.web(pageId, update);
      applyUpdate(browsers.get(pageId)!, before.update);
      applyUpdate(browsers.get(pageId)!, update);
      lastWeb = { pageId, before: before.update, after: server.snapshot(pageId).stateVector, name };
      webTokens.add(name);
      webTokensOf.get(pageId)!.add(name);
    } finally {
      doc.destroy();
    }
  }
  function reconnectBrowsers() {
    for (const [pageId, doc] of browsers) server.web(pageId, encodeStateAsUpdate(doc, server.snapshot(pageId).stateVector));
  }

  const committed = new Map<string, string>();
  const lost = new Set<string>();
  const discarded = new Set<string>();
  const poisoned = new Set<string>();

  async function editorEdit(device: Device, pageId: string, step: number, mayKill: boolean, near?: string): Promise<string | undefined> {
    // No editing session is open on a page out of the catalog.
    if (out.has(pageId)) return;
    if (stale.has(pageId)) {
      // The session closed at the new generation and reopens once the sender has reconciled the page's rows.
      const waiting = await device.replica.read("SELECT 1 FROM document_edits WHERE page_id = ? AND (generation <> ? OR session <> ?)", [
        pageId,
        deviceGeneration,
        deviceSession,
      ]);
      if (waiting.length) {
        log.push(`step ${step}: ${pageId} waits for its rows to be reconciled`);
        return;
      }
      await rebuild(device, pageId);
      stale.delete(pageId);
    }
    // Content the server refuses is a fault too: once faults stop, edits are sound.
    const bad = faults && rng.chance(0.02);
    const name = `${bad ? "x" : "t"}${seed}-${token++}`;
    if (bad) {
      poison.add(` ${name} `);
      poisoned.add(name);
    }
    insert(docs.get(pageId)!, name, near);
    const pending = fresh.get(pageId)!;
    expect(pending).toHaveLength(1);
    const update = pending.pop()!;
    const queued = device.drafts.journal.queue({
      pageId,
      session: deviceSession,
      generation: deviceGeneration,
      update,
      typed: name,
      record: typedIn(update, name),
    });
    if (mayKill && rng.chance(0.05)) {
      // A kill while the row commits: either the row committed or the edit is lost.
      for (let tick = rng.below(6); tick > 0; tick--) await Promise.resolve();
      log.push(`step ${step}: edit ${name} with kill`);
      device.kill();
    } else log.push(`step ${step}: edit ${name}`);
    await queued.then(
      () => committed.set(name, pageId),
      () => lost.add(name),
    );
    return name;
  }

  let draft: Draft | undefined;
  async function createDraft(device: Device) {
    const id = randomUUID();
    draftPages.push(id);
    webTokensOf.set(id, new Set());
    await new SidebarEdits(engineFor(device.replica)).create({ id, workspaceId: "w", title: "Draft", parentId: "home", linkInParent: false });
    await device.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    await publish(device.replica);
    draft = { id, generation: deviceGeneration, open: true };
    log.push(`draft ${id}`);
  }

  /** Where Enter can go: after a space inside a line, so that no token is split. */
  function enterAt(text: string) {
    const places = [...text].flatMap((character, index) => (character === " " && index + 1 < text.length && text[index + 1] !== "\n" ? [index + 1] : []));
    if (!places.length) return;
    const at = rng.pick(places);
    return `${text.slice(0, at)}\n${text.slice(at)}`;
  }
  /** Two lines swapped, as a drag in the field moves one. */
  function swapLines(text: string) {
    const lines = text.split("\n");
    if (lines.length < 2) return;
    const a = rng.below(lines.length);
    let b = rng.below(lines.length - 1);
    if (b >= a) b++;
    [lines[a], lines[b]] = [lines[b]!, lines[a]!];
    return lines.join("\n");
  }
  const append = (text: string, name: string) => (text ? `${text} ${name}` : name);
  // How each token typed into the draft was saved: a token saved together with a move is not recorded as typed, and
  // nor is any token of a row an earlier build wrote. Those may be lost when access ends; every other one may not.
  const unrecorded = new Set<string>();
  const dropped = new Set<string>();
  /** The drafts each run of the app has a pane open on. */
  const panes = new WeakMap<DocumentDrafts, Set<string>>();

  /**
   * The person saves the draft from a pane. The pane follows the replica, except now and then a second pane still on
   * an older text, which only starts a line: a move or a line split from an older base would delete what was typed in
   * that line since, as two panes of a plain-text field do. Web edits on the draft page only add lines, for the same
   * reason. A save the page's access refuses is lost like a save a kill interrupts, and the pane keeps its text.
   */
  async function draftEdit(device: Device, step: number, mayKill: boolean) {
    if (!draft?.open || out.has(draft.id)) return;
    const current = draft;
    const name = `d${seed}-${token++}`;
    // The pane that saves is open on the draft, as the reader's is: it holds the draft, which a read with no pane open
    // would retire once a downloaded body covers it. It stays open until the app is killed.
    const open = panes.get(device.drafts) ?? new Set<string>();
    panes.set(device.drafts, open);
    if (!open.has(current.id)) {
      open.add(current.id);
      device.drafts.retain(current.id);
    }
    const read = await device.drafts.read(current.id).catch(() => undefined);
    const editable = !!read?.base && (!read.issue || read.issue === "upgrade" || read.issue === "clock");
    const second = !!current.pane && editable && read!.text !== current.pane.text && rng.chance(0.25);
    if (editable && !second) current.pane = { text: read!.text, base: read!.base! };
    const pane = current.pane;
    if (!pane) return;
    let kind: string;
    let text: string;
    const choice = rng.below(10);
    const entered = !second && (choice === 4 || choice === 5) ? enterAt(pane.text) : undefined;
    const swapped = !second && choice >= 6 ? swapLines(pane.text) : undefined;
    if (second) [kind, text] = ["second pane", `${pane.text}\n${name}`];
    else if (entered) [kind, text] = ["Enter in a line", append(entered, name)];
    else if (swapped && choice < 8) [kind, text] = ["move", swapped];
    else if (swapped) [kind, text] = ["move and typing", append(swapped, name)];
    else if (choice >= 2 && pane.text) [kind, text] = ["new line", `${pane.text}\n${name}`];
    else [kind, text] = ["typing", append(pane.text, name)];
    const typed = text.includes(name);
    const [last] = device.alive()
      ? await device.replica.read<{ sequence: number }>("SELECT coalesce(max(sequence), 0) AS sequence FROM document_updates WHERE page_id = ?", [current.id])
      : [{ sequence: 0 }];
    const saved = device.drafts.save(current.id, text, pane.base);
    if (mayKill && rng.chance(0.05)) {
      for (let tick = rng.below(6); tick > 0; tick--) await Promise.resolve();
      log.push(`step ${step}: draft ${kind} ${name} with kill`);
      device.kill();
    } else log.push(`step ${step}: draft ${kind} ${name}`);
    const base = await saved.then(
      (value) => value,
      () => undefined,
    );
    if (!base) {
      if (typed) lost.add(name);
      // The draft waits for its body (its page came back from the trash, which removed it): the open reader asks the
      // queue for it, so the next edit finds the whole text.
      if (read?.awaitingBody && device.alive()) {
        count("draft waits for its body");
        await download(device.replica, current.id);
      }
      return;
    }
    current.pane = { text, base };
    count(`draft ${kind}`);
    if (typed) committed.set(name, current.id);
    if (kind.startsWith("move") && typed) unrecorded.add(name);
    if (!device.alive()) return;
    const [row] = await device.replica.read<{ operation_id: string; typed: string | null }>(
      `SELECT u.operation_id, t.typed FROM document_updates u
       LEFT JOIN document_draft_edits t ON t.page_id = u.page_id AND t.operation_id = u.operation_id
       WHERE u.page_id = ? AND u.origin = 'local' AND u.sequence > ? ORDER BY u.sequence DESC LIMIT 1`,
      [current.id, last!.sequence],
    );
    if (!row) return;
    // What the save typed is recorded with its row whenever the save moved nothing.
    if (typed && !kind.startsWith("move") && !row.typed?.includes(name)) violate(`the draft save (${kind}) of ${name} recorded ${JSON.stringify(row.typed)}`);
    if (rng.chance(0.1)) {
      // As builds up to 11 wrote draft rows.
      await device.replica.write((tx) =>
        tx.run({ table: "document_draft_edits", key: current.id }, "DELETE FROM document_draft_edits WHERE page_id = ? AND operation_id = ?", [
          current.id,
          row.operation_id,
        ]),
      );
      if (typed) unrecorded.add(name);
      count("draft row of an earlier build");
    }
  }

  /** Someone adds a line to the draft page on the web, and the iPad downloads the page's body. */
  async function draftWebEdit(device: Device, step: number) {
    if (!draft?.open || out.has(draft.id) || server.access.get(draft.id) === "hidden") return;
    const pageId = draft.id;
    const before = server.snapshot(pageId);
    const doc = new Doc();
    try {
      applyUpdate(doc, before.update);
      const name = `w${seed}-${token++}`;
      const word = Array.from({ length: 1 + rng.below(3) }, () => FOREIGN[rng.below(FOREIGN.length)]).join("");
      const blocks = doc.getXmlFragment("default");
      const paragraph = new XmlElement("paragraph");
      paragraph.insert(0, [new XmlText(` ${name} ${word} `)]);
      blocks.insert(rng.below(blocks.length + 1), [paragraph]);
      server.web(pageId, encodeStateAsUpdate(doc, before.stateVector));
      webTokens.add(name);
      webTokensOf.get(pageId)!.add(name);
      log.push(`step ${step}: web line ${name} ${word} on the draft ${pageId}`);
      count("draft web edit");
    } finally {
      doc.destroy();
    }
    await download(device.replica, pageId);
  }
  async function discardDraft(device: Device) {
    if (!draft?.open) return;
    const rows = await device.replica.read<{ id: string }>(
      "SELECT operation_id AS id FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0",
      [draft.id],
    );
    await device.drafts.discard(draft.id);
    for (const { id } of rows) discardedIds.add(id);
    draft.open = false;
    for (const [name, pageId] of committed) if (pageId === draft.id) discarded.add(name);
    count("discard");
    log.push(`discard draft ${draft.id}`);
  }

  /** Discard on an editor page: its unsent rows go, and the editor shows the server's state again. */
  async function discardEditor(device: Device, pageId: string) {
    const rows = await device.replica.read<{ id: string; typed: string | null }>(
      `SELECT u.operation_id AS id, e.typed FROM document_updates u
       LEFT JOIN document_edits e ON e.page_id = u.page_id AND e.operation_id = u.operation_id
       WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0`,
      [pageId],
    );
    const generation = deviceGeneration;
    await device.replica.write(function* (tx) {
      yield* discardDocumentEdits(tx, pageId);
      yield* setHeadBlock(tx, pageId, generation, null, null);
    });
    device.drafts.sender.reset(pageId);
    for (const { id, typed } of rows) {
      discardedIds.add(id);
      for (const name of typed?.match(TOKEN) ?? []) discarded.add(name);
    }
    await rebuild(device, pageId);
    count("discard");
    log.push(`discard ${pageId}`);
  }

  async function blocks(device: Device) {
    const heads = await device.replica.read<{ page_id: string; blocked: string }>("SELECT page_id, blocked FROM document_heads WHERE blocked IS NOT NULL");
    const drafts = await device.replica.read<{ page_id: string; refusal: string | null }>(
      "SELECT page_id, refusal FROM document_drafts WHERE blocked = 1 AND retired = 0",
    );
    return [
      ...heads.map(({ page_id, blocked }) => ({ pageId: page_id, block: blocked, draft: false })),
      ...drafts.map(({ page_id, refusal }) => ({ pageId: page_id, block: refusal ?? "forbidden", draft: true })),
    ];
  }
  async function settle(device: Device, { pageId, block, draft }: { pageId: string; block: string; draft: boolean }, discardChance: number) {
    if (!draft && (block === "rejected" || block === "too-large") && rng.chance(discardChance)) return discardEditor(device, pageId);
    log.push(`retry ${pageId} ${block}`);
    count("retry");
    if (draft) await device.drafts.retry(pageId);
    else await device.drafts.sender.retry(pageId);
  }

  /**
   * The sender reconciles editor rows of an older generation itself. A page created on this iPad before the restore
   * keeps the drafts' rule: it waits, and the person discards it, as the reader offers.
   */
  async function restartDraft(device: Device) {
    if (draft?.open && !out.has(draft.id) && draft.generation !== deviceGeneration) {
      // The person discards what the reader offers.
      if ((await pendingIds(device, draft.id)).length && !(await device.drafts.read(draft.id)))
        violate(`the draft of an older generation ${draft.id} is not offered`);
      await discardDraft(device);
      await createDraft(device);
    }
  }

  // Tokens typed on this iPad that became recovery text: when access to their page ended, or when a restore left them
  // without what they depend on. Each page's recovered text, to see it grow.
  const recovered = new Set<string>();
  const recoveryText = new Map<string, string>();
  async function noteRecovery(device: Device, pageId: string) {
    const text = (await device.replica.readSnapshot((tx) => readRecoveredText(tx, pageId))) ?? "";
    const grew = text !== (recoveryText.get(pageId) ?? "");
    recoveryText.set(pageId, text);
    for (const name of text.match(TOKEN) ?? []) recovered.add(name);
    return grew;
  }

  /** The page moves to the trash: its unsent rows stay, with their IDs and bytes, and nothing goes to recovery. */
  const savedAccess = new Map<string, Access | undefined>();
  async function trash(device: Device, pageId: string, step: number) {
    const before = await pendingIds(device, pageId);
    out.set(pageId, "trash");
    savedAccess.set(pageId, server.access.get(pageId));
    server.access.set(pageId, "hidden");
    log.push(`step ${step}: ${pageId} moves to the trash`);
    await publish(device.replica);
    const after = await pendingIds(device, pageId);
    if (JSON.stringify(after) !== JSON.stringify(before)) violate(`the trash changed the rows of ${pageId}`);
    if (await noteRecovery(device, pageId)) violate(`the trash moved rows of ${pageId} to recovery`);
    count("trash");
  }

  /** The page returns: from the trash with its rows, or after access ended, with a session rebuilt from the server. */
  async function bringBack(device: Device, pageId: string, step: number) {
    const state = out.get(pageId);
    out.delete(pageId);
    if (state === "trash") {
      const access = savedAccess.get(pageId);
      if (access) server.access.set(pageId, access);
      else server.access.delete(pageId);
    }
    log.push(`step ${step}: ${pageId} comes back from ${state}`);
    await publish(device.replica);
    if (state === "trash") count("untrash");
    else if (draftPages.includes(pageId)) {
      // A page created on this iPad whose access ended and is granted again: the text unsent when access ended is
      // offered with Copy and Discard, above the page, and nothing more is typed into the draft, so nothing lands
      // above the server's text.
      count("draft access granted again");
      const read = await device.drafts.read(pageId);
      const text = recoveryText.get(pageId) ?? "";
      if (text.trim() ? read?.recovered !== true || read.text !== text : read !== undefined) {
        violate(`${pageId}, granted again, reads ${JSON.stringify(read)} instead of its recovered text ${JSON.stringify(text)}`);
      }
      const typed = await device.drafts.save(pageId, "typed after the grant").then(
        () => true,
        () => false,
      );
      if (typed) violate(`text was typed into the draft of ${pageId} after its access ended and was granted again`);
    } else {
      // This iPad holds nothing of the page any more: the session starts from the server's body.
      pulled.delete(pageId);
      await rebuild(device, pageId);
      count("access granted again");
    }
  }

  /**
   * Access to an editor page ends. In the catalog's write, its unsent rows become recovery text holding only their
   * typed tokens, and the replica keeps nothing the server wrote for the page and no bytes of those rows.
   */
  async function endAccess(device: Device, pageId: string, how: "gone" | "whiteboard", step: number) {
    // Editor rows keep their typed text in the journal, draft rows in the text each save recorded.
    const pending = await device.replica.read<{ id: string; bytes: Uint8Array; typed: string | null }>(
      `SELECT u.operation_id AS id, u.bytes, coalesce(e.typed, t.typed) AS typed FROM document_updates u
       LEFT JOIN document_edits e ON e.page_id = u.page_id AND e.operation_id = u.operation_id
       LEFT JOIN document_draft_edits t ON t.page_id = u.page_id AND t.operation_id = u.operation_id
       WHERE u.page_id = ? AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
      [pageId],
    );
    // What the recovery text gives a draft row without a record: the text it inferred for it (`draftTexts`).
    const inferred = await device.replica.readSnapshot((tx) => draftTexts(tx, pageId));
    const from = out.get(pageId);
    out.set(pageId, how);
    savedAccess.delete(pageId);
    server.access.delete(pageId);
    log.push(`step ${step}: access to ${pageId} ends (${from ?? "catalog"} to ${how})`);
    await publish(device.replica);
    const left = await device.replica.read<{ part: string }>(
      `SELECT 'document_updates' AS part FROM document_updates WHERE page_id = ?1
       UNION ALL SELECT 'document_edits' FROM document_edits WHERE page_id = ?1
       UNION ALL SELECT 'document_heads' FROM document_heads WHERE page_id = ?1
       UNION ALL SELECT 'document_snapshots' FROM document_snapshots WHERE page_id = ?1
       UNION ALL SELECT 'document_trash' FROM document_trash WHERE page_id = ?1
       UNION ALL SELECT 'sync_detached_updates ' || operation_id FROM sync_detached_updates WHERE page_id = ?1 AND operation_id <> 'recovered-text'`,
      [pageId],
    );
    if (left.length) violate(`after access to ${pageId} ended the replica holds ${JSON.stringify(left)}`);
    const hits = await scanReplica(
      device.replica,
      [...(webTokensOf.get(pageId) ?? [])].map((name) => ` ${name} `),
    );
    if (hits.length) violate(`after access to ${pageId} ended the replica holds text the server wrote, in ${hits.join(", ")}`);
    const bytes = pending.map(({ bytes: value }) => value).filter((value) => value.length >= 16);
    const copies = bytes.length ? await scanReplica(device.replica, bytes) : [];
    if (copies.length) violate(`after access to ${pageId} ended the replica holds bytes of its unsent rows, in ${copies.join(", ")}`);
    await noteRecovery(device, pageId);
    const text = recoveryText.get(pageId) ?? "";
    // A typed token counts as recovered when the recovery text holds it. The records of a page's rows follow each other
    // in the recovery text without a separator, so a token that ends its record can be followed there by a digit the
    // next record starts with, as when a save that moved text recorded "0 d160-21" right after the line "d1060-20". The
    // scan in noteRecovery then reads a longer token; this accepts the glued token only where its record ends and the
    // next row that gives text starts with that digit. A row without a record (an earlier build's) gives the text the
    // recovery inferred for it, as when the line "4" that row split off followed "d7112-84".
    const texts = pending.map((row) => row.typed ?? inferred.get(row.id) ?? "");
    for (const [index, { id, typed }] of pending.entries()) {
      endedIds.add(id);
      const next = texts.slice(index + 1).find((text) => text !== "")?.[0];
      for (const name of typed?.match(TOKEN) ?? []) {
        const glued = typed!.endsWith(name) && next !== undefined && /\d/.test(next) ? next : undefined;
        if (holds(text, name, glued)) recovered.add(name);
        else violate(`typed ${name} was dropped when access to ${pageId} ended`);
      }
    }
    stale.delete(pageId);
    count("access ended");
    if (draft?.id === pageId && draft.open) {
      // Every token typed into the draft is on the server or in the recovery text, except tokens saved with a move or
      // in a row an earlier build wrote.
      const serverText = server.text(pageId);
      for (const [name, page] of committed) {
        if (page !== pageId || occurrences(serverText, name) || discarded.has(name) || dropped.has(name)) continue;
        if (recovered.has(name) || holds(text, name)) recovered.add(name);
        else if (unrecorded.has(name)) dropped.add(name);
        else violate(`typed ${name} is neither on the server nor in the recovery text after access to ${pageId} ended`);
      }
    }
    if (draft?.id === pageId) {
      // The draft retired with its unsent text; the person goes on in a new page.
      count("draft access ended");
      draft.open = false;
      await createDraft(device);
    }
  }
  const pendingIds = async (device: Device, pageId: string) =>
    (
      await device.replica.read<{ id: string }>(
        "SELECT operation_id AS id FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
        [pageId],
      )
    ).map(({ id }) => id);

  /**
   * Before the server goes back to `backup`: what the backup lacks is gone from the server, except edits this iPad still
   * holds as unsent rows, which the sender reconciles. The browsers reload the restored bodies.
   */
  const backups = new Map<string, Uint8Array>();
  const rolledBack = new Set<string>();
  async function rollBack(device: Device, backup: ReadonlyMap<string, Uint8Array>) {
    for (const [pageId, state] of backup) {
      const doc = new Doc();
      applyUpdate(doc, state);
      const kept = doc.getXmlFragment("default").toString();
      doc.destroy();
      const unsent = await device.replica.read<{ typed: string }>("SELECT typed FROM document_edits WHERE page_id = ?", [pageId]);
      const held = new Set(unsent.flatMap(({ typed }) => typed.match(TOKEN) ?? []));
      // A browser's unsaved web edit the server lost goes too: the browser reloads the restored body.
      const before = server.text(pageId) + browsers.get(pageId)!.getXmlFragment("default").toString();
      const gone = [...new Set(before.match(/[txw]\d+-\d+/g) ?? [])].filter((name) => !occurrences(kept, name) && !held.has(name));
      for (const name of gone) {
        rolledBack.add(name);
        webTokens.delete(name);
      }
      if (gone.some((name) => !name.startsWith("w"))) count("acknowledged edits rolled back");
      browsers.get(pageId)!.destroy();
      const browser = new Doc();
      applyUpdate(browser, state);
      browsers.set(pageId, browser);
    }
    lastWeb = undefined;
  }

  /**
   * The iPad signs in again: a new device session in the same generation. The catalog of the new session is written
   * before anything is sent, as the session's recovery lock holds the sender until then. It happens mostly while a
   * page has a downloaded body and acknowledged rows, the case where the body alone is not what the server holds.
   */
  async function signInAgain(device: Device, step: number) {
    // Editor pages only: a draft page downloaded after a web edit has acknowledged rows too, but no editing session.
    const behind = (
      await device.replica.read<{ page_id: string; body: Uint8Array }>(
        `SELECT p.page_id, p.body FROM download_pages p WHERE p.generation = ? AND EXISTS (
           SELECT 1 FROM document_updates u WHERE u.page_id = p.page_id AND u.origin = 'local' AND u.acknowledged = 1
         ) ORDER BY p.page_id`,
        [deviceGeneration],
      )
    ).filter(({ page_id }) => docs.has(page_id));
    if (!behind.length && !rng.chance(0.3)) return;
    if (behind.length && rng.chance(0.8)) {
      // The person types on, next to an edit of theirs the server acknowledged after the body was downloaded.
      const { page_id: pageId, body } = rng.pick(behind);
      const doc = new Doc();
      applyUpdate(doc, body);
      const stored = doc.getXmlFragment("default").toString();
      doc.destroy();
      const newer = (server.text(pageId).match(TOKEN) ?? []).filter((name) => committed.get(name) === pageId && !occurrences(stored, name));
      if (newer.length) {
        await editorEdit(device, pageId, step, false, rng.pick(newer));
        count("sign in again after typing next to an edit the downloaded body lacks");
      }
    }
    await startSession(device, step);
  }

  /**
   * A new device session in the same generation, and its catalog. The draft stays open: the sender reconciles its rows
   * of the previous session, and until then the draft is not offered and refuses saves.
   */
  async function startSession(device: Device, step: number) {
    server.session = `session-${++sessions}`;
    log.push(`step ${step}: sign in again`);
    count("sign in again");
    if (draft?.open && (await pendingIds(device, draft.id)).length) count("sign in again with unsent draft rows");
    await publish(device.replica);
  }

  async function record(replica: Replica) {
    const rows = await replica.read<{ id: string }>("SELECT operation_id AS id FROM document_updates WHERE origin = 'local' AND acknowledged = 1");
    for (const { id } of rows) acked.add(id);
  }

  // Every row ever sent keeps its ID and bytes until acknowledged, unless a refusal of that row proved the server
  // holds no receipt for it, the user discarded it, access to its page ended, or the sender reconciled it with a
  // newer generation.
  const renumbered = new Set<string>();
  async function check(device: Device) {
    for (const found of writeFaults) for (const fault of found()) violate(fault);
    for (const { pageId, records } of watches) for (const fault of await records.check(device.replica, pageId)) violate(`${pageId}: ${fault}`);
    const rows = await device.replica.read<{ id: string; bytes: Uint8Array; acknowledged: number; dispatched: number | null; edit: number }>(
      `SELECT u.operation_id AS id, u.bytes, u.acknowledged, e.dispatched, e.operation_id IS NOT NULL AS edit FROM document_updates u
       LEFT JOIN document_edits e ON e.operation_id = u.operation_id AND e.page_id = u.page_id WHERE u.origin = 'local'`,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const row of rows) if (row.acknowledged) acked.add(row.id);
    for (const [id, bytes] of carried) {
      const row = byId.get(id);
      if (!row) {
        if (acked.has(id) || discardedIds.has(id) || endedIds.has(id)) continue;
        // Sent under a session or generation the server has left: it holds no receipt for it in the current one,
        // which the sender reconciled the row with.
        const under = carriedUnder.get(id);
        if (under !== `${server.session}:${server.generation}` && under !== `${deviceSession}:${deviceGeneration}`) {
          count("reconcile");
          carried.delete(id);
          continue;
        }
        if (proof.has(id)) {
          if (!renumbered.has(id)) count("renumbered with proof");
          renumbered.add(id);
          continue;
        }
        violate(`sent row ${id} changed its ID without a refusal that proves the server holds no receipt for it`);
        continue;
      }
      if (base64(row.bytes) !== bytes) violate(`sent row ${id} changed its bytes`);
      if (!row.acknowledged && row.edit && row.dispatched !== 1) violate(`sent row ${id} lost its dispatch mark`);
    }
    const orphans = await device.replica.read(
      `SELECT e.operation_id FROM document_edits e LEFT JOIN document_updates u ON u.operation_id = e.operation_id AND u.page_id = e.page_id
       WHERE u.acknowledged IS NOT 0`,
    );
    if (orphans.length) violate(`journal rows without a pending update: ${JSON.stringify(orphans)}`);
    const orphanedText = await device.replica.read(
      `SELECT t.operation_id FROM document_draft_edits t WHERE NOT EXISTS (
         SELECT 1 FROM document_updates u WHERE u.page_id = t.page_id AND u.operation_id = t.operation_id AND u.origin = 'local' AND u.acknowledged = 0
       ) AND NOT EXISTS (SELECT 1 FROM sync_detached_updates x WHERE x.page_id = t.page_id AND x.operation_id = t.operation_id)`,
    );
    if (orphanedText.length) violate(`draft text without its row: ${JSON.stringify(orphanedText)}`);
    // The text a draft save typed never holds a word someone else wrote on the web, nor a letter of one.
    const records = await device.replica.read<{ page_id: string; typed: string }>("SELECT page_id, typed FROM document_draft_edits");
    for (const { page_id, typed } of records) {
      const words = [...(webTokensOf.get(page_id) ?? [])].filter((name) => occurrences(typed, name));
      if (words.length || [...typed].some((character) => FOREIGN.includes(character))) {
        violate(`the typed text of a draft row of ${page_id} holds web text: ${JSON.stringify(typed)}`);
      }
    }
    // Nor does recovery text, read as text: its bytes are Yjs encoding, where a one-letter word can occur by chance.
    const recoveredPages = await device.replica.read<{ page_id: string }>("SELECT page_id FROM sync_detached_updates WHERE operation_id = 'recovered-text'");
    for (const { page_id } of recoveredPages) {
      const text = (await device.replica.readSnapshot((tx) => readRecoveredText(tx, page_id))) ?? "";
      if (/w\d+-\d+/.test(text) || [...text].some((character) => FOREIGN.includes(character))) {
        violate(`recovery text of ${page_id} holds web text: ${JSON.stringify(text)}`);
      }
    }
    for (const pageId of EDITORS) {
      if (out.has(pageId)) continue;
      const known = new Set(recoveryText.get(pageId)?.match(TOKEN) ?? []);
      if (!(await noteRecovery(device, pageId))) continue;
      // A restore left rows without what they depend on: they are recovery text now, and the session reopens.
      count("restore recovery");
      stale.add(pageId);
      // Rows become recovery text only when the server cannot place them. Judge the rows the last check saw, when all
      // of them were typed in the current generation: against the server's body, in sequence order. Rows typed since
      // come after them.
      const added = (recoveryText.get(pageId)?.match(TOKEN) ?? []).filter((name) => !known.has(name));
      const rows = lastRows.filter((row) => row.pageId === pageId && (row.typed.match(TOKEN) ?? []).some((name) => added.includes(name)));
      if (rows.length && rows.every((row) => row.generation === deviceGeneration) && places(pageId, rows)) {
        violate(`rows of ${pageId} became recovery text although the server can place them: ${added.join(", ")}`);
      }
    }
    lastRows = await device.replica.read(
      `SELECT u.page_id AS pageId, u.bytes, e.typed, e.generation FROM document_updates u
       JOIN document_edits e ON e.page_id = u.page_id AND e.operation_id = u.operation_id
       WHERE u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
    );
  }
  let lastRows: { pageId: string; bytes: Uint8Array; typed: string; generation: string }[] = [];
  /** Whether the rows apply in order to the server's body of the page without anything left pending. */
  function places(pageId: string, rows: readonly { bytes: Uint8Array }[]) {
    const doc = new Doc();
    try {
      applyUpdate(doc, server.snapshot(pageId).update);
      for (const { bytes } of rows) applyUpdate(doc, bytes);
      return !doc.store.pendingStructs && !doc.store.pendingDs;
    } catch {
      return false;
    } finally {
      doc.destroy();
    }
  }
  const pendingOf = async (device: Device, pages: readonly string[]) =>
    (
      await device.replica.read<{ n: number }>(
        "SELECT count(*) AS n FROM document_updates WHERE origin = 'local' AND acknowledged = 0 AND page_id IN (SELECT value FROM json_each(?))",
        [JSON.stringify(pages)],
      )
    )[0]!.n;
  const detail = () => log.slice(-40).join("\n");

  let device = await open();
  const relaunch = async () => {
    if (device.alive()) device.kill();
    device = await open();
    for (const pageId of EDITORS) await rebuild(device, pageId);
  };
  await publish(device.replica);
  for (const pageId of EDITORS) await rebuild(device, pageId);
  await createDraft(device);
  let restored = false;
  for (let step = 0; step < steps; step++) {
    const action = rng.below(1000);
    if (!device.alive() || action < 50) {
      log.push(`step ${step}: relaunch`);
      await relaunch();
    } else if (action < 300) {
      await editorEdit(device, rng.pick(EDITORS), step, true);
    } else if (action < 400) {
      await draftEdit(device, step, true);
    } else if (action < 420) {
      await draftWebEdit(device, step);
    } else if (action < 696) {
      log.push(`step ${step}: flush`);
      const running = device.drafts.sender.flush(context(device), rng.chance(0.3) ? "scheduled" : "now");
      if (rng.chance(0.5)) {
        // Edits arrive while the pass runs, after a random number of turns, and a second flush joins it.
        for (let n = rng.below(3); n >= 0; n--) {
          for (let tick = rng.below(40); tick > 0; tick--) await Promise.resolve();
          if (!device.alive()) break;
          await editorEdit(device, rng.pick(EDITORS), step, false);
        }
        if (rng.chance(0.5)) void device.drafts.sender.flush(context(device), "now");
      }
      await running;
      await device.drafts.sender.settled();
    } else if (action < 708) {
      await download(device.replica, rng.pick(EDITORS));
    } else if (action < 714) {
      // A backup a later restore may go back to.
      for (const pageId of EDITORS) backups.set(pageId, server.snapshot(pageId).update);
      log.push(`step ${step}: backup`);
      count("backup");
    } else if (action < 720) {
      await signInAgain(device, step);
    } else if (action < 790) {
      advance(rng.below(30_000));
    } else if (action < 820) {
      const away = [...out.keys()];
      if (away.length && rng.chance(0.6)) {
        const pageId = rng.pick(away);
        if (out.get(pageId) === "trash" && rng.chance(0.4)) await endAccess(device, pageId, "gone", step);
        else await bringBack(device, pageId, step);
      } else {
        const present = [...EDITORS, ...(draft?.open ? [draft.id] : [])].filter((id) => !out.has(id));
        if (present.length) {
          const pageId = rng.pick(present);
          const how = EDITORS.includes(pageId) ? rng.pick(["trash", "trash", "gone", "whiteboard"] as const) : rng.pick(["trash", "trash", "gone"] as const);
          if (how === "trash") await trash(device, pageId, step);
          else await endAccess(device, pageId, how, step);
        }
      }
    } else if (action < 850) {
      for (const pageId of EDITORS) if (!out.has(pageId)) pull(pageId);
    } else if (action < 880) {
      const pageId = rng.pick(EDITORS.filter((id) => !out.has(id)).concat(EDITORS.filter((id) => !out.has(id)).length ? [] : EDITORS));
      if (!out.has(pageId)) {
        log.push(`step ${step}: web edit on ${pageId}`);
        webEdit(pageId);
        if (rng.chance(0.7)) pull(pageId);
      }
    } else if (action < 890) {
      // The server stops before it saved the browser's last change; nothing was saved after it.
      if (lastWeb && !out.has(lastWeb.pageId) && Buffer.from(server.snapshot(lastWeb.pageId).stateVector).equals(Buffer.from(lastWeb.after))) {
        log.push(`step ${step}: the server loses the last web edit on ${lastWeb.pageId}`);
        server.restore(lastWeb.pageId, lastWeb.before);
        count("web edit lost");
        if (docs.get(lastWeb.pageId)!.getXmlFragment("default").toString().includes(` ${lastWeb.name} `)) {
          // The iPad received it: its next edit depends on it, and is sent at once.
          await editorEdit(device, lastWeb.pageId, step, false, lastWeb.name);
          await device.drafts.sender.flush(context(device));
          await device.drafts.sender.settled();
        }
      }
      lastWeb = undefined;
    } else if (action < 910) {
      const pageId = rng.pick([...EDITORS, ...(draft?.open ? [draft.id] : [])]);
      const access = rng.pick<Access | undefined>(["hidden", "locked", "locked", "forbidden", undefined, undefined]);
      // A page in the trash stays hidden; the access it returns with changes instead.
      if (out.get(pageId) === "trash") savedAccess.set(pageId, access);
      else {
        log.push(`step ${step}: ${pageId} ${access ?? "writable"}`);
        if (access) server.access.set(pageId, access);
        else server.access.delete(pageId);
      }
    } else if (action < 925) {
      log.push(`step ${step}: catalog`);
      await publish(device.replica);
    } else if (action < 935) {
      deviceSkew = rng.pick([10 * MINUTE, 0, 0, -MINUTE]);
      log.push(`step ${step}: iPad clock ${deviceSkew}`);
    } else if (action < 943) {
      serverSkew = rng.pick([-10 * MINUTE, 0]);
      log.push(`step ${step}: server clock ${serverSkew}`);
    } else if (action < 953) {
      device.drafts.sender.resume();
    } else if (action < 978) {
      const list = await blocks(device);
      if (list.length) await settle(device, rng.pick(list), 0.6);
    } else if (action < 988) {
      await restartDraft(device);
    } else if (action < 994) {
      if (!restored && step > 40) {
        restored = true;
        // Some pages go back to the last backup; the others keep their bodies.
        const backup = new Map([...backups].filter(() => rng.chance(0.7)));
        log.push(`step ${step}: restore to a new generation, ${[...backup.keys()].join(", ") || "no page"} rolled back`);
        await rollBack(device, backup);
        server.restoreGeneration(RESTORED, backup);
        count("restore");
        if (rng.chance(0.3)) await publish(device.replica);
      }
    } else {
      log.push(`step ${step}: a month passes`);
      advance(31 * DAY);
    }
    await check(device);
    expect(violations, detail()).toEqual([]);
  }

  // The clocks agree, every page is writable, the browsers reconnect, the restore step runs and the app returns to
  // the foreground. Faults stop: every page drains, with blocked pages retried or discarded as the user would.
  faults = false;
  if (!device.alive()) await relaunch();
  deviceSkew = 0;
  serverSkew = 0;
  for (const pageId of [...out.keys()]) await bringBack(device, pageId, steps);
  server.access.clear();
  savedAccess.clear();
  reconnectBrowsers();
  await publish(device.replica);
  await restartDraft(device);
  for (const pageId of EDITORS) pull(pageId);
  device.drafts.sender.resume();
  const allPages = () => [...EDITORS, ...draftPages];
  async function drain(limit: number) {
    for (let round = 1; round <= limit; round++) {
      advance(61_000);
      await device.drafts.sender.flush(context(device));
      await device.drafts.sender.settled();
      await check(device);
      for (const block of await blocks(device)) await settle(device, block, 1);
      if (!(await pendingOf(device, allPages()))) {
        for (const pageId of [...stale]) {
          await rebuild(device, pageId);
          stale.delete(pageId);
        }
        return round;
      }
    }
    return Infinity;
  }
  expect(await drain(40), detail()).toBeLessThanOrEqual(40);

  // One page fails every request with 500, 502 after the server applied, a lost reply or 408: the others are sent in
  // the first pass.
  sick = rng.pick([...EDITORS, ...(draft?.open ? [draft.id] : [])]);
  count("sick page");
  for (const pageId of EDITORS) for (let i = 0; i < 2; i++) await editorEdit(device, pageId, steps, false);
  await draftEdit(device, steps, false);
  const healthy = allPages().filter((id) => id !== sick);
  advance(61_000);
  await device.drafts.sender.flush(context(device));
  await device.drafts.sender.settled();
  await check(device);
  expect(await pendingOf(device, healthy), `healthy pages waited behind ${sick}\n${detail()}`).toBe(0);
  // A sick page with nothing to send gets no request: the draft, waiting for its body after a restore from the trash,
  // took no typing (seed 20346).
  if (await pendingOf(device, [sick])) expect(sickRequests, detail()).toBeGreaterThan(0);
  sick = undefined;
  expect(await drain(10), detail()).toBeLessThanOrEqual(10);
  expect(violations, detail()).toEqual([]);

  // The server locks a page before the iPad's catalog shows it: the next request is refused as locked, and the page
  // sends again once it is unlocked and a newer catalog shows it writable.
  const locked = EDITORS[(seed + 1) % EDITORS.length]!;
  server.access.set(locked, "locked");
  await editorEdit(device, locked, steps, false);
  advance(61_000);
  await device.drafts.sender.flush(context(device));
  await device.drafts.sender.settled();
  expect(await pendingOf(device, [locked]), detail()).toBeGreaterThan(0);
  server.access.delete(locked);
  await publish(device.replica);
  expect(await drain(10), detail()).toBeLessThanOrEqual(10);
  expect(violations, detail()).toEqual([]);

  // Every seed ends with the sign-in the random steps reach only now and then. A page's body is downloaded, an edit
  // of the person's is acknowledged after it, the next edit is typed right after that one, and the iPad signs in
  // again. The downloaded body alone cannot place the new edit; with the acknowledged row it can, so the edit reaches
  // the server without a snapshot (`check` fails when it becomes recovery text). Another page's body downloads before
  // its rows are reconciled.
  const behind = EDITORS[seed % EDITORS.length];
  const other = EDITORS[(seed + 1) % EDITORS.length];
  await download(device.replica, behind);
  const acknowledged = await editorEdit(device, behind, steps, false);
  advance(61_000);
  await device.drafts.sender.flush(context(device));
  await device.drafts.sender.settled();
  expect(acknowledged, detail()).toBeDefined();
  expect(await pendingOf(device, [behind]), detail()).toBe(0);
  await editorEdit(device, behind, steps, false, acknowledged);
  count("sign in again after typing next to an edit the downloaded body lacks");
  await editorEdit(device, other, steps, false);
  // The draft has an unsent row too: the sender reconciles it with the server's copy and sends it in the new session.
  await draftEdit(device, steps, false);
  await startSession(device, steps);
  await download(device.replica, other);
  // `check` judges the rows it has seen: it must see these before they are reconciled.
  await check(device);
  const fetched = snapshots.get(behind) ?? 0;
  expect(await drain(10), detail()).toBeLessThanOrEqual(10);
  expect(violations, detail()).toEqual([]);
  expect(snapshots.get(behind) ?? 0, `${behind} fetched a snapshot\n${detail()}`).toBe(fetched);
  for (const pageId of EDITORS) pull(pageId);
  for (const pageId of [...stale]) {
    await rebuild(device, pageId);
    stale.delete(pageId);
  }
  const strict = senders.map((sender) => sender.strictCounts()).reduce(addCounts);
  return { server, device, docs, committed, lost, discarded, poisoned, recovered, dropped, rolledBack, webTokens, proof, log, strict };
}

// Each seed must bring more edits than this to the server. In a 40-seed run the fewest were 9 (seeds 1 and 36: access
// to a page ended early and most of its rows became recovery text) and the median 48.5; the last phase sends 3.
const REACHED_FLOOR = 5;
// 16 seeds by default: the rarest cases come up about once in two seeds or less. Since the pane that saves stays open on
// the draft, seeds 1 to 8 reach no end of a draft's access and no refusal of a stale grant; seeds 1 to 16 reach them 11
// and 2 times. NIBLOFT_SEND_SEED_FROM and NIBLOFT_SEND_SEEDS run NIBLOFT_SEND_SEEDS seeds from NIBLOFT_SEND_SEED_FROM
// (default 1); NIBLOFT_SEND_SEED runs one seed. A failing seed names the command that runs it alone.
const SEEDS = process.env.NIBLOFT_SEND_SEED
  ? [Number(process.env.NIBLOFT_SEND_SEED)]
  : Array.from({ length: Number(process.env.NIBLOFT_SEND_SEEDS ?? 16) }, (_, i) => i + Number(process.env.NIBLOFT_SEND_SEED_FROM ?? 1));
// "Generated every case" asserts over the default seeds, 1 to 16, taken together: another range can miss a rare case by
// chance, which is no fault (strict seeds 17 to 32 reach no missing dependencies and no repair), so it prints what it
// missed instead.
const DEFAULT_SEEDS = SEEDS.length === 16 && SEEDS.every((seed, i) => seed === i + 1);

it.each(SEEDS)(
  "seed %i: every committed edit reaches the server once, with stable IDs, while a failing page never holds up the others",
  (seed) =>
    rerunnable(seed, `NIBLOFT_SEND_SEED=${seed} pnpm --filter @nibloft/mobile exec vitest run test/document/edit/send.random.test.ts`, () => sendSeed(seed)),
  180_000,
);

async function sendSeed(seed: number) {
  const { server, device, docs, committed, lost, discarded, poisoned, recovered, dropped, rolledBack, webTokens, log, strict } = await run(seed, 300);
  if (STRICT) console.log(`seed ${seed} strict: ${JSON.stringify(strict)}`);
  else expect(strict.strict).toBe(0);
  const detail = log.slice(-30).join("\n");
  expect(await device.replica.read("SELECT operation_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0"), detail).toEqual([]);
  expect(await device.replica.read("SELECT operation_id FROM document_edits"), detail).toEqual([]);
  expect(await device.replica.read("SELECT page_id FROM document_heads WHERE blocked IS NOT NULL"), detail).toEqual([]);
  // The server holds everything each editor holds.
  for (const pageId of EDITORS) expect(server.text(pageId), detail).toBe(docs.get(pageId)!.getXmlFragment("default").toString());
  for (const [name, pageId] of committed) {
    const times = occurrences(server.text(pageId), name);
    if (poisoned.has(name) || rolledBack.has(name)) expect(times, `${name}\n${detail}`).toBe(0);
    else if (discarded.has(name) || recovered.has(name) || dropped.has(name)) expect(times, `${name}\n${detail}`).toBeLessThanOrEqual(1);
    else expect(times, `${name}\n${detail}`).toBe(1);
  }
  const all = [...server.docs.keys()].map((id) => server.text(id)).join("");
  for (const name of [...lost, ...rolledBack]) expect(occurrences(all, name), `${name}\n${detail}`).toBe(0);
  for (const name of webTokens) expect(occurrences(all, name), `${name}\n${detail}`).toBe(1);
  // No bytes were applied under two IDs in one session and generation, where the server keys its receipts.
  const keys = server.accepted.map(({ session, generation, update }) => `${session}:${generation}:${update}`);
  expect(new Set(keys).size, detail).toBe(keys.length);
  // The run generated real work: edits that reached the server, not only edits that ended as recovery text.
  const reached = [...committed].filter(([name, pageId]) => occurrences(server.text(pageId), name) === 1).length;
  if (process.env.NIBLOFT_SEND_EVENTS) {
    const of = (names: Set<string>) => [...committed.keys()].filter((name) => names.has(name)).length;
    console.log(
      `seed ${seed}: committed ${committed.size}, reached the server ${reached}, recovered ${of(recovered)}, discarded ${of(discarded)}, ` +
        `poisoned ${of(poisoned)}, rolled back ${of(rolledBack)}, lost ${lost.size}`,
    );
  }
  expect(reached).toBeGreaterThan(REACHED_FLOOR);
}

it.runIf(SEEDS.length >= 8)("generated every case the sender must handle", () => {
  const required = [
    "document_clock_skew",
    "document_update_id_reused",
    "document_dependencies_missing",
    "repair",
    "web edit lost",
    "invalid_document_update",
    "document_update_expired",
    "not_found",
    "locked",
    "forbidden",
    "mobile_generation_changed",
    "restore",
    "reconcile",
    "restore recovery",
    "backup",
    "download",
    "sign in again",
    "sign in again after typing next to an edit the downloaded body lacks",
    "download before reconcile",
    "trash",
    "untrash",
    "access ended",
    "access granted again",
    "draft access ended",
    "draft access granted again",
    "draft web edit",
    "draft typing",
    "draft new line",
    "draft Enter in a line",
    "draft move",
    "draft move and typing",
    "draft second pane",
    "draft row of an earlier build",
    "sign in again with unsent draft rows",
    "draft rows sent",
    "retry",
    "discard",
    "502 after apply",
    "renumbered with proof",
    "sick page",
  ];
  // NIBLOFT_SEND_EVENTS=1 prints how often each case occurred.
  if (process.env.NIBLOFT_SEND_EVENTS) console.log(JSON.stringify(events, null, 1));
  console.log(describeRecords(recordsFound));
  const missed = required.filter((event) => !events[event]);
  if (DEFAULT_SEEDS) expect(missed, JSON.stringify(events)).toEqual([]);
  else if (missed.length) console.log(`seeds ${SEEDS.join(", ")} did not reach: ${missed.join(", ")}`);
});
