import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MobileCatalogEntry, MobileCatalogWatermark, MobileCommand, MobileCommandOutcome } from "../../src/reuse/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqlitePreferences } from "../../src/account/preferences/queue";
import { PreferenceSync } from "../../src/account/preferences/sync";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { recoveryUpdate } from "../../src/document/edit/access";
import { pendingFileWork } from "../../src/file/queue";
import { personalTransport } from "../../src/sync/personal/wire";
import { accountKey } from "../../src/connection/types";
import { catalogNavigation, encodeScene, prepareSceneRestore, sceneActivity, type SceneState } from "../../src/scenes/state";
import { buildSidebar, indexCatalog } from "../../src/sidebar/model";
import { appendDocumentUpdate, compactDocument, putCursor, putSearchEntry } from "../../src/storage";
import { putSearchPage } from "../storage/search-pages";
import type { SqlDriver } from "../../src/storage/driver";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, linkPageStaging, type CommandDraft, type SyncTransport } from "../../src/sync";
import { targetId, uuid7 } from "../../src/sync/outbox";
import { base64url } from "../../src/sync/catalog";
import type { PageFrame } from "../../src/sync/types";
import { follow, makeWindow, shownEntry, updatePane } from "../../src/tabs/model";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const generation = "a".repeat(32);
const workspaceId = "workspace";
const pageId = "page";
const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null } as const;
const space = { type: "space", id: workspaceId, name: "Space", kind: "shared", icon: null, role: "owner", order: 0 } as const;
const page: PageFrame = {
  type: "page",
  id: pageId,
  workspaceId,
  parentId: null,
  title: "Original",
  icon: null,
  pageType: null,
  kind: "page",
  role: "full",
  position: 0,
  tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
};
const draft = (title: string, id = pageId): CommandDraft => ({ type: "page.rename", payload: { id, title }, base: { title: revision }, dependsOn: [] });
const create = (id = randomUUID(), dependencies: string[] = [], parentId = null as string | null): CommandDraft => ({
  type: "page.create",
  payload: { id, title: id, workspaceId, parentId, pageType: "document", linkInParent: false },
  base: {},
  dependsOn: dependencies,
});
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("dispatches a legacy queued capture through the authenticated transport and retries a draft after the person sets a destination", async () => {
  const f = await fixture();
  const { engine } = await f.open();
  const noteId = randomUUID();
  await engine.capture.confirm({ text: "Offline note" }, noteId);
  let lost = true;
  let destinationSet = false;
  const wire = vi.fn<NonNullable<SyncTransport["captureCommand"]>>(async ({ commands, incarnation }, session, guard) => {
    await guard.beforeSend?.();
    expect(session).toBe(context.session);
    expect(commands[0]).toMatchObject({ type: "inbox.capture", payload: { id: noteId, text: "Offline note" } });
    if (lost) {
      lost = false;
      throw new ConnectionError("timeout");
    }
    if (destinationSet) return { incarnation, outcomes: [{ id: commands[0].id, outcome: "applied", target: { id: noteId, revision, fields: {} } }] };
    return {
      incarnation,
      outcomes: [{ id: commands[0].id, outcome: "refused", reason: "validation", message: "Choose a capture destination." }],
    };
  });
  f.transport.captureCommand = wire;

  await engine.capture.drain({ send: engine.sendCapture });
  const [dispatched] = await engine.capture.list();
  expect(dispatched).toMatchObject({ id: noteId, state: "dispatching" });
  expect(dispatched?.clientId).not.toBe(noteId);
  const catalogReads = () => f.calls.filter((call) => call === "changes" || call === "snapshot");
  const initialReads = catalogReads().length;
  f.advance(1_000);
  await engine.capture.drain({ send: engine.sendCapture });
  expect(await engine.capture.list()).toMatchObject([{
    id: noteId, clientId: dispatched?.clientId, state: "refused",
    input: { text: "Offline note" }, reason: "Choose a capture destination.",
  }]);
  const calls = wire.mock.calls;
  expect(calls[0]?.[0]).toEqual(calls[1]?.[0]);
  expect(catalogReads()).toHaveLength(initialReads);
  destinationSet = true;
  expect(await engine.capture.edit(noteId, { text: "Offline note" }, randomUUID())).toBe(true);
  await engine.capture.drain({ send: engine.sendCapture });
  expect(calls[2]?.[0].commands[0]).toMatchObject({ payload: { id: noteId, text: "Offline note" } });
  expect(calls[2]?.[0].commands[0].id).not.toBe(dispatched?.clientId);
  expect(await engine.capture.list()).toEqual([]);
  await engine.sync();
});

async function fixture(driver = nodeSql) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-sync-"));
  const files = nodeFiles(root);
  const manager = new ReplicaManager(driver, files);
  const { pendingSyncWork } = await import("../../src/sync/outbox");
  manager.registerUnsentWork(pendingSyncWork);
  manager.registerUnsentWork(pendingFileWork);
  cleanups.push(() => removeTestTempDir(root));
  let now = Date.now();
  let rev = generation;
  let seq = 0;
  let session = "session-a";
  let frames: MobileCatalogEntry[] = [page, { ...sidebar, hidden: [] }, space];
  const calls: string[] = [];
  const submissions: string[] = [];
  const receipts = new Map<string, MobileCommandOutcome>();
  const writes = new Map<string, number>();
  let commandFault: ((commands: Parameters<SyncTransport["commands"]>[0]["commands"]) => void) | undefined;
  let loseReply = false;
  let nextOutcome: ((command: Parameters<SyncTransport["commands"]>[0]["commands"][number]) => MobileCommandOutcome | undefined) | undefined;
  let faultAfterSnapshot: SyncTransport["changes"] | undefined;
  let change: SyncTransport["changes"] | undefined;

  const watermark = (): MobileCatalogWatermark => ({ incarnation: rev, seq: String(seq), frameCount: frames.length, proof: "a".repeat(43) });
  const reply = (changes: Awaited<ReturnType<SyncTransport["changes"]>>["changes"] = []) => ({
    cursor: { stream: "catalog" as const, generation: rev, position: "done" + seq },
    more: false,
    watermark: watermark(),
    fingerprintVersion: 1 as const,
    changes,
  });
  const transport: SyncTransport = {
    async session() {
      calls.push("session");
      return session;
    },
    async snapshot() {
      calls.push("snapshot");
      return { entries: frames, watermark: watermark(), nextCursor: null };
    },
    async changes(input) {
      calls.push("changes");
      return change ? change(input) : faultAfterSnapshot ? faultAfterSnapshot(input) : reply();
    },
    async revisions(id) {
      return { incarnation: rev, id, revision, fields: { title: { revision, value: page.title } } };
    },
    async commands({ commands }) {
      calls.push("commands");
      submissions.push(JSON.stringify(commands));
      commandFault?.(commands);
      const outcomes = commands.map((command): MobileCommandOutcome => {
        const previous = receipts.get(command.id);
        if (previous) return previous;
        const outcome = nextOutcome?.(command) ?? { id: command.id, outcome: "applied", target: { id: targetId(command), fields: {}, revision } };
        if (outcome.outcome === "applied") writes.set(command.id, (writes.get(command.id) ?? 0) + 1);
        if (!(outcome.outcome === "refused" && outcome.reason === "clock_skew")) receipts.set(command.id, outcome);
        return outcome;
      });
      if (loseReply) {
        loseReply = false;
        throw new ConnectionError("timeout");
      }
      return { incarnation: rev, outcomes };
    },
  };
  async function open(identity = testIdentity) {
    const replica = await manager.open(identity);
    cleanups.push(() => replica.close());
    const engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      now: () => now,
      digest: async (value) => createHash("sha256").update(value).digest(),
      jitter: () => 0.5,
    });
    return { replica, engine };
  }

  return {
    manager,
    files,
    open,
    transport,
    calls,
    submissions,
    writes,
    reply,
    watermark,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    setSession: (id: string) => {
      session = id;
    },
    restore: () => {
      rev = "b".repeat(32);
      seq = 0;
    },
    setFrames: (next: MobileCatalogEntry[]) => {
      frames = next;
      seq++;
    },
    failCommand: (fault?: typeof commandFault) => {
      commandFault = fault;
    },
    loseReply: () => {
      loseReply = true;
    },
    outcomes: (outcome?: typeof nextOutcome) => {
      nextOutcome = outcome;
    },
    changes: (fn?: typeof change) => {
      change = fn;
    },
    faultAfterSnapshot: (fn?: typeof faultAfterSnapshot) => {
      faultAfterSnapshot = fn;
    },
  };
}
const context = { generation, session: "session-a" };

describe("a command queued while a pass runs", () => {
  /** Runs `queue` as a pass that sends one rename ends, when it has chosen all it sends. */
  async function whilePassEnds(queue: (engine: SyncEngine) => Promise<unknown>) {
    const f = await fixture();
    const { engine } = await f.open();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await engine.enqueue(draft("First"), {}, context);
    const passes: string[] = [];
    engine.subscribe(() => {
      if (engine.getSnapshot().phase === "checking") passes.push("pass");
    });
    const reconcile = engine.filePages.reconcile.bind(engine.filePages);
    vi.spyOn(engine.filePages, "reconcile").mockImplementationOnce(async (...args) => {
      await queue(engine);
      return reconcile(...args);
    });
    const state = await engine.sync();
    return { f, passes, state };
  }

  it("leaves with one more pass when its sender asked for it, not with the next regular sync", async () => {
    const { f, passes, state } = await whilePassEnds(async (engine) => {
      await engine.enqueue(create(), {}, context);
      void engine.sync();
    });
    expect(state).toEqual({ phase: "idle" });
    expect(f.submissions.map((batch) => (JSON.parse(batch) as { type: string }[]).map(({ type }) => type))).toEqual([["page.rename"], ["page.create"]]);
    expect(passes).toHaveLength(2);
  });

  it("does not run again for a caller that queued nothing, however often it asks", async () => {
    const { f, passes, state } = await whilePassEnds(async (engine) => {
      for (let call = 0; call < 5; call++) void engine.sync();
    });
    expect(state).toEqual({ phase: "idle" });
    expect(f.submissions).toHaveLength(1);
    expect(passes).toHaveLength(1);
  });
});

describe("File page journal", () => {
  const bytes = Buffer.from("%PDF-1.7\nimmutable");
  const file = { filename: "Chapter 1.PDF", size: bytes.length, hash: createHash("sha256").update(bytes).digest("hex"), contentType: "application/pdf" };
  const pick = async (path: string) => {
    await writeFile(path, bytes);
    return file;
  };
  const data = { page: { id: "created", pageType: "file" }, body: { pageType: "file", size: file.size, sha256: file.hash } };

  async function settle(engine: SyncEngine) {
    await engine.sync();
    await engine.filePages.drain();
    return engine.getSnapshot();
  }

  it("continues personal sync during a slow upload, backs off only that PDF and offers retry after three uncertain replies", async () => {
    const f = await fixture();
    f.transport.personal = personalTransport(async () => ({}), () => ({ stream: false, pages: false, comments: false }));
    const { engine, replica } = await f.open();
    const pull = vi.spyOn(engine.personal!, "pull");
    await engine.sync();
    const first = await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    const second = await engine.filePages.pick({ workspaceId, parentId: pageId }, pick);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const keys: string[] = [];
    f.transport.sendFilePage = async (_, key) => {
      keys.push(key);
      if (keys.length === 1) {
        started.resolve();
        await release.promise;
        throw new ConnectionError("timeout");
      }
      if (keys.length === 3) throw apiError(502, {});
      if (keys.length === 4) return { status: 201, notModified: false, data: {} };
      return { status: 201, notModified: false, data };
    };
    const pass = engine.sync();
    await started.promise;
    expect(await pass).toEqual({ phase: "idle" });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(pull).toHaveBeenCalledTimes(3);
    expect(keys).toEqual([first]);
    release.resolve();
    await engine.filePages.drain();
    expect(keys).toEqual([first, second]);
    expect(await replica.read("SELECT id, attempts, retry_at FROM file_page_outbox")).toEqual([{ id: first, attempts: 1, retry_at: f.now() + 60_000 }]);
    f.advance(60_000);
    await settle(engine);
    f.advance(299_999);
    await settle(engine);
    expect(keys).toHaveLength(3);
    f.advance(1);
    await settle(engine);
    f.advance(86400000);
    await settle(engine);
    expect(keys).toEqual([first, second, first, first]);
    expect((await engine.readPageTree()).fileCreates?.[0]?.failure).toEqual({ message: "mobilePageActions.unconfirmed", retry: true });
    await engine.filePages.review(first!, "retry");
    await settle(engine);
    expect(keys).toEqual([first, second, first, first, first]);
    expect(await replica.read("SELECT * FROM file_page_outbox")).toEqual([]);
  });

  it("cancels a background request and drains it before account recovery takes over", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    const started = Promise.withResolvers<void>();
    let aborted = false;
    f.transport.sendFilePage = async (_, __, ___, ____, signal) => {
      started.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      aborted = true;
      throw new ConnectionError("cancelled");
    };
    await engine.sync();
    await started.promise;
    engine.freeze();
    await engine.drain();
    expect(aborted).toBe(true);
    expect(await replica.read("SELECT attempts, failure FROM file_page_outbox")).toEqual([{ attempts: 0, failure: null }]);
  });

  it("rechecks permissions and stamps the new incarnation only for never-sent PDFs", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const uncertain = await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    const sends: string[] = [];
    f.transport.sendFilePage = async (_, key) => {
      sends.push(key);
      throw new ConnectionError("offline");
    };
    await settle(engine);
    const denied = await engine.filePages.pick({ workspaceId, parentId: pageId }, pick);
    const fresh = await engine.filePages.pick({ workspaceId, parentId: null }, async (path) => {
      f.restore();
      f.setFrames([{ ...page, role: "viewer" }, { ...sidebar, hidden: [] }, space]);
      f.advance(60_000);
      await settle(engine);
      return pick(path);
    });
    await settle(engine);
    expect(sends).toEqual([uncertain, fresh]);
    expect(await replica.read("SELECT id, generation FROM file_page_outbox WHERE sent_at IS NOT NULL ORDER BY sequence")).toEqual([
      { id: uncertain, generation }, { id: fresh, generation: f.watermark().incarnation },
    ]);
    expect((await engine.readPageTree()).fileCreates).toMatchObject([
      { id: uncertain, failure: { message: "mobilePageActions.unconfirmed" } },
      { id: fresh },
    ]);
    expect(await engine.filePages.visible(denied!)).toBeUndefined();
  });

  it.each([false, true])("exports both File intents and one verified PDF, quarantined=%s", async (quarantine) => {
    const f = await fixture();
    f.setFrames([{ ...page, kind: "database" }, { ...sidebar, hidden: [] }, space]);
    const { engine, replica } = await f.open();
    await engine.sync();
    const destination = { workspaceId, databaseId: pageId, props: JSON.stringify({ course: "History" }) };
    await engine.filePages.pick(destination, pick);
    await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    const recovery = new AccountRecovery(f.manager, testIdentity, journalForRecovery());
    expect(await recovery.deletionCounts()).toMatchObject({ pendingUploads: 2, otherWork: true });
    if (quarantine) {
      const directory = replica.accountDirectory;
      await replica.close();
      await f.files.move(directory, directory.replace("/accounts/", "/quarantine/"));
    } else {
      await recovery.begin("sign_out", replica);
      expect(await recovery.finish()).toBe(false);
    }
    const share: Parameters<AccountRecovery["export"]>[0] = async (text, files) => {
      const [summary, json] = text.split("\n\n");
      expect(summary).toBe("2");
      const name = `File-${file.hash}.pdf`;
      expect(JSON.parse(json!).filePages).toEqual([
        { destination, title: "Chapter 1", file, separateFile: name },
        { destination: { workspaceId, parentId: null }, title: "Chapter 1", file, separateFile: name },
      ]);
      expect(files).toHaveLength(1);
      expect(files![0]!.name).toBe(name);
      expect(await readFile(files![0]!.path)).toEqual(bytes);
      return true;
    };
    if (quarantine) expect(await recovery.exportBeforeDeletion(share, String)).toBe(true);
    else {
      expect(await recovery.export(share, String)).toBe(true);
      expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
    }
  });

  it("queues a child offline, survives two relaunches and retries the exact original after a lost response", async () => {
    const f = await fixture();
    let { replica, engine } = await f.open();
    await settle(engine);
    const destination = { workspaceId, parentId: pageId };
    const id = await engine.filePages.pick(destination, pick);
    destination.parentId = "elsewhere";
    expect(id).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    expect(await replica.read("SELECT holder_id FROM replica_blob_holds WHERE reason = 'pending_upload'")).toEqual([{ holder_id: id }]);
    await replica.close();
    ({ replica, engine } = await f.open());
    const tree = await engine.readPageTree();
    const model = buildSidebar({ tree, t: (key) => key, open: new Set(["page:" + pageId]), closed: new Set(), guest: false,
      account: "Account", commands: true, creatable: ["file"] });
    expect(model.rows.find((row) => row.id === "file:" + id)).toMatchObject({
      title: "Chapter 1", parentRow: "page:" + pageId, pageType: "file", symbol: "clock",
    });
    const attempts: unknown[] = [];
    f.transport.sendFilePage = async (session, key, fields, upload) => {
      attempts.push({ session, key, fields, bytes: await readFile(upload.path) });
      if (attempts.length === 1) throw new ConnectionError("timeout");
      return { status: 200, notModified: false, data };
    };
    expect(await settle(engine)).toEqual({ phase: "idle" });
    await replica.close();
    f.transport.fileCreationEnabled = async () => false;
    ({ replica, engine } = await f.open());
    const opened: string[] = [];
    engine.filePages.subscribe((key, page) => { if (key === id) opened.push(page); });
    expect(await settle(engine)).toEqual({ phase: "idle" });
    expect(attempts).toHaveLength(1);
    f.advance(60_000);
    expect(await settle(engine)).toEqual({ phase: "idle" });
    const request = { session: "session-a", key: id, fields: { workspaceId, parentId: pageId, title: "Chapter 1" }, bytes };
    expect(attempts).toEqual([request, request]);
    expect(opened).toEqual(["created"]);
    expect((await engine.readPageTree()).fileCreates).toBeUndefined();
    expect(await replica.read("SELECT * FROM replica_blob_holds")).toEqual([]);
    expect(await replica.originalPath(file.hash)).toBeNull();
    expect(f.submissions).toEqual([]);
  });

  it("sends a database destination and frozen props, then opens the confirmed row", async () => {
    const f = await fixture();
    const db = { ...page, kind: "database", locked: true } as const;
    const row: PageFrame = { ...page, id: "created", kind: "row", parentId: pageId, tree: null, pageType: "file" };
    f.setFrames([db, { ...sidebar, hidden: [] }, space]);
    const { engine, replica } = await f.open();
    expect(await settle(engine)).toEqual({ phase: "idle" });
    const props = JSON.stringify({ course: "History" });
    const id = await engine.filePages.pick({ workspaceId, databaseId: pageId, props }, pick);
    const opened: string[] = [];
    engine.filePages.subscribe((key, page) => { if (key === id) opened.push(page); });
    const requests: unknown[] = [];
    f.transport.sendFilePage = async (_, key, fields) => {
      requests.push({ key, fields });
      f.setFrames([db, row, { ...sidebar, hidden: [] }, space]);
      f.changes(async () => f.reply([{ type: "upsert", entry: row }]));
      return { status: 201, notModified: false, data: { ...data, body: { ...data.body, actions: ["download"], attachmentId: "pdf" } } };
    };
    await settle(engine);
    expect(requests).toEqual([{ key: id, fields: { title: "Chapter 1", databaseId: pageId, props } }]);
    expect(opened).toEqual(["created"]);
    expect(indexCatalog(await engine.readPageTree()).pages.get("created")).toMatchObject({ kind: "row", pageType: "file" });
    expect(await replica.read("SELECT asset_id, verified FROM download_assets WHERE page_id = 'created'")).toEqual([{ asset_id: "pdf", verified: 1 }]);
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
  });

  it("survives a restart after receiving a receipt but before refreshing the catalog", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    let sends = 0;
    f.transport.sendFilePage = async () => {
      sends++;
      f.changes(async () => { throw new ConnectionError("offline"); });
      return { status: 201, notModified: false, data };
    };
    expect(await settle(engine)).toMatchObject({ phase: "retry", reason: "offline" });
    await replica.close();
    f.changes();
    const reopened = await f.open();
    await reopened.engine.sync();
    expect(sends).toBe(1);
    expect((await reopened.engine.readPageTree()).fileCreates).toBeUndefined();
  });

  it("checks current capabilities before the first upload and preserves the queued PDF while disabled", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    f.transport.fileCreationEnabled = async () => false;
    f.transport.sendFilePage = async () => { throw new Error("Unexpected upload"); };
    expect(await settle(engine)).toEqual({ phase: "idle" });
    expect((await engine.readPageTree()).fileCreates?.[0]?.failure).toEqual({ message: "typedCreate.disabled", retry: true });
    expect(await replica.read("SELECT id, sent_at FROM file_page_outbox")).toEqual([{ id, sent_at: null }]);
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
  });

  it("holds a disk-full spool with Retry and preserves the unsent original", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const id = await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    const send = vi.fn(async () => { throw new ConnectionError("storage", { delivery: "unsent", serverCode: "pdf_disk_full" }); });
    f.transport.sendFilePage = send;
    await settle(engine);
    f.advance(86400000);
    await settle(engine);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await replica.read("SELECT id, attempts, sent_at, retry_at FROM file_page_outbox")).toEqual([{ id, attempts: 0, sent_at: null, retry_at: null }]);
    expect((await engine.readPageTree()).fileCreates?.[0]?.failure).toEqual({ message: "mobileDownloads.freeSpace", retry: true });
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
  });

  it("retries failed capability checks without using up the upload budget", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    let checks = 0;
    f.transport.fileCreationEnabled = async () => {
      checks++;
      if (checks <= 2) throw apiError(502, {});
      return true;
    };
    const send = vi.fn(async () => { throw new ConnectionError("timeout"); });
    f.transport.sendFilePage = send;
    await settle(engine);
    f.advance(60_000);
    await settle(engine);
    f.advance(60_000);
    await settle(engine);
    expect(checks).toBe(3);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await replica.read("SELECT id, attempts, failure FROM file_page_outbox")).toEqual([{ id, attempts: 1, failure: null }]);
  });

  it.each([false, true])("keeps the original when a reset happens during the upload, restored page present=%s", async (restoredPage) => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const id = await engine.filePages.pick({ workspaceId, parentId: null }, pick);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.transport.sendFilePage = async () => {
      started.resolve();
      await release.promise;
      return { status: 201, notModified: false, data };
    };
    await engine.sync();
    await started.promise;
    f.restore();
    if (restoredPage) f.setFrames([page, { ...page, id: "created", pageType: "file" }, { ...sidebar, hidden: [] }, space]);
    f.advance(60_000);
    await engine.sync();
    release.resolve();
    await settle(engine);
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates).toMatchObject([{ id, failure: { message: "mobilePageActions.unconfirmed" } }]);
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
  });

  it("says that a change is locked once the page may only be read, without showing it, and sends it when it may be edited again", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const role = async (role: "viewer" | "full") => {
      f.setFrames([{ ...page, role }, { ...sidebar, hidden: [] }, space]);
      f.changes(async () => f.reply([{ type: "upsert", entry: { ...page, role } }]));
      await settle(engine);
    };
    const id = await engine.enqueue(draft("Written offline"), {}, context);
    expect(await engine.readChangesLocked()).toBe(false);
    let told = 0;
    const detach = engine.subscribeSidebar(() => told++);
    await role("viewer");
    expect(told).toBeGreaterThan(0);
    expect(await engine.readChangesLocked()).toBe(true);
    expect(await engine.readNotSent()).toEqual([]);
    expect(await engine.canCopyNotSent(id)).toBe(false);
    expect(await engine.discardNotSent(id)).toBe(false);
    expect(f.submissions.flatMap((body) => JSON.parse(body).map(({ id }: MobileCommand) => id))).not.toContain(id);
    await role("full");
    expect(await engine.readChangesLocked()).toBe(false);
    expect(f.submissions.flatMap((body) => JSON.parse(body).map(({ id }: MobileCommand) => id))).toContain(id);
    detach();
  });

  it("does not upload bytes after losing write access", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = (await engine.filePages.pick({ workspaceId, parentId: pageId }, pick))!;
    f.setFrames([{ ...page, role: "viewer" }, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: { ...page, role: "viewer" } }]));
    let sends = 0;
    f.transport.sendFilePage = async () => { sends++; throw new Error("Unexpected upload"); };
    await settle(engine);
    expect(sends).toBe(0);
    expect((await engine.readPageTree()).fileCreates).toBeUndefined();
    await engine.filePages.review(id, "discard");
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
  });

  it("withdraws quota-refused work from review when the destination loses access", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = (await engine.filePages.pick({ workspaceId, parentId: pageId }, pick))!;
    const send = vi.fn(async () => { throw apiError(413, { error: "storage_limit" }); });
    f.transport.sendFilePage = send;
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates?.[0]?.failure).toEqual({ message: "policy.storageLimit", retry: true });

    f.setFrames([{ ...page, role: "viewer" }, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: { ...page, role: "viewer" } }]));
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates).toBeUndefined();
    await engine.filePages.review(id, "retry");
    await engine.filePages.review(id, "discard");
    await settle(engine);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await replica.read("SELECT id, failure->>'$.previous.message' AS rejection FROM file_page_outbox"))
      .toEqual([{ id, rejection: "policy.storageLimit" }]);
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
    f.setFrames([page, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: page }]));
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates?.[0]?.failure).toEqual({ message: "policy.storageLimit", retry: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps a held PDF out of account recovery exports and preserves it through discard", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = await engine.filePages.pick({ workspaceId, parentId: pageId }, pick);
    f.transport.sendFilePage = async () => { throw apiError(403, {}); };
    await settle(engine);
    expect(await engine.filePages.visible(id!)).toBeUndefined();
    const journal = journalForRecovery();
    const recovery = new AccountRecovery(f.manager, testIdentity, journal);
    await recovery.begin("sign_out", replica);
    expect(await recovery.finish()).toBe(false);
    const share = vi.fn<Parameters<AccountRecovery["export"]>[0]>(async () => true);
    await recovery.export(share, String);
    expect(share).not.toHaveBeenCalled();
    await recovery.confirmation(true);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
    await journal.save({ reason: "sign_out", phase: "discard" });
    expect(await recovery.finish()).toBe(false);
    expect(await readFile(await replica.originalPath(file.hash) ?? "")).toEqual(bytes);
    expect(await replica.read("SELECT id FROM file_page_outbox")).toEqual([{ id }]);
  });

  it.each([403, 404, 423])("locks an upload after HTTP %i across restart and requires a newer writable catalog to replay it", async (status) => {
    const f = await fixture();
    let { engine, replica } = await f.open();
    await settle(engine);
    const id = (await engine.filePages.pick({ workspaceId, parentId: pageId }, pick))!;
    const send = vi.fn<NonNullable<SyncTransport["sendFilePage"]>>(async () => ({ status: 201, notModified: false, data }));
    send.mockRejectedValueOnce(apiError(status, {}));
    f.transport.sendFilePage = send;
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates).toBeUndefined();
    await replica.close();
    ({ engine, replica } = await f.open());
    await engine.filePages.review(id, "retry");
    await engine.filePages.review(id, "discard");
    await settle(engine);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);

    const viewer = { ...page, role: "viewer" } as const;
    f.setFrames([viewer, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: viewer }]));
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);

    f.setFrames([page, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: page }]));
    await settle(engine);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.slice(0, 3)).toEqual(["session-a", id, { workspaceId, parentId: pageId, title: "Chapter 1" }]);
    expect(await replica.read("SELECT id FROM file_page_outbox")).toEqual([]);
  });

  it("holds Files on known session expiry and checks the new session before replay", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = (await engine.filePages.pick({ workspaceId, parentId: pageId }, pick))!;
    const session = f.transport.session;
    f.transport.session = async () => { throw apiError(401, { error: "session_expired" }); };
    const send = vi.fn<NonNullable<SyncTransport["sendFilePage"]>>(async () => ({ status: 201, notModified: false, data }));
    f.transport.sendFilePage = send;
    expect(await settle(engine)).toEqual({ phase: "paused", reason: "session_expired" });
    expect((await engine.readPageTree()).fileCreates).toBeUndefined();
    await engine.filePages.review(id, "discard");
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
    expect(send).not.toHaveBeenCalled();

    f.transport.session = session;
    await engine.signedIn();
    await engine.filePages.drain();
    expect(send).not.toHaveBeenCalled();
    f.setSession("session-b");
    await engine.signedIn();
    await engine.filePages.drain();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps a late receipt and PDF when a destination loses edit access during upload", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = (await engine.filePages.pick({ workspaceId, parentId: pageId }, pick))!;
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    f.transport.sendFilePage = async (_session, _id, _fields, _file, signal) => {
      started.resolve(signal);
      await release.promise;
      return { status: 201, notModified: false, data };
    };
    const opened = vi.fn();
    engine.filePages.subscribe(opened);
    await engine.sync();
    const signal = await started.promise;
    try {
      const viewer = { ...page, role: "viewer" } as const;
      f.setFrames([viewer, { ...sidebar, hidden: [] }, space]);
      f.changes(async () => f.reply([{ type: "upsert", entry: viewer }]));
      await engine.sync();
      expect(signal.aborted).toBe(true);
    } finally {
      release.resolve();
      await engine.filePages.drain();
    }
    await settle(engine);
    expect(await engine.filePages.visible(id)).toBeUndefined();
    expect(await replica.read("SELECT id FROM file_page_outbox WHERE receipt IS NOT NULL")).toEqual([{ id }]);
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);
    expect(opened).not.toHaveBeenCalled();

    f.setFrames([page, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: page }]));
    await settle(engine);
    expect(opened).toHaveBeenCalledExactlyOnceWith(id, "created");
  });

  it("keeps a share-only File destination writable without probing its workspace policy", async () => {
    const f = await fixture();
    const shared: PageFrame = { ...page, tree: { section: "shared", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: "0" } };
    f.setFrames([shared, { ...sidebar, hidden: [] }]);
    const read = vi.fn<NonNullable<SyncTransport["clientPolicy"]>>(async (_session, id) => {
      if (id) throw apiError(404, { error: "not_found" });
      return { revision: 1, instanceRevision: 0, limits: {}, features: {}, storage: null };
    });
    f.transport.clientPolicy = read;
    const { engine } = await f.open();
    await settle(engine);
    const id = (await engine.filePages.pick({ workspaceId, parentId: pageId }, pick))!;
    const send = vi.fn<NonNullable<SyncTransport["sendFilePage"]>>(async () => ({ status: 201, notModified: false, data }));
    f.transport.sendFilePage = send;
    await settle(engine);
    expect(send).toHaveBeenCalledTimes(1);
    expect(read.mock.calls.every(([, workspace]) => workspace === undefined)).toBe(true);
    expect(f.calls.filter((call) => call === "snapshot")).toHaveLength(1);
    expect(await engine.filePages.visible(id)).toBeUndefined();
  });

  it("locks a workspace's Files if a policy denial is followed by a failed catalog read", async () => {
    const f = await fixture();
    const otherSpace = { ...space, id: "other", order: 1 };
    f.setFrames([page, { ...sidebar, hidden: [] }, space, otherSpace]);
    const policy = { revision: 1, instanceRevision: 0, limits: {}, features: {}, storage: null };
    let response: "ok" | "outage" | "denied" = "ok";
    f.transport.clientPolicy = async (_, id) => {
      if (id === workspaceId && response === "outage") throw apiError(503, {});
      if (id === workspaceId && response === "denied") {
        f.changes(async () => { throw new ConnectionError("offline"); });
        throw apiError(404, { error: "not_found" });
      }
      return policy;
    };
    const { engine, replica } = await f.open();
    await settle(engine);
    const id = (await engine.filePages.pick({ workspaceId, parentId: pageId }, pick))!;
    const other = (await engine.filePages.pick({ workspaceId: otherSpace.id, parentId: null }, pick))!;
    response = "outage";
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates?.map((row) => row.id)).toEqual([id, other]);
    response = "denied";
    f.advance(30_000);
    expect(await settle(engine)).toMatchObject({ phase: "retry", reason: "offline" });
    expect((await engine.readPageTree()).fileCreates?.map((row) => row.id)).toEqual([other]);
    expect(await replica.read("SELECT reset FROM sync_catalog")).toEqual([{ reset: null }]);
    await engine.filePages.review(id, "discard");
    await expect(engine.filePages.pick({ workspaceId, parentId: pageId }, pick)).rejects.toMatchObject({ code: "forbidden" });
    expect(await readFile((await replica.originalPath(file.hash))!)).toEqual(bytes);

    f.changes();
    response = "ok";
    f.advance(30_000);
    engine.invalidatePolicy();
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates?.map((row) => row.id)).toEqual([id, other]);
  });

  it("keeps a refused root upload for review and releases only the discarded copy", async () => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    await settle(engine);
    const destination = { workspaceId, parentId: null };
    expect(await engine.filePages.pick(destination, async () => null)).toBeUndefined();
    const id = await engine.filePages.pick(destination, pick);
    const attempts: unknown[] = [];
    f.transport.sendFilePage = async (_, key, fields) => {
      attempts.push({ key, fields });
      throw apiError(503, { error: "pdf_validation_unavailable" });
    };
    await settle(engine);
    await settle(engine);
    expect((await engine.readPageTree()).fileCreates?.[0]?.failure).toEqual({ message: "error.filePageParserUnavailable", retry: true });
    expect(attempts).toHaveLength(1);
    await engine.filePages.review(id!, "retry");
    await settle(engine);
    const request = { key: id, fields: { workspaceId, title: "Chapter 1" } };
    expect(attempts).toEqual([request, request]);
    await engine.filePages.review(id!, "discard");
    expect(await replica.originalPath(file.hash)).toBeNull();
  });
});

describe("sync journal", () => {
  it("persists local projection and replays identical bytes after a lost reply and two reopens", async () => {
    const f = await fixture();
    let { replica, engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("Offline"), {}, context);
    expect((await engine.readPageTree()).spaces[0]?.roots[0]?.page.title).toBe("Offline");
    await replica.close();
    ({ replica, engine } = await f.open());
    expect((await engine.readPageTree()).spaces[0]?.roots[0]?.page.title).toBe("Offline");
    f.loseReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    await replica.close();
    ({ engine } = await f.open());
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.submissions).toEqual([f.submissions[0], f.submissions[0]]);
    expect(f.writes.get(id)).toBe(1);
    expect(await engine.readNotSent()).toEqual([]);
  });

  it("applies a complete paged change with its cursor and resumes from the committed watermark", async () => {
    const f = await fixture();
    let { replica, engine } = await f.open();
    await engine.sync();
    const changed = { ...page, title: "Second client" };
    f.setFrames([changed, { ...sidebar, hidden: [] }, space]);
    const stagedCursor = { stream: "catalog" as const, generation, position: "partial" };
    let fail = true;
    f.changes(async (input) => {
      if ("cursor" in input && input.cursor.position === "partial") {
        if (fail) throw new ConnectionError("offline");
        return f.reply([{ type: "upsert", entry: changed }]);
      }
      if ("baseline" in input) {
        expect(input.baseline).toHaveLength(128);
        return { ...f.reply([{ type: "remove", mask: "AQ" }]), cursor: stagedCursor, watermark: null, more: true };
      }
      throw apiError(409, { error: "catalog_changes_retry", reason: "baseline_required" });
    });
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "offline" });
    expect((await engine.readPageTree()).spaces[0]?.roots[0]?.page.title).toBe("Original");
    expect(await replica.read("SELECT cursor FROM sync_catalog")).toEqual([{ cursor: JSON.stringify({ stream: "catalog", generation, position: "done0" }) }]);
    await replica.close();
    ({ replica, engine } = await f.open());
    fail = false;
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect((await engine.readPageTree()).spaces[0]?.roots[0]?.page.title).toBe("Second client");
    expect(await replica.read("SELECT cursor FROM sync_catalog")).toEqual([{ cursor: JSON.stringify({ stream: "catalog", generation, position: "done1" }) }]);
  });

  it.each(["short removal mask", "watermark count mismatch", "backward watermark", "duplicate upsert", "missing final watermark"])(
    "leaves the committed catalog and queue intact after a %s",
    async (fault) => {
      const f = await fixture();
      const { engine, replica } = await f.open();
      await engine.sync();
      const id = await engine.enqueue(draft("Pending"), {}, context);
      const changed = { ...page, title: "Bad delta" };
      f.changes(async () => {
        switch (fault) {
          case "short removal mask":
            return f.reply([{ type: "remove", mask: "A" }]);
          case "watermark count mismatch":
            return f.reply([{ type: "remove", mask: "AQ" }]);
          case "backward watermark":
            return { ...f.reply(), watermark: { ...f.watermark(), seq: "" } };
          case "duplicate upsert":
            return f.reply([
              { type: "upsert", entry: changed },
              { type: "upsert", entry: changed },
            ]);
          default:
            return { ...f.reply(), watermark: null };
        }
      });
      expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
      expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id, state: "queued" }]);
      expect((await replica.read<{ frame: string }>("SELECT frame FROM sync_frames WHERE key = 'page:page'"))[0]?.frame).toContain("Original");
      expect(f.submissions).toEqual([]);
    },
  );

  it("rolls back frame mutations if writing the cursor fails", async () => {
    let fail = false;
    const driver: SqlDriver = {
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        return {
          ...db,
          async run(sql, args) {
            if (fail && sql.startsWith("INSERT INTO sync_catalog")) throw new Error("Injected cursor write fault");
            return db.run(sql, args);
          },
        };
      },
    };
    const f = await fixture(driver);
    const { replica, engine } = await f.open();
    await engine.sync();
    const changed = { ...page, title: "Next" };
    f.setFrames([changed, { ...sidebar, hidden: [] }, space]);
    f.changes(async () =>
      f.reply([
        { type: "remove", mask: "AQ" },
        { type: "upsert", entry: changed },
      ]),
    );
    fail = true;
    expect(await engine.sync()).toMatchObject({ phase: "retry" });
    expect((await engine.readPageTree()).spaces[0]?.roots[0]?.page.title).toBe("Original");
    expect((await replica.read<{ cursor: string }>("SELECT cursor FROM sync_catalog"))[0]?.cursor).toContain("done0");
    fail = false;
    f.advance(500);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect((await engine.readPageTree()).spaces[0]?.roots[0]?.page.title).toBe("Next");
  });

  it("splits stable FIFO batches by count and UTF-8 bytes", async () => {
    const f = await fixture();
    const row: PageFrame = { ...page, id: "batch-row", kind: "row", parentId: pageId, tree: null };
    f.setFrames([{ ...page, kind: "database" }, row, { ...sidebar, hidden: [] }, space]);
    const { engine } = await f.open();
    await engine.sync();
    const ids = [];
    for (let i = 0; i < 51; i++) ids.push(await engine.enqueue(create()));
    await engine.sync();
    expect(f.submissions.map((body) => JSON.parse(body).length)).toEqual([50, 1]);
    expect(f.submissions.flatMap((body) => JSON.parse(body).map(({ id }: MobileCommand) => id))).toEqual(ids);
    for (let i = 0; i < 3; i++)
      await engine.enqueue({
        type: "row.setCells",
        payload: { id: row.id, databaseId: pageId, values: { x: "😀".repeat(36_000) } },
        base: {},
        dependsOn: [],
      });
    await engine.sync();
    expect(f.submissions.slice(2).map((body) => JSON.parse(body).length)).toEqual([1, 1, 1]);
  });

  it("coalesces overlapping passes and rejects a tampered receipt before acknowledging any command", async () => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    const first = engine.sync();
    expect(engine.sync()).toBe(first);
    await first;
    const id = await engine.enqueue(draft("Queue"), {}, context);
    f.outcomes(() => ({ id: randomUUID(), outcome: "refused", reason: "locked", message: "Locked" }));
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "malformed" });
    expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id, state: "sent" }]);
  });

  it.each(["session_expired", "session_revoked", "needs_sign_in", "signed_out"] as const)("stops on %s and preserves untouched queue state", async (code) => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("Queue"), {}, context);
    const before = await replica.read("SELECT * FROM sync_outbox ORDER BY sequence");
    f.failCommand(() => {
      throw new ConnectionError(code);
    });
    expect(await engine.sync()).toEqual({ phase: "paused", reason: code });
    expect(await replica.read("SELECT * FROM sync_outbox ORDER BY sequence")).toEqual(before);
    expect(f.submissions).toHaveLength(1);
    expect(f.submissions[0]).toContain(id);
  });

  it.each(["upgrade_required", "mobile_route_not_allowed", "custom_401"])("recovers from a transient %s with the same account and queue", async (code) => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("Queued"), {}, context);
    const error = code === "upgrade_required" ? apiError(426, { error: code }) : apiError(code === "mobile_route_not_allowed" ? 403 : 401, { error: code });
    f.failCommand(() => {
      throw error;
    });
    // A refused command route keeps its commands queued and says so in the sync status.
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: code === "mobile_route_not_allowed" ? "commands_refused" : error.code });
    expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id, state: "queued" }]);
    f.failCommand();
    f.advance(1000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.writes.get(id)).toBe(1);
    await replica.close();
    const { engine: reopened } = await f.open();
    expect(await reopened.signedIn()).toEqual({ phase: "idle" });
    expect(f.submissions).toHaveLength(2);
  });

  it("keeps retained pages editable while a removal resnapshot is pending", async () => {
    const f = await fixture();
    const other: PageFrame = { ...page, id: "other", title: "Removed" };
    f.setFrames([page, other, { ...sidebar, hidden: [] }, space]);
    const { engine, replica } = await f.open();
    await engine.sync();
    f.setFrames([page, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "remove", mask: "AQ" }]));
    f.transport.snapshot = async () => {
      throw new ConnectionError("throttled", { retryAfterMs: 2000 });
    };
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "throttled" });
    const id = await engine.enqueue(draft("Still editable"), {}, context);
    expect((await engine.readPageTree()).spaces[0]?.roots.map(({ page }) => page.title)).toEqual(["Still editable"]);
    expect(await engine.readLocalFields(pageId)).toEqual({ title: "Still editable" });
    expect(await replica.read("SELECT key FROM sync_frames WHERE key = 'page:other'")).toEqual([]);
    expect(f.writes.has(id)).toBe(false);
  });

  it.each([
    [400, "validation", "validation"],
    [413, "payload_limit", "content_too_large"],
    [422, "unprocessable", "invalid_content"],
  ] as const)("isolates content HTTP %i, holds dependants and sends independent work", async (status, code, reason) => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const bad = await engine.enqueue(create());
    const dependent = await engine.enqueue(create(randomUUID(), [bad]));
    const other = await engine.enqueue(create());
    f.failCommand((commands) => {
      if (commands.some((command) => command.id === bad)) throw apiError(status, { error: code });
    });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.writes.get(other)).toBe(1);
    expect(f.submissions.slice(1).map((body) => JSON.parse(body).map(({ id }: MobileCommand) => id))).toEqual([[bad], [other]]);
    expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([
      [bad, reason],
      [dependent, "dependency_failed"],
    ]);
  });

  it("reuses one access probe for repeated edits of an uncatalogued row during a pass", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const revisions = f.transport.revisions;
    let probes = 0;
    f.transport.revisions = async (...args) => {
      probes++;
      return revisions(...args);
    };
    f.outcomes((command) =>
      command.type === "row.setCells"
        ? {
            id: command.id,
            outcome: "applied",
            target: { id: command.payload.id, revision, fields: { "p:x": { revision, value: Number(command.payload.values.x) } } },
          }
        : undefined,
    );
    const id = randomUUID();
    for (let i = 0; i < 53; i++)
      await engine.enqueue({
        type: "row.setCells",
        payload: { id, databaseId: pageId, values: { x: i } },
        base: {},
        dependsOn: [],
      });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(probes).toBe(1);
    expect(f.submissions.map((body) => JSON.parse(body).length)).toEqual([50, 3]);
    expect(await engine.readLocalFields(id)).toEqual({ "p:x": 52 });
  });

  it("keeps a conflicted row's server value through a catalog pull", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const row = randomUUID();
    await engine.enqueue({
      type: "row.setCells",
      payload: { id: row, databaseId: pageId, values: { status: "Draft" } },
      base: {},
      dependsOn: [],
    });
    let pullingAfterReceipt = false;
    f.outcomes(({ id }) => {
      pullingAfterReceipt = true;
      return { id, outcome: "conflicted", current: { id: row, revision, fields: { "p:status": { revision, value: "Server value" } } } };
    });
    f.changes(async () => {
      if (pullingAfterReceipt) throw new ConnectionError("offline");
      return f.reply();
    });
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "offline" });
    expect(await engine.readLocalFields(row)).toEqual({ "p:status": "Server value" });
    f.changes();
    f.advance(1000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readLocalFields(row)).toEqual({ "p:status": "Server value" });
    expect(await engine.readNotSent()).toMatchObject([{ reason: "conflicted" }]);
  });

  it("holds a child until its still-pending prerequisite is eligible for selection", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    f.advance(6 * 60_000);
    const parent = await engine.enqueue(create());
    f.advance(-6 * 60_000);
    const child = await engine.enqueue(create(randomUUID(), [parent]));
    const independent = await engine.enqueue(create());
    f.outcomes(({ id }) => (id === parent ? { id, outcome: "refused", reason: "clock_skew", message: "Future" } : undefined));
    // Leave the prerequisite unselected on the second pass. Keep the child pending.
    f.failCommand((commands) => {
      if (commands.length > 1) throw apiError(413, { error: "payload_limit" });
    });
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
    expect(f.writes.get(independent)).toBe(1);
    expect(f.writes.has(child)).toBe(false);
    expect(await engine.readNotSent()).toMatchObject([{ command: { id: parent }, reason: "clock_skew" }]);
  });

  it("rebinds a sent creation after restore when the original request never arrived", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(create());
    f.failCommand(() => {
      throw new ConnectionError("timeout");
    });
    await engine.sync();
    f.failCommand();
    f.restore();
    f.advance(1000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.submissions[1]).toBe(f.submissions[0]);
    expect(f.writes.get(id)).toBe(1);
    expect(await engine.readNotSent()).toEqual([]);
  });

  it("keeps writable local Documents for retained pages and evicts old projections and cursors on restore", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    await replica.write(function* (tx) {
      // A valid empty Yjs update is sufficient to construct the derived snapshot.
      yield* appendDocumentUpdate(tx, { pageId, operationId: "remote", origin: "remote", bytes: Uint8Array.of(0, 0) });
      yield* compactDocument(tx, pageId);
      yield* appendDocumentUpdate(tx, { pageId, operationId: "offline", origin: "local", bytes: Uint8Array.of(0, 0) });
      yield* putCursor(tx, { stream: "document", scope: pageId, cursor: "old", position: 1 });
    });
    f.restore();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await replica.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "offline" }]);
    expect(await replica.read("SELECT * FROM document_snapshots")).toEqual([]);
    expect(await replica.read("SELECT * FROM replica_cursors")).toEqual([]);
    expect(await replica.read("SELECT * FROM sync_detached_updates")).toEqual([]);
  });

  it.each([false, true])("ignores a legacy Inbox before and after restoring the sidebar (hidden %s)", async (hidden) => {
    const f = await fixture();
    f.setFrames([page, { ...sidebar, hidden: [], inboxPageId: pageId }, space]);
    const original = await f.open();
    await original.engine.sync();
    await original.replica.close();
    await f.files.remove((await f.files.root()) + "/install-id");
    const manager = new ReplicaManager(nodeSql, f.files);
    const replica = await manager.open(testIdentity);
    cleanups.push(() => replica.close());
    const other = await manager.open({ ...testIdentity, accountId: "another" });
    cleanups.push(() => other.close());
    const unrelated = new SqlitePreferences(other, randomUUID);
    const changed = vi.fn();
    const detach = unrelated.subscribe(changed);
    const engine = SyncEngine.open(replica, { transport: f.transport, digest: async (value) => createHash("sha256").update(value).digest(), randomBytes });
    const store = new SqlitePreferences(replica, randomUUID);
    let published = store.snapshot();
    const unsubscribe = store.subscribe(() => {
      published = store.snapshot();
    });
    const sync = new PreferenceSync(store, {
      read: async () => ({
        lineage: context.session,
        incarnation: generation,
        target: { id: "preferences", revision, fields: { sidebarHidden: { revision, value: hidden ? ["inbox", "newSpace"] : [] } } },
      }),
      send: vi.fn(),
      sendBatch: vi.fn(),
    });
    await sync.run();
    expect(replica.restoredFromBackup).toBe(true);
    expect(await published).not.toHaveProperty("hasInbox");
    expect((await engine.readPageTree()).sidebar).toBeUndefined();

    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect((await engine.readPageTree()).sidebar?.inboxPageId).toBe(pageId);
    expect(await published).toMatchObject({ catalogGuest: false });
    const restored = buildSidebar({
      tree: await engine.readPageTree(),
      t: (key) => key,
      open: new Set(),
      closed: new Set(),
      guest: false,
      account: "Account",
      commands: true,
      creatable: [],
      hidden: (await published).values.sidebarHidden,
    });
    expect(restored.rows.some(({ id }) => id === "inbox")).toBe(false);
    expect(restored.rows[restored.footerStart]?.actions.map(({ id }) => id)).toContain("newSpace");

    await replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'purge')"));
    expect(await published).not.toHaveProperty("hasInbox");
    expect((await engine.readPageTree()).sidebar).toBeUndefined();
    await replica.write((tx) => tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery"));
    expect((await published).catalogGuest).toBe(false);

    const removed = { ...sidebar, hidden: [] };
    f.setFrames([page, removed, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: removed }]));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect((await engine.readPageTree()).sidebar?.inboxPageId).toBeNull();
    expect((await unrelated.snapshot()).catalogGuest).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    detach();
    unsubscribe();
  });

  it("forces a fresh snapshot after an install marker changes even within the same generation", async () => {
    const f = await fixture();
    let { engine, replica } = await f.open();
    await engine.sync();
    await replica.close();
    // A new manager represents a new runtime and must read the marker again.
    const marker = (await f.files.root()) + "/install-id";
    await f.files.remove(marker);
    const manager = new ReplicaManager(nodeSql, f.files);
    replica = await manager.open(testIdentity);
    cleanups.push(() => replica.close());
    expect(replica.restoredFromBackup).toBe(true);
    engine = SyncEngine.open(replica, { transport: f.transport, digest: async (value) => createHash("sha256").update(value).digest(), randomBytes });
    expect(await engine.onlineWriteContext()).toBeUndefined();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls.filter((call) => call === "snapshot")).toHaveLength(2);
    expect(replica.restoredFromBackup).toBe(false);
  });

  it.each([
    { ...context, session: "other-session" },
    { ...context, generation: "b".repeat(32) },
  ])("rejects a signed base from a different authorization context", async (wrong) => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    await expect(engine.enqueue(draft("Stale"), {}, wrong)).rejects.toThrow("different sync session");
  });

  it("withholds the online write context while the catalog is being reset", async () => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    await engine.sync();
    expect(await engine.onlineWriteContext()).toEqual({ generation, session: "session-a" });
    await replica.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET reset = 'catalog snapshot required'"));
    expect(await engine.onlineWriteContext()).toBeUndefined();
  });

  it("keeps cached pages openable and restores a scene offline while a catalog reset is pending", async () => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    const { canonicalOrigin, instanceId, accountId } = testIdentity;
    const key = accountKey({ issuer: canonicalOrigin, instanceId, userId: accountId });
    const defaults = makeWindow();
    const target = { type: "page", id: pageId } as const;
    const navigation = updatePane(defaults, "main", (pane) => follow(pane, target));
    const scene: SceneState = { navigation, docked: true, inspector: false, inspectorTabs: {}, expanded: [], collapsed: [], compactPage: false, focus: false };
    const pending = { snapshot: encodeScene(key, scene) };
    const unread = await engine.readSidebarSnapshot();
    expect(unread.catalogReady).toBe(false);
    expect(catalogNavigation(navigation, unread.catalogReady, () => false)).toBe(navigation);
    expect(prepareSceneRestore(pending, key, unread.catalogReady, () => false)).toBeUndefined();
    expect(sceneActivity(key, scene, { catalogReady: unread.catalogReady, restored: true, pendingRestore: false })).toBeNull();

    await engine.sync();
    await replica.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET reset = 'catalog snapshot required'"));
    f.transport.session = async () => {
      throw new ConnectionError("offline");
    };
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "offline" });
    expect(await engine.onlineWriteContext()).toBeUndefined();

    const { catalogReady, tree } = await engine.readSidebarSnapshot();
    expect(catalogReady).toBe(true);
    const catalog = indexCatalog(tree);
    const readable = (id: string) => catalog.pages.has(id);
    const sidebar = buildSidebar({ tree, t: (key) => key, open: new Set(), closed: new Set(), guest: false, account: "Account", commands: true, creatable: [] });
    const visible = sidebar.rows.find(({ id }) => id === "page:" + pageId);
    expect(visible?.target).toEqual(target);
    const opened = updatePane(defaults, "main", (pane) => follow(pane, visible!.target!));
    expect(shownEntry(catalogNavigation(opened, catalogReady, readable).main).target).toEqual(target);
    const restored = prepareSceneRestore(pending, key, catalogReady, readable)?.saved;
    expect(restored?.removed).toBe(false);
    expect(shownEntry(restored!.state.navigation.main).target).toEqual(target);
    expect(sceneActivity(key, restored!.state, { catalogReady, restored: true, pendingRestore: false })).toBe(pending.snapshot);
  });

  it("does not start any transport operation while the recovery row is present", async () => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("Unsent"), {}, context);
    await replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'sign_out', 'choice')"));
    expect(await engine.onlineWriteContext()).toBeUndefined();
    f.calls.length = 0;
    expect(await engine.sync()).toEqual({ phase: "paused", reason: "account_recovery" });
    expect(f.calls).toEqual([]);
    expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id, state: "queued" }]);
  });

  it("never rebuilds an unconfirmed envelope under a new ID unless the server reported it blocked", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const target = randomUUID();
    const prerequisite = await engine.enqueue(create(target));
    const dependent = await engine.enqueue({
      type: "page.rename",
      payload: { id: target, title: "Renamed" },
      base: { title: { commandId: prerequisite } },
      dependsOn: [prerequisite],
    });
    f.failCommand(() => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    // The envelope that may have reached the server no longer matches the command the planner would build now.
    const other = uuid7(randomBytes(16), f.now());
    const [{ wire }] = await replica.read<{ wire: string }>("SELECT wire_command AS wire FROM sync_outbox WHERE id = ?", [dependent]);
    const forged = { ...JSON.parse(wire), base: { title: { commandId: other } }, dependsOn: [other] };
    await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET wire_command = ? WHERE id = ?", [JSON.stringify(forged), dependent]));
    f.failCommand();
    f.advance(60_000);
    await engine.sync();
    // A fresh ID could apply the rename twice if the first envelope was applied, so it waits for review instead.
    expect(f.submissions.slice(1).map((body) => JSON.parse(body).map(({ id }: MobileCommand) => id))).toEqual([[prerequisite]]);
    expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([[dependent, "edit_base_requires_review"]]);
  });

  it("holds a replayed dependant the server blocks on a prerequisite that is still retrying outside its batch", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    f.transport.supportsSidebarCommands = () => true;
    const target = randomUUID();
    const prerequisite = await engine.enqueue(create(target));
    const favorite = await engine.enqueue({ type: "favorite.add", payload: { id: target }, base: {}, dependsOn: [prerequisite] });
    // The first request may or may not have arrived, so both commands are replayed with their original bytes.
    f.failCommand(() => {
      throw new ConnectionError("timeout", { delivery: "unknown" });
    });
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    // A later command with bad content makes the next pass send one command per request.
    const bad = await engine.enqueue(create());
    f.failCommand((commands) => {
      if (commands.some(({ id }) => id === bad)) throw apiError(400, { error: "validation" });
    });
    f.outcomes((command) =>
      command.id === prerequisite
        ? { id: command.id, outcome: "refused", reason: "clock_skew", message: "Check the clock" }
        : command.id === favorite
          ? { id: command.id, outcome: "blocked", reason: "dependency_failed", dependencyId: prerequisite }
          : undefined,
    );
    f.advance(60_000);
    await engine.sync();
    expect(f.submissions.slice(1).map((body) => JSON.parse(body).map(({ id }: MobileCommand) => id))).toEqual([
      [prerequisite, favorite, bad],
      [prerequisite],
      [favorite],
      [bad],
    ]);
    // The prerequisite only waits for a clock correction, so its dependant must wait with it instead of failing.
    expect(await replica.read("SELECT id, state FROM sync_outbox WHERE id IN (?, ?) ORDER BY sequence", [prerequisite, favorite])).toEqual([
      { id: prerequisite, state: "sent" },
      { id: favorite, state: "sent" },
    ]);
  });

  it.each(["session", "generation"] as const)("rejects an otherwise live prerequisite proof from another %s", async (field) => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const prerequisite = await engine.enqueue(create());
    await engine.sync();
    const dependent = await engine.enqueue(draft("Dependent"), {}, context);
    const dependentCommand = await replica.read<{ command: string }>("SELECT command FROM sync_outbox WHERE id = ?", [dependent]);
    const command = { ...JSON.parse(dependentCommand[0]!.command), dependsOn: [prerequisite] };
    await replica.write(function* (tx) {
      yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET command = ? WHERE id = ?", [JSON.stringify(command), dependent]);
      if (field === "session")
        yield* tx.run({ table: "sync_command_proofs" }, "UPDATE sync_command_proofs SET session = 'foreign' WHERE id = ?", [prerequisite]);
      else yield* tx.run({ table: "sync_command_proofs" }, "UPDATE sync_command_proofs SET generation = 'foreign' WHERE id = ?", [prerequisite]);
    });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.writes.has(dependent)).toBe(false);
    // A prerequisite confirmed in another generation (before a restore) asks for review of the edit against the live value.
    expect(await engine.readNotSent()).toMatchObject([
      { reason: field === "generation" ? "edit_base_requires_review" : "dependency_failed", command: { id: dependent } },
    ]);
  });

  it("fences enqueue for an engine that reopened while the durable recovery row exists", async () => {
    const f = await fixture();
    let { engine, replica } = await f.open();
    await engine.sync();
    await replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'purge')"));
    await replica.close();
    ({ engine, replica } = await f.open());
    await expect(engine.enqueue(draft("Forbidden local write"), {}, context)).rejects.toThrow("Finish account recovery");
    expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  });

  it("hides and preserves held edits when an engine reopens behind the durable recovery fence", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("Held title"), {}, context);
    f.outcomes(({ id }) => ({ id, outcome: "refused", reason: "locked", message: "Locked" }));
    await engine.sync();
    expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "locked" }]);
    expect(await engine.readNotSentCount()).toBe(1);
    const held = await replica.read("SELECT * FROM sync_outbox");
    const recovery = new AccountRecovery(f.manager, testIdentity, journalForRecovery());
    engine.freeze();
    expect(await engine.readNotSent()).toEqual([]);
    expect(await engine.readNotSentCount()).toBe(0);
    await recovery.begin("session_expired", replica);
    await replica.close();

    const reopened = await f.open();
    expect(reopened.engine).not.toBe(engine);
    const calls = [...f.calls];
    expect(await reopened.engine.readNotSent()).toEqual([]);
    expect(await reopened.engine.readNotSentCount()).toBe(0);
    await expect(reopened.engine.resubmitNotSent(id, { overwrite: true })).rejects.toThrow("Finish account recovery before editing.");
    expect(await reopened.engine.discardNotSent(id)).toBe(false);
    expect(await reopened.replica.read("SELECT * FROM sync_outbox")).toEqual(held);
    expect(f.calls).toEqual(calls);
  });

  it.each(["page.rename", "page.move", "row.setCells"] as const)(
    "reports current and intended values and requires overwrite for a held %s after lost delivery",
    async (kind) => {
      const f = await fixture();
      const { engine } = await f.open();
      await engine.sync();
      const row = randomUUID();
      const field = kind === "page.rename" ? "title" : kind === "page.move" ? "location" : "p:status";
      const before = kind === "page.move" ? { workspaceId, parentId: null, position: 0 } : "Original";
      const theirs = kind === "page.move" ? { workspaceId, parentId: "another-parent", position: 0 } : "Theirs";
      const edit: CommandDraft =
        kind === "page.rename"
          ? draft("Mine")
          : kind === "page.move"
            ? { type: kind, payload: { id: pageId, parentId: null, index: 1 }, base: { [field]: revision }, dependsOn: [] }
            : { type: kind, payload: { id: row, databaseId: pageId, values: { status: "Mine" } }, base: { [field]: revision }, dependsOn: [] };
      const target = kind === "row.setCells" ? row : pageId;
      f.transport.revisions = async (id) => ({ id, incarnation: f.watermark().incarnation, revision, fields: { [field]: { revision, value: before } } });
      const first = await engine.enqueue(edit, {}, await engine.revisions(target));
      f.loseReply();
      await engine.sync();
      expect(f.writes.get(first)).toBe(1);
      const fresh = "1" + revision.slice(1);
      f.restore();
      f.transport.revisions = async (id) => ({
        id,
        incarnation: f.watermark().incarnation,
        revision: fresh,
        fields: { [field]: { revision: fresh, value: theirs } },
      });
      f.advance(1000);
      await engine.sync();
      const [held] = await engine.readNotSent();
      expect(held).toMatchObject({ reason: "delivery_unconfirmed_after_reset", values: { [field]: { base: before, current: theirs } } });
      expect(held?.values[field]?.intent).toEqual(kind === "page.move" ? { workspaceId, parentId: null, index: 1 } : "Mine");
      await expect(engine.resubmitNotSent(first)).rejects.toThrow("confirm overwrite");
      expect(f.submissions).toHaveLength(1);
      const second = await engine.resubmitNotSent(first, { overwrite: true });
      expect(second).not.toBe(first);
      await engine.sync();
      const sent = JSON.parse(f.submissions.at(-1)!)[0];
      expect(sent).toMatchObject({ id: second, base: { [field]: fresh } });
    },
  );

  it("clears a held record without another send when the server already has its intended value", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("Mine"), {}, await engine.revisions(pageId));
    f.loseReply();
    await engine.sync();
    f.restore();
    f.advance(1000);
    await engine.sync();
    f.transport.revisions = async (id) => ({ id, incarnation: f.watermark().incarnation, revision, fields: { title: { revision, value: "Mine" } } });
    await expect(engine.resubmitNotSent(id)).resolves.toBeNull();
    expect(await engine.readNotSentCount()).toBe(0);
    expect(f.submissions).toHaveLength(1);
  });

  it("shows a clock-skew refusal and rebuilds the command after the wall clock is corrected", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const day = 24 * 60 * 60_000;
    f.advance(day);
    const id = await engine.enqueue(draft("Future"), {}, context);
    f.outcomes(({ id }) => ({ id, outcome: "refused", reason: "clock_skew", message: "Clock" }));
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
    expect(await engine.readNotSentCount()).toBe(1);
    expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "clock_skew" }]);
    f.outcomes();
    f.advance(-day);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const [rebuilt] = JSON.parse(f.submissions.at(-1)!);
    expect(rebuilt).toMatchObject({ payload: { title: "Future" } });
    expect(rebuilt.id).not.toBe(id);
    expect(f.writes.has(id)).toBe(false);
    expect(f.writes.get(rebuilt.id)).toBe(1);
    expect(await engine.readNotSent()).toEqual([]);
  });

  it("observes, resubmits and discards individual held records", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const first = await engine.enqueue(draft("Resubmit"), {}, context);
    const second = await engine.enqueue(draft("Discard"), {}, context);
    f.outcomes(({ id }) => ({ id, outcome: "refused", reason: "locked", message: "Locked" }));
    const counts: number[] = [];
    const detach = engine.subscribeNotSent(() => {
      void engine.readNotSentCount().then((count) => counts.push(count));
    });
    await engine.sync();
    expect(await engine.readNotSentCount()).toBe(2);
    expect((await engine.readNotSent()).map(({ command }) => command.id)).toEqual([first, second]);
    const fresh = "1" + revision.slice(1);
    f.transport.revisions = async (id) => ({ id, incarnation: generation, revision: fresh, fields: { title: { revision: fresh, value: "Live" } } });
    const next = (await engine.resubmitNotSent(first, { overwrite: true }))!;
    expect(next).not.toBe(first);
    expect(await engine.readNotSentCount()).toBe(1);
    expect(await engine.discardNotSent(next)).toBe(false);
    expect(await engine.discardNotSent(second)).toBe(true);
    expect(await engine.readNotSent()).toEqual([]);
    const [row] = await replica.read<{ command: string }>("SELECT command FROM sync_outbox");
    expect(JSON.parse(row!.command)).toMatchObject({ id: next, payload: { title: "Resubmit" }, base: { title: fresh } });
    expect(counts).toContain(2);
    detach();
  });

  it("prunes applied payloads and clears a former grant's settled receipt", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const applied = await engine.enqueue(draft("Applied title"), {}, context);
    const conflicted = await engine.enqueue(draft("Authored title"), {}, context);
    f.outcomes(({ id }) =>
      id === conflicted
        ? { id, outcome: "conflicted", current: { id: pageId, revision, fields: { title: { revision, value: "Private server title" } } } }
        : undefined,
    );
    await engine.sync();
    expect(await replica.read("SELECT id FROM sync_outbox ORDER BY sequence")).toEqual([{ id: conflicted }]);
    expect(await replica.read("SELECT id FROM sync_command_proofs")).toEqual([{ id: applied }]);
    expect((await engine.readNotSent())[0]?.outcome).toMatchObject({ outcome: "conflicted" });
    f.setFrames([{ ...sidebar, hidden: [] }, space]);
    f.changes(async (input) => ("cursor" in input ? f.reply([{ type: "remove", mask: "AQ" }]) : f.reply()));
    await engine.sync();
    expect(await engine.readNotSent()).toEqual([]);
    expect(await engine.discardNotSent(conflicted)).toBe(false);
    expect(await replica.read("SELECT id, command->>'$.payload.title' AS title, receipt FROM sync_outbox")).toEqual([
      { id: conflicted, title: "Authored title", receipt: null },
    ]);
    expect(await replica.read("SELECT id FROM sync_command_proofs")).toEqual([]);
  });

  it("respects Retry-After and retries an unknown error without dropping the command", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    await engine.enqueue(draft("Queue"), {}, context);
    f.failCommand(() => {
      throw new ConnectionError("api_error", { serverCode: "unexpected_code", retryAfterMs: 20_000 });
    });
    expect(await engine.sync()).toEqual({ phase: "retry", reason: "api_error", retryAt: f.now() + 20_000 });
    expect(await engine.sync()).toMatchObject({ phase: "retry" });
    expect(f.submissions).toHaveLength(1);
    f.advance(20_000);
    f.failCommand();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.submissions).toEqual([f.submissions[0], f.submissions[0]]);
  });

  it("retains a skewed command and continues with independent work", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const first = await engine.enqueue(draft("Skew"), {}, context);
    const second = await engine.enqueue(create());
    f.outcomes(({ id }) => (id === first ? { id, outcome: "refused", reason: "clock_skew", message: "Clock" } : undefined));
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
    expect(f.writes.get(second)).toBe(1);
    expect(f.writes.has(first)).toBe(false);
    f.outcomes();
    f.advance(30_000);
    await engine.sync();
    expect(f.writes.get(first)).toBe(1);
    expect(await engine.readNotSent()).toEqual([]);
  });

  it("fences stale bases and unknown deliveries while carrying untouched creations through a generation reset", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const sent = await engine.enqueue(draft("Lost"), {}, context);
    f.loseReply();
    await engine.sync();
    const queued = await engine.enqueue(draft("Stale"), {}, context);
    const newPage = await engine.enqueue(create());
    f.restore();
    f.advance(500);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls.filter((value) => value === "snapshot")).toHaveLength(2);
    expect(f.writes.get(newPage)).toBe(1);
    expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([
      [sent, "delivery_unconfirmed_after_reset"],
      [queued, "edit_base_requires_review"],
    ]);
  });

  it("purges revoked pages and only unlinks files no other page owns before replay", async () => {
    const f = await fixture();
    const { replica, engine } = await f.open();
    await engine.sync();
    await engine.enqueue(draft("Lost grant"), {}, context);
    const stage = await replica.createStaging();
    const original = Uint8Array.of(1, 2, 3);
    const hash = createHash("sha256").update(original).digest("hex");
    await replica.appendStaging(stage, original);
    await replica.publishBlob(stage, { hash, size: original.length, owner: pageId, hold: { kind: "page", id: pageId, reason: "offline_pin" } });
    const extraStage = await replica.createStaging();
    await replica.write(function* (tx) {
      yield* linkPageStaging(tx, pageId, extraStage);
      yield* putSearchEntry(tx, pageId, "title", "Private title");
      yield* appendDocumentUpdate(tx, { pageId, operationId: "pending-doc", origin: "local", bytes: recoveryUpdate("Words typed offline") });
    });
    f.setFrames([{ ...sidebar, hidden: [] }, space]);
    f.changes(async (input) => {
      if ("watermark" in input) return f.reply();
      return f.reply([{ type: "remove", mask: base64url(Uint8Array.of(1)) }]);
    });
    // The server no longer shows the page to this account either.
    f.transport.revisions = async () => {
      throw apiError(404, { error: "not_found" });
    };
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.submissions).toHaveLength(0);
    expect(await engine.readNotSent()).toEqual([]);
    expect(await replica.read("SELECT substr(scope, length('sync-pending-access:command:') + 1) AS id FROM replica_cursors WHERE stream = 'sync-pending-access' AND scope GLOB 'sync-pending-access:command:*'")).toHaveLength(1);
    expect(await replica.read("SELECT * FROM replica_search_entries")).toEqual([]);
    expect(await replica.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "pending-doc" }]);
    expect(await replica.read("SELECT operation_id FROM sync_detached_updates")).toEqual([]);
    expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: pageId }]);
    expect(await replica.originalPath(hash)).toBeNull();
    await expect(replica.stagingSize(extraStage)).rejects.toThrow();
  });

  it("rejects forged bases, unknown dependencies and oversize batches without creating local effects", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    await expect(engine.enqueue(draft("Wrong lineage"))).rejects.toThrow("different sync session");
    await expect(engine.enqueue(create(randomUUID(), [randomUUID()]))).rejects.toThrow();
    await expect(
      engine.enqueue({ type: "row.setCells", payload: { id: pageId, databaseId: pageId, values: { x: "😀".repeat(70_000) } }, base: {}, dependsOn: [] }),
    ).rejects.toThrow("request limit");
    expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  });
});

function journalForRecovery() {
  let saved: RecoveryIntent | null = null;
  return {
    load: async () => saved,
    save: async (intent: RecoveryIntent) => {
      saved = intent;
    },
    remove: async () => {
      saved = null;
    },
  };
}

describe("account recovery", () => {
  it.each(["session_expired", "session_revoked"] as const)("hides populated catalog reads from the moment the engine freezes on %s", async (reason) => {
    const f = await fixture();
    const shared = { ...page, id: "shared-page", tree: { ...page.tree!, section: "shared" as const, sharedGrant: "grant" } };
    f.setFrames([
      page,
      shared,
      { ...sidebar, hidden: [] },
      space,
      { type: "favorite", pageId, order: 0 },
      { type: "recent", pageId, order: 0, visitedAt: "2026-01-01T00:00:00Z" },
    ]);
    const { engine, replica } = await f.open();
    await engine.sync();
    await engine.enqueue(draft("Written offline"), {}, await engine.revisions(pageId));
    const visible = await engine.readPageTree();
    expect(visible.spaces[0]?.roots[0]?.page.title).toBe("Written offline");
    expect(visible.shared.map(({ page }) => page.id)).toEqual([shared.id]);
    expect(visible.favorites.map(({ id }) => id)).toEqual([pageId]);
    expect(visible.recents.map(({ id }) => id)).toEqual([pageId]);
    expect(await engine.readLocalFields(pageId)).toEqual({ title: "Written offline" });

    const expectLockedViews = async () => {
      expect(await engine.readPageTree()).toEqual({ spaces: [], shared: [], favorites: [], recents: [], sidebar: undefined });
      expect(await engine.readLocalFields(pageId)).toEqual({});
    };
    const recovery = new AccountRecovery(f.manager, testIdentity, journalForRecovery());
    engine.freeze();
    // The native hook freezes before writing the durable marker.
    expect(await replica.read("SELECT 1 FROM sync_recovery")).toEqual([]);
    await expectLockedViews();
    await expect(engine.revisions(pageId)).rejects.toThrow("Finish account recovery before loading revisions.");
    expect(await replica.read("SELECT key FROM sync_frames")).toHaveLength(6);

    await recovery.begin(reason, replica);
    expect(await recovery.finish()).toBe(false);
    await expectLockedViews();
    f.setSession("session-b");
    const active = engine;
    if (reason === "session_expired") {
      expect(await recovery.getIntent()).toMatchObject({ phase: "reauth" });
      const snapshot = f.transport.snapshot;
      f.transport.snapshot = async (...args) => {
        await expectLockedViews();
        return snapshot(...args);
      };
      expect(await recovery.resumeAfterSignIn(testIdentity, engine)).toBe(true);
    } else {
      expect(await recovery.getIntent()).toMatchObject({ phase: "choice", scrubbed: true });
      await expectLockedViews();
      await recovery.confirmation(true);
      await expect(recovery.discard()).rejects.toThrow("Confirm");
      expect(await recovery.resumeAfterSignIn(testIdentity, engine)).toBe(true);
    }

    expect(await recovery.getIntent()).toBeNull();
    await active.enqueue(draft("Title after sign-in"), {}, await active.revisions(pageId));
    const restored = await active.readPageTree();
    expect(restored.spaces[0]?.roots[0]?.page.title).toBe("Title after sign-in");
    expect(restored.shared.map(({ page }) => page.id)).toEqual([shared.id]);
    expect(restored.favorites.map(({ id }) => id)).toEqual([pageId]);
    expect(restored.recents.map(({ id }) => id)).toEqual([pageId]);
    expect(restored.sidebar).toEqual(sidebar);
    expect(await active.readLocalFields(pageId)).toEqual({ title: "Title after sign-in" });
  });

  it("keeps the original replica locked until same-account reauthorization supplies a fresh snapshot", async () => {
    const f = await fixture();
    // Without policy routes, as an older server. The refusal still ends what the ended session had locked.
    f.transport.clientPolicy = async () => {
      throw new ConnectionError("forbidden", { status: 404, serverCode: "not_found" });
    };
    const { engine, replica } = await f.open();
    await engine.sync();
    const observation = await engine.revisions(pageId);
    await engine.enqueue(draft("Written offline"), {}, observation);
    const journal = journalForRecovery();
    const recovery = new AccountRecovery(f.manager, testIdentity, journal);
    await recovery.begin("session_expired", replica);
    expect(await recovery.finish()).toBe(false);
    expect(await recovery.getIntent()).toMatchObject({ phase: "reauth", expiredSession: context.session });
    expect((await engine.readPageTree()).spaces).toEqual([]);
    expect(await engine.readLocalFields(pageId)).toEqual({});
    expect(await engine.readNotSent()).toEqual([]);
    const calls = [...f.calls];
    for (const other of [
      { ...testIdentity, accountId: "other-account" },
      { ...testIdentity, canonicalOrigin: "https://another.example.test" },
      { ...testIdentity, instanceId: "f".repeat(32) },
    ]) {
      expect(await recovery.resumeAfterSignIn(other, engine)).toBe(false);
      expect(f.calls).toEqual(calls);
    }
    expect(await recovery.resumeAfterSignIn(testIdentity, engine)).toBe(false);
    expect(f.submissions).toEqual([]);
    f.setSession("session-b");
    const snapshot = f.transport.snapshot;
    f.transport.snapshot = async (...args) => {
      expect((await engine.readPageTree()).spaces).toEqual([]);
      return snapshot(...args);
    };
    expect(await recovery.resumeAfterSignIn(testIdentity, engine)).toBe(true);
    expect(f.calls.filter((call) => call === "snapshot")).toHaveLength(2);
    expect(f.submissions).toHaveLength(1);
    expect(await recovery.getIntent()).toBeNull();
  });

  it("leaves a recovery choice pending when the person decides later", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const stage = await replica.createStaging({ authored: true });
    await replica.appendStaging(stage, Uint8Array.of(9));
    const journal = journalForRecovery();
    const recovery = new AccountRecovery(f.manager, testIdentity, journal);
    await recovery.begin("sign_out", replica);
    expect(await recovery.finish()).toBe(false);
    await recovery.decideLater();
    const reopened = new AccountRecovery(f.manager, testIdentity, journal);
    expect(await reopened.finish()).toBe(false);
    expect(await reopened.getIntent()).toMatchObject({ phase: "choice", deferred: true });
    expect((await engine.readPageTree()).spaces).toEqual([]);
    expect(await replica.stagingSize(stage)).toBe(1);
    await reopened.decideLater(false);
    expect(await reopened.getIntent()).toMatchObject({ phase: "choice", deferred: undefined });
  });

  it("signs out immediately when the only journal entry is a settled conflict for review", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    await engine.enqueue(draft("Mine"), {}, context);
    f.outcomes(({ id }) => ({ id, outcome: "conflicted", current: { id: pageId, revision, fields: { title: { revision, value: "Theirs" } } } }));
    await engine.sync();
    expect(await engine.readNotSentCount()).toBe(1);
    const choice = new AccountRecovery(f.manager, testIdentity, journalForRecovery());
    await choice.begin("sign_out", replica);
    expect(await choice.finish()).toBe(true);
    expect(await choice.getIntent()).toBeNull();
    await expect(replica.read("SELECT id FROM sync_outbox")).rejects.toThrow();
  });

  it("exports the unsent edit and excludes a settled conflict kept for review", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const conflict = await engine.enqueue(draft("Settled title"), {}, context);
    f.outcomes(({ id }) => ({ id, outcome: "conflicted", current: { id: pageId, revision, fields: { title: { revision, value: "Theirs" } } } }));
    await engine.sync();
    expect(await engine.readNotSent()).toMatchObject([{ command: { id: conflict }, reason: "conflicted" }]);
    const pending = await engine.enqueue(draft("Unsent title"), {}, context);
    const recovery = new AccountRecovery(f.manager, testIdentity, journalForRecovery());
    await recovery.begin("sign_out", replica);
    expect(await recovery.finish()).toBe(false);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
    let exported: string | undefined;
    expect(
      await recovery.export(async (text) => {
        exported = text;
        return false;
      }, String),
    ).toBe(false);
    const [summary, json] = exported!.split("\n\n");
    expect(summary).toBe("1");
    expect(JSON.parse(json!).commands).toMatchObject([{ command: { id: pending, payload: { title: "Unsent title" } } }]);
  });

  it("scrubs revoked replica projections and downloads before presenting a choice, and keeps authored work", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const pending = await engine.enqueue(draft("Authored title"), {}, context);
    const reply = await engine.enqueue(
      { type: "comment.reply", payload: { id: "thread", body: "My unsent reply" }, base: {}, dependsOn: [] },
      { personal: { pageId, authorName: "Ada" } },
      context,
    );
    const authoredBytes = Uint8Array.of(1, 2, 3);
    const downloadedBytes = Uint8Array.of(4, 5, 6);
    const authored = createHash("sha256").update(authoredBytes).digest("hex");
    const downloaded = createHash("sha256").update(downloadedBytes).digest("hex");
    const stage = await replica.createStaging({ authored: true });
    const download = await replica.createStaging();
    await replica.appendStaging(stage, authoredBytes);
    await replica.appendStaging(download, downloadedBytes);
    await replica.publishBlob(stage, { hash: authored, size: 3, owner: pageId, pendingUploadId: "authored-upload" });
    await replica.publishBlob(download, { hash: downloaded, size: 3, owner: pageId });
    const downloadedStage = await replica.createStaging();
    await replica.appendStaging(downloadedStage, downloadedBytes);
    const authoredStage = await replica.createStaging({ authored: true });
    await replica.appendStaging(authoredStage, authoredBytes);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "account_preferences" }, "UPDATE account_preferences SET shortcut_order = ?", [JSON.stringify(["search", "home"])]);
      yield* tx.run({ table: "personal_sync" }, "INSERT INTO personal_sync VALUES (1, ?, ?, ?)", [context.session, "{}", "[]"]);
      yield* tx.run({ table: "personal_frames" }, "INSERT INTO personal_frames VALUES ('event', 'mention', ?, ?)", [pageId, "{}"]);
      yield* tx.run({ table: "personal_comment_pages" }, "INSERT INTO personal_comment_pages(page_id, retained) VALUES (?, 1)", [pageId]);
      yield* tx.run({ table: "personal_comment_threads" }, "INSERT INTO personal_comment_threads VALUES (?, 'thread', ?)", [pageId, "Private comment text"]);
      yield* putSearchPage(tx, pageId, "Private projection");
      yield* appendDocumentUpdate(tx, { pageId, operationId: "remote", bytes: Uint8Array.of(0, 0), origin: "remote" });
      yield* compactDocument(tx, pageId);
      yield* appendDocumentUpdate(tx, { pageId, operationId: "local", bytes: recoveryUpdate("My unsent words"), origin: "local" });
      yield* putCursor(tx, { stream: "document", scope: pageId, cursor: "old", position: 1 });
    });
    let saved: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(f.manager, testIdentity, {
      load: async () => saved,
      save: async (intent) => {
        saved = intent;
      },
      remove: async () => {
        saved = null;
      },
    });
    expect(await replica.read("SELECT title FROM replica_search WHERE replica_search MATCH ?", ["projection"])).toEqual([{ title: "Private projection" }]);
    await recovery.begin("session_revoked", replica);
    expect(await recovery.finish()).toBe(false);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice", scrubbed: true });
    expect(await replica.read("SELECT * FROM sync_frames")).toEqual([]);
    expect(await replica.read("SELECT shortcut_order FROM account_preferences")).toEqual([{ shortcut_order: "[]" }]);
    for (const table of ["personal_sync", "personal_frames", "personal_comment_pages", "personal_comment_threads"]) {
      expect(await replica.read("SELECT * FROM " + table), table).toEqual([]);
    }
    expect(await replica.read("SELECT * FROM replica_search_entries")).toEqual([]);
    expect(await replica.read("SELECT title FROM replica_search WHERE replica_search MATCH ?", ["projection"])).toEqual([]);
    expect(await replica.read("SELECT * FROM document_snapshots")).toEqual([]);
    expect(await replica.read("SELECT DISTINCT stream FROM replica_cursors")).toEqual([{ stream: "file-offline-authorization" }, { stream: "sync-pending-access" }]);
    expect(await replica.read("SELECT id FROM sync_outbox ORDER BY sequence")).toEqual([{ id: pending }, { id: reply }]);
    const exports: string[] = [];
    expect(
      await recovery.export(async (contents) => {
        exports.push(contents);
        return false;
      }, String),
    ).toBe(false);
    expect(exports).toEqual([]);
    expect(await replica.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "local" }]);
    expect(await replica.read("SELECT operation_id FROM sync_detached_updates")).toEqual([]);
    expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: pageId }]);
    expect(await replica.originalPath(downloaded)).toBeNull();
    expect(await replica.originalPath(authored)).toBeTruthy();
    await expect(replica.stagingSize(downloadedStage)).rejects.toThrow();
    await expect(replica.stagingSize(authoredStage)).resolves.toBe(3);
    await recovery.confirmation(true);
    await expect(recovery.discard()).rejects.toThrow("Confirm");
    expect(await replica.read("SELECT id FROM sync_outbox ORDER BY sequence")).toEqual([{ id: pending }, { id: reply }]);
  });

  it("finishes scrubbing for an account that previously deferred the recovery choice", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("My authored title"), {}, context);
    let intent: RecoveryIntent | null = { reason: "session_revoked", phase: "choice", scrubbed: true, deferred: true };
    const recovery = new AccountRecovery(f.manager, testIdentity, {
      load: async () => intent,
      save: async (next) => {
        intent = next;
      },
      remove: async () => {
        intent = null;
      },
    });
    await replica.write(function* (tx) {
      yield* tx.run({ table: "personal_frames" }, "INSERT INTO personal_frames VALUES ('comment', 'private', ?, ?)", [pageId, "Previously cached"]);
    });
    expect(await recovery.finish()).toBe(false);
    expect(await recovery.getIntent()).toMatchObject({ personalScrubbed: true, deferred: true });
    expect(await replica.read("SELECT id FROM personal_frames")).toEqual([]);
    expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);
  });

  it("exports a readable command file and never auto-discards work outside the export", async () => {
    const f = await fixture();
    f.manager.registerUnsentWork({
      owner: "A03",
      query: "SELECT 1 FROM preference_commands LIMIT 1",
      salvage: [{ table: "preference_commands", columns: ["command"] }],
    });
    const { replica, engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue(draft("Saved copy"), {}, context);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "preference_commands" }, "INSERT INTO preference_commands(id, field, lineage, incarnation, command) VALUES (?, ?, ?, ?, ?)", [
        "preference-id",
        "locale",
        "session-a",
        generation,
        "{}",
      ]);
    });
    let saved: RecoveryIntent | null = null;
    const recovery = new AccountRecovery(f.manager, testIdentity, {
      load: async () => saved,
      save: async (intent) => {
        saved = intent;
      },
      remove: async () => {
        saved = null;
      },
    });
    await recovery.begin("sign_out", replica);
    await recovery.finish();
    expect(
      await recovery.export(
        async (text) => {
          const [summary, json] = text.split("\n\n");
          expect(summary).toBe("Unsynced commands: 1");
          expect(JSON.parse(json!)).toMatchObject({ commands: [{ command: { id, payload: { title: "Saved copy" } } }], unreadable: ["other-work"] });
          return true;
        },
        (count) => "Unsynced commands: " + count,
      ),
    ).toBe(false);
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
    expect(await replica.read("SELECT id FROM preference_commands")).toEqual([{ id: "preference-id" }]);
  });

  it("reopens discard confirmation, refuses direct discard, and deletes only the selected account", async () => {
    const f = await fixture();
    let saved: RecoveryIntent | null = null;
    const journal = {
      load: async () => saved,
      save: async (intent: RecoveryIntent) => {
        saved = intent;
      },
      remove: async () => {
        saved = null;
      },
    };
    const other = { ...testIdentity, accountId: "other-account" };
    const { replica, engine } = await f.open();
    const b = await f.open(other);
    await engine.sync();
    await b.engine.sync();
    const id = await engine.enqueue(draft("My draft"), {}, context);
    const otherId = await b.engine.enqueue(draft("Their draft"), {}, context);
    let recovery = new AccountRecovery(f.manager, testIdentity, journal);
    await recovery.begin("sign_out", replica);
    expect(await recovery.finish()).toBe(false);
    await expect(recovery.discard()).rejects.toThrow("Confirm");
    expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
    const result = await recovery.export(
      async (text) => {
        expect(text).toContain(id);
        expect(text).not.toContain(otherId);
        return false;
      },
      (count) => "Unsynced: " + count,
    );
    expect(result).toBe(false);
    await recovery.confirmation(true);
    await replica.close();
    const { replica: reopened } = await f.open();
    recovery = new AccountRecovery(f.manager, testIdentity, journal);
    expect(await recovery.getIntent()).toMatchObject({ phase: "confirm" });
    expect(await reopened.read("SELECT id FROM sync_outbox")).toEqual([{ id }]);
    expect(await recovery.discard()).toBe(true);
    expect(await recovery.getIntent()).toBeNull();
    expect(await b.replica.read("SELECT id FROM sync_outbox")).toEqual([{ id: otherId }]);
  });
});

describe("gallery.create", () => {
  const active = () => true;
  async function ready() {
    const f = await fixture();
    f.transport.supportsGallery = () => true;
    f.transport.checkGalleryAccess = async () => undefined;
    const { engine, replica } = await f.open();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const selection = { workspaceId, id: randomUUID(), locale: "es" as const, templateId: "builtin:meeting" };
    const status = async () => (await engine.readSidebarSnapshot()).gallery?.status;
    const queue = () => engine.queueGallery(selection, context, active);
    return { ...f, engine, replica, status, queue, selection };
  }

  it("serializes confirmations and refuses stale scopes, unsupported servers and unauthorized targets", async () => {
    const f = await ready();
    const { engine, selection } = f;
    await expect(engine.queueGallery(selection, context, () => false)).rejects.toThrow();
    let activeAtCommit = true;
    await expect(
      engine.queueGallery(selection, context, () => {
        const wasActive = activeAtCommit;
        activeAtCommit = false;
        return wasActive;
      }),
    ).rejects.toThrow();
    expect(await f.status()).toBeUndefined();
    await expect(engine.queueGallery(selection, { ...context, session: "other" }, active)).rejects.toThrow();
    await expect(engine.queueGallery({ ...selection, workspaceId: "other" }, context, active)).rejects.toThrow();
    await expect(engine.queueGallery({ ...selection, templateId: "space:custom" }, context, active)).rejects.toThrow();
    f.transport.supportsGallery = () => false;
    await expect(f.queue()).rejects.toThrow();
    f.transport.supportsGallery = () => true;
    const results = await Promise.allSettled([f.queue(), f.queue()]);
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(await f.status()).toMatchObject({ state: "queued", command: { payload: selection } });
    expect((await engine.readPageTree()).spaces[0]!.roots.map(({ page }) => page.id)).toEqual([pageId, selection.id]);
    expect(await engine.readPendingPageCommands()).toEqual([]);
  });

  it("shows a queued template beneath its cached writable parent and refuses a read-only placement", async () => {
    const f = await ready();
    const forbidden = { ...page, id: randomUUID(), role: "viewer" as const };
    await f.replica.write((tx) => tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames(key, frame) VALUES (?, ?)",
      ["page:" + forbidden.id, JSON.stringify(forbidden)]));
    await expect(f.engine.queueGallery({ ...f.selection, parentId: forbidden.id }, context, active)).rejects.toMatchObject({ code: "forbidden" });
    await f.engine.queueGallery({ ...f.selection, parentId: pageId }, context, active);
    const parent = (await f.engine.readPageTree()).spaces[0]!.roots.find(({ page }) => page.id === pageId);
    expect(parent?.children.map(({ page }) => [page.id, page.parentId])).toEqual([[f.selection.id, pageId]]);
  });

  it("retries the identical envelope through a backward clock correction", async () => {
    const f = await ready();
    f.advance(10 * 60_000);
    const id = await f.queue();
    f.outcomes(() => ({ id, outcome: "refused", reason: "clock_skew", message: "clock" }));
    expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
    f.advance(-10 * 60_000);
    f.outcomes();
    await f.engine.sync();
    expect(f.submissions).toEqual([f.submissions[0], f.submissions[0]]);
  });

  it("never releases the intent on the strength of a stale clock refusal after an uncertain replay", async () => {
    const f = await ready();
    f.advance(86_400_000);
    const id = await f.queue();
    f.outcomes(() => ({ id, outcome: "refused", reason: "clock_skew", message: "clock" }));
    await f.engine.sync();
    f.advance(-86_400_000);
    f.outcomes();
    f.loseReply();
    expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    expect(f.writes.get(id)).toBe(1);
    await f.engine.dismissGallery(id, active);
    expect(await f.status()).toMatchObject({ state: "sent", command: { id } });
    await expect(f.queue()).rejects.toThrow();
    f.advance(60_000);
    await f.engine.sync();
    expect(await f.status()).toMatchObject({ state: "applied", command: { id } });
    expect(new Set(f.submissions).size).toBe(1);
    expect(f.writes.get(id)).toBe(1);
  });

  it("defers the gallery POST once per pass and keeps its dependents behind it", async () => {
    const f = await ready();
    const id = await f.queue();
    const child = await f.engine.enqueue(create(randomUUID(), [id]));
    const other = await f.engine.enqueue(create());
    f.failCommand(([command]) => {
      if (command?.type === "gallery.create") throw apiError(500, { error: "internal" });
    });
    expect(await f.engine.sync()).toEqual({ phase: "retry", reason: "receipt_deferred", retryAt: f.now() + 30_000 });
    expect(f.submissions.map((body) => JSON.parse(body).map((cmd: MobileCommand) => cmd.id))).toEqual([[id], [other]]);
    expect(f.writes.has(child)).toBe(false);
    f.failCommand();
    f.advance(30_000);
    expect(await f.engine.sync()).toEqual({ phase: "idle" });
    expect([...f.writes.keys()]).toEqual([other, id, child]);
    expect(f.submissions[2]).toBe(f.submissions[0]);
  });

  it.each([
    apiError(401, { error: "session_revoked" }),
    apiError(429, {}, 90_000),
    apiError(500, { error: "internal" }, 90_000),
    apiError(500, {}),
    apiError(503, { error: "internal" }),
    new ConnectionError("offline"),
    new ConnectionError("timeout"),
  ])("stops independent dispatch on $code ($details.status) during gallery creation", async (failure) => {
    const f = await ready();
    await f.queue();
    await f.engine.enqueue(create());
    f.failCommand(() => {
      throw failure;
    });
    const state = await f.engine.sync();
    expect(state).toMatchObject({ reason: failure.code });
    if (failure.details.retryAfterMs) expect(state).toMatchObject({ retryAt: f.now() + failure.details.retryAfterMs });
    expect(f.submissions).toHaveLength(1);
    expect(f.writes.size).toBe(0);
  });

  it("keeps checking a deferred gallery receipt every 30 seconds while the server refuses the command route", async () => {
    const f = await ready();
    const id = await f.queue();
    const other = await f.engine.enqueue(create());
    f.failCommand(([command]) => {
      if (command?.type === "gallery.create") throw apiError(500, { error: "internal" });
      throw apiError(403, { error: "mobile_route_not_allowed", message: "Not allowed" });
    });
    // The backoff for the refused route grows past 30 seconds after a few passes.
    const waits: number[] = [];
    for (let pass = 0; pass < 9; pass++) {
      const state = await f.engine.sync();
      expect(state).toMatchObject({ phase: "retry", reason: "commands_refused" });
      if (state.phase !== "retry") throw new Error("expected a retry");
      waits.push(state.retryAt - f.now());
      f.advance(state.retryAt - f.now());
    }
    expect(Math.max(...waits)).toBe(30_000);
    expect(f.writes.size).toBe(0);
    f.failCommand();
    expect(await f.engine.sync()).toEqual({ phase: "idle" });
    expect([...f.writes.keys()].sort()).toEqual([id, other].sort());
  });

  it.each(["preflight", "pull"] as const)("stops dispatch if the gallery %s fails globally", async (stage) => {
    const f = await ready();
    await f.queue();
    await f.engine.enqueue(create());
    const fail = async () => {
      throw apiError(500, { error: "internal" });
    };
    if (stage === "preflight") f.transport.checkGalleryAccess = fail;
    else
      f.failCommand(() => {
        f.changes(fail);
        throw apiError(500, { error: "internal" });
      });
    expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "server_error" });
    expect(f.submissions).toHaveLength(stage === "preflight" ? 0 : 1);
    expect(f.writes.size).toBe(0);
  });

  it.each(["session", "reset", "expired", "viewer", "guest", "downgrade", "corrupt"] as const)(
    "holds an uncertain original after %s without rebinding or blocking other edits",
    async (fault) => {
      const f = await ready();
      const id = await f.queue();
      f.loseReply();
      expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
      f.advance(60_000);
      const original = (await f.status())!.command;
      if (fault === "session") f.setSession("session-b");
      if (fault === "reset") f.restore();
      if (fault === "expired") f.advance(31 * 86400_000);
      if (fault === "viewer") f.changes(async () => f.reply([{ type: "upsert", entry: { ...space, role: "viewer" } }]));
      if (fault === "guest") f.transport.checkGalleryAccess = async () => "no_permission";
      if (fault === "downgrade") f.transport.supportsGallery = () => false;
      if (fault === "corrupt")
        await f.replica.write(function* (tx) {
          yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET wire_command = json_set(wire_command, '$.payload.locale', 'fr')");
        });
      expect(await f.engine.sync()).toEqual({ phase: "idle" });
      if (fault === "viewer") {
        expect(await f.status()).toBeUndefined();
        expect(await f.replica.read("SELECT substr(scope, length('sync-pending-access:command:') + 1) AS id FROM replica_cursors WHERE stream = 'sync-pending-access' AND scope GLOB 'sync-pending-access:command:*'")).toEqual([{ id }]);
      } else expect(await f.status()).toMatchObject({ state: "not_sent", command: original });
      expect(f.submissions).toHaveLength(1);
      expect(await f.engine.discardNotSent(id)).toBe(false);
      await expect(f.engine.resubmitNotSent(id, { overwrite: true })).rejects.toThrow();
      await expect(f.queue()).rejects.toThrow();
      if (fault !== "viewer") {
        await f.engine.enqueue(create());
        await f.engine.sync();
        expect(JSON.parse(f.submissions[1]!)).toMatchObject([{ type: "page.create" }]);
      }
      expect(await f.replica.read("SELECT generation, session FROM sync_outbox WHERE id = ?", [id])).toEqual([context]);
    },
  );

  it.each(["validation", "id_reused", "definition_edited", "no_permission", "wrongRoot", "wrongCommand", "fields"] as const)(
    "never adopts a matching catalog ID on %s and requires explicit reconciliation",
    async (fault) => {
      const f = await ready();
      const id = await f.queue();
      const root = { ...page, id: f.selection.id };
      f.setFrames([page, root, { ...sidebar, hidden: [] }, space]);
      f.changes(async () => f.reply([{ type: "upsert", entry: root }]));
      f.outcomes((): MobileCommandOutcome => {
        if (fault === "wrongRoot" || fault === "wrongCommand" || fault === "fields")
          return {
            id: fault === "wrongCommand" ? randomUUID() : id,
            outcome: "applied",
            target: { id: fault === "wrongRoot" ? pageId : root.id, revision, fields: fault === "fields" ? { title: { revision, value: "" } } : {} },
          };
        return { id, outcome: "refused", reason: fault, message: "refused" };
      });
      await f.engine.sync();
      if (fault === "no_permission") expect(await f.status()).toBeUndefined();
      else expect(await f.status()).toMatchObject({ state: "not_sent" });
      expect((await f.status())?.openId).toBeUndefined();
      expect(await f.replica.read("SELECT * FROM sync_command_proofs")).toEqual([]);
      await expect(f.queue()).rejects.toThrow();
      await expect(f.engine.reviewGallery(id, root.id, active)).rejects.toThrow();
      if (fault === "no_permission") {
        expect(await f.engine.discardNotSent(id)).toBe(false);
        expect(await f.replica.read("SELECT id FROM sync_outbox WHERE id = ?", [id])).toEqual([{ id }]);
      }
      await f.engine.dismissGallery(id, active);
      expect(await f.status()).toBeUndefined();
      expect(await f.replica.read("SELECT id FROM sync_outbox WHERE id = ?", [id])).toEqual([]);
      expect(f.submissions).toHaveLength(1);
    },
  );

  it("reviews a confirmed page locally and lets the next template go in a different destination", async () => {
    const f = await ready();
    const id = await f.queue();
    await expect(f.engine.reviewGallery(id, f.selection.id, active)).rejects.toThrow();
    await f.engine.sync();
    expect(await f.status()).toMatchObject({ state: "applied" });
    await expect(f.engine.reviewGallery(id, f.selection.id, active)).rejects.toThrow();

    const root = { ...page, id: f.selection.id };
    f.setFrames([page, root, { ...sidebar, hidden: [] }, space]);
    f.changes(async () => f.reply([{ type: "upsert", entry: root }]));
    await f.engine.sync();
    expect(await f.status()).toMatchObject({ openId: root.id });
    await expect(f.engine.reviewGallery(id, root.id, () => false)).rejects.toThrow();

    const replies = f.submissions.length;
    await f.engine.reviewGallery(id, root.id, active);
    expect(await f.status()).toBeUndefined();
    expect(f.submissions).toHaveLength(replies);
    const nested = { ...f.selection, id: randomUUID(), parentId: pageId };
    await f.engine.queueGallery(nested, context, active);
    expect(await f.status()).toMatchObject({ state: "queued", command: { payload: nested } });
  });

  it("requires the actual authorized root, and ignores another account with the same server and session", async () => {
    const f = await ready();
    await f.queue();
    const other = await f.open({ ...testIdentity, accountId: "other" });
    await other.engine.sync();
    expect((await other.engine.readSidebarSnapshot()).gallery?.status).toBeUndefined();
    expect(f.submissions).toHaveLength(0);
    await f.engine.sync();
    expect(await f.status()).toMatchObject({ state: "applied" });
    expect((await f.status())?.openId).toBeUndefined();
    const root = { ...page, id: f.selection.id };
    f.setFrames([page, root, { ...sidebar, hidden: [] }, space]);
    for (const workspace of ["wrong", workspaceId]) {
      f.changes(async () => f.reply([{ type: "upsert", entry: { ...root, workspaceId: workspace } }]));
      await f.engine.sync();
      expect((await f.status())?.openId).toBe(workspace === workspaceId ? root.id : undefined);
    }
  });
});
