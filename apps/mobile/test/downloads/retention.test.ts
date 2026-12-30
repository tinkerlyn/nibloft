import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { nibloftCore } from "../../modules/nibloft-core";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { CaptureQueue } from "../../src/capture/queue";
import { queueFileChange } from "../../src/database/files/page/changes";
import { DatabaseModel } from "../../src/database/model";
import { DatabaseReplica } from "../../src/database/model/replica";
import { nativeCellDrafts } from "../../src/database/nativeDrafts";
import { cellDraftRetention } from "../../src/database/draftRetention";
import { recentWindow } from "../../src/downloads/model";
import { FilePageQueue } from "../../src/file/queue";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { SurfaceInkSync } from "../../src/ink/sync/surface";
import { acknowledgeDocumentUpdate, appendDocumentUpdate, compactDocument, type Replica } from "../../src/storage";
import type { SqlConnection } from "../../src/storage/driver";
import { finishFilePurges, linkPageStaging } from "../../src/sync/catalog";
import { amount, fakeProjection, row } from "../database/fixture";
import { nodeSql } from "../storage/node-driver";
import { cacheCopy, catalog, content, fixture, generation, hash, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (b: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(b) }));
const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");
const path = (directory: string, key: string) => directory + "/cell-draft-" + fingerprint(key);
vi.mock("../../modules/nibloft-core", () => ({
  nibloftCore: {
    cellDraftFingerprint: (key: string) => fingerprint(key),
    replicaList: (directory: string) => readdir(directory),
    replicaReadText: (name: string) => readFile(name, "utf8"),
    readCellDraft: (dir: string, key: string) => (existsSync(path(dir, key)) ? readFileSync(path(dir, key), "utf8") : null),
    writeCellDraft(dir: string, key: string, value: string | null) {
      if (value === null) rmSync(path(dir, key), { force: true });
      else writeFileSync(path(dir, key), value, { flush: true });
    },
  },
}));

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function open() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-retention-"));
  cleanup.push(() => removeTestTempDir(root));
  const f = await fixture(root);
  cleanup.push(f.close);
  return f;
}

// Creating an account database runs every migration with durable commits. Each
// test gets its own, and spends its time limit on what it checks. Take these
// before the first await: a test that times out must not reach the next account.
let account: Awaited<ReturnType<typeof open>>;
let writer: SqlConnection;
beforeEach(async () => {
  const connect = vi.spyOn(nodeSql, "open");
  account = await open();
  // The replica opens its writer first, then its reader.
  const first = connect.mock.calls.findIndex(([directory]) => directory === account.replica.accountDirectory);
  writer = await connect.mock.results[first]!.value;
  connect.mockRestore();
});

const selection = (id: string) => ({ kind: "page" as const, id });
const workspace = { kind: "space" as const, id: "w" };
const stored = async (replica: Replica) =>
  (await replica.read<{ page_id: string }>("SELECT page_id FROM download_pages ORDER BY page_id")).map(({ page_id }) => page_id);

async function annotate(replica: Replica, id: string) {
  const ink = new FileInkSync(replica, id, { incarnation: vi.fn(), read: vi.fn(), write: vi.fn() });
  await ink.commit([
    {
      items: [
        {
          id: randomUUID(),
          color: "blue",
          anchor: {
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
          },
        },
      ],
    },
  ]);
}

it.each(["queued", "failed"])("keeps %s PDF and surface ink on unpin, but releases clean aliases and revoked bytes", async (state) => {
  const f = account;
  const adapter = f.wire.bodies.get("document")!;
  const bodies = new Map(f.wire.bodies);
  f.wire.bodies = bodies;
  bodies.set("file", {
    ...adapter,
    kind: "file",
    originalOnly: true,
    fetch: async () => ({ version: "file", bytes: new Uint8Array(), dependencies: [], requiredAssets: [] }),
  });
  f.wire.manifest = async ({ pageId }) => (pageId === "board" ? [] : [{ id: pageId, hash: hash(content), size: content.length, reason: null }]);
  const board = { ...page("board"), pageType: "whiteboard" as const };
  await catalog(f.replica, [space(), board, { ...page("file"), pageType: "file" }, page("alias")]);
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  const original = await f.queue.readAsset("file", "file");
  expect(original).toBeTruthy();
  expect(await f.queue.readAsset("alias", "alias")).toBe(original);
  f.network("offline");
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "file_ink_reads" }, "INSERT INTO file_ink_reads VALUES ('file', ?, NULL, 'file', ?)", [generation, hash(content)]);
    const boardHead = { pageId: "board", pageType: "whiteboard", epoch: { incarnation: generation, generation: 1 }, actions: { edit: true }, scopes: [] };
    yield* tx.run({ table: "surface_ink_heads" }, "INSERT INTO surface_ink_heads VALUES ('board', ?, NULL)", [JSON.stringify(boardHead)]);
  });
  await annotate(f.replica, "file");
  const surface = new SurfaceInkSync(f.replica, "board", { manifest: vi.fn(), items: vi.fn(), ops: vi.fn() });
  await surface.commit(randomUUID(), [{ items: [{ id: randomUUID(), payload: { data: "TkkBQAABKAABAAAA" } }] }]);
  if (state === "failed")
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "file_ink_commands" }, "UPDATE file_ink_commands SET state = 'failed', error = 'stale_base'");
      yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET state = 'failed', error = 'rebase_conflict'");
    });
  for (const id of ["file", "board"]) await expect(f.queue.removeDownloads(selection(id))).rejects.toMatchObject({ reason: "unsent" });
  await f.queue.pin(workspace, false);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pins).toEqual([]);
  expect(await stored(f.replica)).toEqual(["board", "file"]);
  expect(await f.queue.readAsset("file", "file")).toBe(original);
  expect(await f.replica.read("SELECT owner FROM replica_blob_owners")).toEqual([{ owner: "download:file" }]);
  await catalog(f.replica, [space(), board], "2");
  await finishFilePurges(f.replica);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["board"]);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(await f.replica.originalPath(hash(content))).toBeNull();
  expect(await f.replica.read("SELECT state FROM file_ink_commands")).toEqual([{ state }]);
});

it("retains task, discussion, linked view, refused capture and staged upload targets until each journal clears", async () => {
  const f = account;
  const ids = ["capture", "db", "discussion", "parent", "stage", "task", "view"];
  await catalog(f.replica, [space(), ...[...ids, "clean"].map((id) => page(id))]);
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  const uploads = new FilePageQueue(
    f.replica,
    () => true,
    () => now,
  );
  const upload = await uploads.pick({ workspaceId: "w", parentId: "parent" }, async (path) => {
    await writeFile(path, content);
    return { filename: "Notes.pdf", contentType: "application/pdf", size: content.length, hash: hash(content) };
  });
  const stage = await f.replica.createStaging({ authored: true });
  await f.replica.appendStaging(stage, Uint8Array.of(42));
  await f.replica.write(function* (tx) {
    yield* linkPageStaging(tx, "stage", stage);
    yield* tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.captureTargetPageId', 'capture') WHERE key = 'sidebar'");
    for (const [type, payload, effect, state] of [
      ["task.check", { id: "block", pageId: "task", key: "block", checked: true }, {}, "not_sent"],
      ["comment.reply", { id: "thread", body: "reply" }, { personal: { pageId: "discussion" } }, "sent"],
      ["view.update", { id: "grid", databaseId: "db", owner: { pageId: "view", blockId: "linked" } }, {}, "queued"],
      ["page.rename", { id: "clean", title: "Done" }, {}, "applied"],
    ] as const) {
      yield* tx.run({ table: "sync_outbox" }, "INSERT INTO sync_outbox(id, command, effect, generation, session, state) VALUES (?, ?, ?, ?, 'session', ?)", [
        type,
        JSON.stringify({ type, payload }),
        JSON.stringify(effect),
        generation,
        state,
      ]);
    }
    yield* tx.run({ table: "file_page_outbox" }, "UPDATE file_page_outbox SET failure = '{}' WHERE id = ?", [upload!]);
  });
  const captures = new CaptureQueue(f.replica);
  await captures.confirm({ text: "Offline note" }, "note");
  await captures.drain({ send: async () => ({ kind: "refused", reason: "conflict" }) });
  await f.queue.removeDownloads(workspace);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(ids);
  expect(await f.replica.stagingSize(stage)).toBe(1);
  expect(await f.replica.originalPath(hash(content))).toBeTruthy();
  expect(await captures.list()).toMatchObject([{ state: "refused", input: { text: "Offline note" } }]);
  await captures.delete("note");
  await uploads.review(upload!, "discard");
  expect(await f.replica.originalPath(hash(content))).toBeNull();
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "DELETE FROM sync_outbox");
    yield* tx.run({ table: "sync_page_staging" }, "DELETE FROM sync_page_staging");
  });
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
});

it("rechecks a compacted document edit committed between reader cleanup planning and deletion, including its source", async () => {
  const f = account;
  await catalog(f.replica, [space(), page("quote"), page("source"), page("clean")]);
  const quote = f.queue.openReader("quote");
  const clean = f.queue.openReader("clean");
  quote.load();
  clean.load();
  await f.queue.settled();
  const edit = vi.spyOn(f.replica, "write").mockImplementationOnce(async (work) => {
    await f.replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "quote", operationId: "edit", origin: "local", bytes: Uint8Array.of(0, 0) });
      yield* compactDocument(tx, "quote");
    });
    return f.replica.write(work);
  });
  quote.close();
  clean.close();
  await f.queue.settled();
  expect(edit).toHaveBeenCalled();
  expect(await stored(f.replica)).toEqual(["quote", "source"]);
  await f.replica.write((tx) => acknowledgeDocumentUpdate(tx, "quote", "edit"));
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
});

it("rechecks budget candidates when an edit lands during a fetch and evicts the next clean page", async () => {
  const f = account;
  await catalog(f.replica, [space(), page("old"), page("clean"), page("new")]);
  await f.queue.settings({ budget: 4 });
  await cacheCopy(f, "old", now - 2);
  await cacheCopy(f, "clean", now - 1);
  await f.queue.settled();
  const adapter = f.wire.bodies.get("document")!;
  const fetch = adapter.fetch;
  adapter.fetch = async (request) => {
    await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "old", operationId: "edit", origin: "local", bytes: Uint8Array.of(0, 0) }));
    return fetch(request);
  };
  f.queue.openReader("new").load();
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["new", "old"]);
  expect(await f.replica.read("SELECT page_id FROM download_visits WHERE budget_evicted")).toEqual([{ page_id: "clean" }]);
});

it("keeps a row and its database while one of the row's files is to be renamed or deleted", async () => {
  const f = account;
  await catalog(f.replica, [space(), page("db"), page("row")]);
  await cacheCopy(f, "db", now - 4);
  await cacheCopy(f, "row", now - 3);
  await f.queue.settled();
  await f.replica.write(function* (tx) {
    yield* queueFileChange(tx, { selection: '{"databaseId":"db"}', databaseId: "db", rowId: "row", rowTitle: "Row" }, { id: "f", filename: "a" }, { newName: "b" }, "r");
  });
  for (const id of ["db", "row"]) await expect(f.queue.removeDownloads(selection(id))).rejects.toMatchObject({ reason: "unsent" });
  await f.replica.write((tx) => tx.run({ table: "database_file_changes" }, "DELETE FROM database_file_changes"));
  await f.queue.removeDownloads(selection("row"));
  await f.queue.settled();
  expect(await stored(f.replica)).not.toContain("row");
});

it("keeps a row and its database while a file added to the row's file cell waits, and evicts them after it is gone", async () => {
  const f = account;
  await catalog(f.replica, [space(), page("db"), page("row"), page("clean"), page("new"), page("newer")]);
  await f.queue.settings({ budget: 6 });
  await cacheCopy(f, "db", now - 4);
  await cacheCopy(f, "row", now - 3);
  await cacheCopy(f, "clean", now - 2);
  await f.queue.settled();
  const keep = (table: string) =>
    f.replica.write(function* (tx) {
      yield* tx.run(
        { table },
        `INSERT INTO database_file_uploads (id, selection, database_id, row_id, property_id, row_title, property_name, hash, size, filename,
           media_type, start_request, finalize_request) VALUES ('kept', '{"databaseId":"db"}', 'db', 'row', 'files', 'Row', 'Files', ?, 1, 'a.txt',
           'text/plain', 'start', 'finalize')`,
        ["0".repeat(64)],
      );
    });
  await keep("database_file_uploads");
  f.queue.openReader("new").load();
  await f.queue.settled();
  // Under budget pressure the clean page goes; the row and the database with the waiting file stay.
  expect(await stored(f.replica)).toEqual(["db", "new", "row"]);
  for (const id of ["db", "row"]) await expect(f.queue.removeDownloads(selection(id))).rejects.toMatchObject({ reason: "unsent" });
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "database_file_uploads" }, "DELETE FROM database_file_uploads");
  });
  f.queue.openReader("newer").load();
  await f.queue.settled();
  expect(await stored(f.replica)).not.toContain("db");
  await f.queue.removeDownloads(selection("row"));
  await f.queue.settled();
  expect(await stored(f.replica)).not.toContain("row");
});

// Suspend the driver after DELETE, with the real SQLite transaction still open.
// Write and flush a checkpoint before allowing the driver to commit.
function interceptCommit(table: string) {
  const db = writer;
  const { run, exec, commitGuarded } = db;
  type Intercept = (db: SqlConnection) => void | Promise<void>;
  let intercept: Intercept | undefined;
  let deleting = false;
  db.run = async (sql, args) => {
    const result = await run(sql, args);
    if (sql.startsWith("DELETE FROM " + table) && result.changes) deleting = true;
    return result;
  };
  async function pause() {
    if (deleting && intercept) {
      const callback = intercept;
      intercept = undefined;
      expect(await db.inTransaction()).toBe(true);
      await callback(db);
    }
    deleting = false;
  }
  db.commitGuarded = async (check) => {
    await pause();
    await commitGuarded(check);
  };
  db.exec = async (sql) => {
    if (sql === "COMMIT") await pause();
    if (sql === "ROLLBACK") deleting = false;
    await exec(sql);
  };
  return (callback: Intercept) => {
    intercept = callback;
  };
}

it("rolls back cleanup for a PDF canvas registered at COMMIT and keeps its authorized dependency until release", async () => {
  const arm = interceptCommit("download_pages");
  const f = account;
  const bodies = new Map(f.wire.bodies);
  bodies.set("file", {
    ...bodies.get("document")!,
    kind: "file",
    originalOnly: true,
    fetch: async () => ({ version: "file", bytes: new Uint8Array(), dependencies: ["source"], requiredAssets: [] }),
  });
  f.wire.bodies = bodies;
  await catalog(f.replica, [space(), { ...page("file"), pageType: "file" }, page("source")]);
  const pane = f.queue.openReader("file");
  pane.load();
  await f.queue.settled();
  const original = await f.queue.readAsset("file", "file");
  expect(original).toBeTruthy();
  const calls = structuredClone(f.calls);
  const engine = new FileInkSync(f.replica, "file", { incarnation: vi.fn(), read: vi.fn(), write: vi.fn() });
  let release!: () => Promise<void>;
  arm(() => {
    release = engine.retainCanvas();
  });
  pane.close();
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["file", "source"]);
  expect(await f.queue.readAsset("file", "file")).toBe(original);
  await release();
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
  expect(f.calls).toEqual(calls);
});

it.each(["close", "budget", "projection"])("reopens the row and its draft offline after a checkpoint at %s COMMIT", async (cause) => {
  const arm = interceptCommit(cause === "projection" ? "database_selections" : "download_pages");
  const f = account;
  const source = { databaseId: "db" };
  const draft = { base: "initial", input: "42" };
  const slot = nativeCellDrafts(f.replica, () => true)("db", "row", "amount");
  const server = fakeProjection([]);
  server.generation(generation);
  server.transport.session = async () => "session";
  const data = new DatabaseReplica(f.replica, server.transport);
  await catalog(f.replica, [space(), { ...page("db"), kind: "database" }, page("new")]);
  for (let i = 0; i < (cause === "projection" ? 17 : 1); i++) {
    const databaseId = i ? "other-" + i : source.databaseId;
    server.snapshot(databaseId, [{ type: "schema", databaseId, role: "full", properties: [amount] }, row(i ? "row-" + i : "row", null, { amount: 1 })]);
    await data.followForViewing({ databaseId });
    expect(await data.refresh({ databaseId })).toBe("current");
  }
  if (cause === "budget") {
    // Leave space for exactly one Document in addition to the cached source.
    await f.queue.settled();
    await f.queue.settings({ budget: f.queue.getSnapshot().account.used + 2 });
  }
  const pane = f.queue.openReader("row");
  if (cause === "budget") {
    pane.close();
    await cacheCopy(f, "row", now - 1);
  } else pane.load();
  await f.queue.settled();
  expect(await f.queue.readDocument("row")).toBeTruthy();
  const checkpoint = vi.fn(() => slot.write(draft));
  arm(checkpoint);
  if (cause === "close") pane.close();
  else if (cause === "budget") f.queue.openReader("new").load();
  else await data.trimViewing(() => []);
  await f.queue.settled();
  expect(checkpoint).toHaveBeenCalledOnce();
  if (cause === "budget") {
    expect(await f.replica.read("SELECT budget_evicted FROM download_visits WHERE page_id = 'row'")).toEqual([{ budget_evicted: 0 }]);
  }
  await f.close();
  cleanup.pop();

  const reopened = await fixture(await f.files.root(), { at: now + recentWindow + 1 });
  cleanup.push(reopened.close);
  const recovered = nativeCellDrafts(reopened.replica, () => true)("db", "row", "amount");
  reopened.network("offline");
  await vi.waitFor(() => expect(cellDraftRetention(reopened.replica).current.unresolved).toBe(false));
  await reopened.queue.settled();
  expect(cellDraftRetention(reopened.replica).current.pages).toEqual(new Set(["db", "row"]));
  expect(recovered.read()).toEqual(draft);
  expect(reopened.calls.bodies).toEqual([]);
  const model = new DatabaseModel(reopened.replica, {
    accountId: reopened.account.accountId,
    sync: { enqueue: vi.fn(), readNotSent: vi.fn() },
    transport: server.transport,
  });
  const view = model.openView(source);
  try {
    expect((await view.readRowWindow("row"))?.rows[0]?.row.values.amount).toBe(1);
    expect((await reopened.queue.readDocument("row"))?.body).toEqual(Uint8Array.of(0, 0));
  } finally {
    view.close();
  }
  recovered.write(null);
  if (cause === "budget") await reopened.queue.removeDownloads(selection("row"));
  await reopened.queue.settled();
  expect(await stored(reopened.replica)).toEqual([]);
  if (cause === "projection") {
    const db = new DatabaseReplica(reopened.replica, server.transport);
    expect(await db.trimViewing(() => [])).toHaveLength(1);
    expect(await reopened.replica.read("SELECT key FROM database_selections WHERE database_id = 'db'")).toEqual([]);
  }
});

it("rolls back the owners and cleanup jobs on a failed SQLite COMMIT, then retries", async () => {
  const arm = interceptCommit("download_pages");
  const f = account;
  await catalog(f.replica, [space(), page("file")]);
  const pane = f.queue.openReader("file");
  pane.load();
  await f.queue.settled();
  const original = await f.queue.readAsset("file", "file");
  expect(original).toBeTruthy();
  const fail = vi.fn(async (db: SqlConnection) => {
    // Defer this violation until SQLite itself attempts COMMIT.
    await db.exec("PRAGMA defer_foreign_keys = ON");
    await db.run("INSERT INTO download_assets(page_id, asset_id, size) VALUES ('missing', 'bad', 1)");
  });
  arm(fail);
  pane.close();
  await f.queue.settled();
  expect(fail).toHaveResolved();
  expect(f.queue.getSnapshot().error).toBeDefined();
  expect(await f.replica.read("SELECT owner FROM replica_blob_owners")).toEqual([{ owner: "download:file" }]);
  expect(await f.replica.read("SELECT * FROM download_gc")).toEqual([]);
  expect(await f.queue.readAsset("file", "file")).toBe(original);
  f.tick(1001);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
  expect(await f.replica.originalPath(hash(content))).toBeNull();
});

it("protects only live editors before first input and releases each lease on cancellation", async () => {
  const arm = interceptCommit("download_pages");
  const f = account;
  const slot = nativeCellDrafts(f.replica, () => true)("db", "row", "amount");
  await catalog(f.replica, [space(), { ...page("row"), kind: "row" }, page("clean")]);
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  await vi.waitFor(() => expect(cellDraftRetention(f.replica).current.unresolved).toBe(false));
  let first!: () => void;
  arm(() => {
    first = slot.retainEditor!();
  });
  await f.queue.pin(workspace, false);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["row"]);
  const second = slot.retainEditor!();
  await f.queue.removeDownloads(selection("row"));
  first();
  first();
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["row"]);
  expect(slot.read()).toBeUndefined();
  second();
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
});

it("keeps the surviving owner's shared bytes through reader cleanup but never past terminal purge", async () => {
  const arm = interceptCommit("download_pages");
  const f = account;
  let active = true;
  const slot = nativeCellDrafts(f.replica, () => active)("db", "row", "amount");
  f.wire.manifest = async ({ pageId }) => [{ id: pageId, hash: hash(content), size: content.length, reason: null }];
  await catalog(f.replica, [space(), { ...page("row"), kind: "row" }, page("alias")]);
  const rowPane = f.queue.openReader("row");
  const alias = f.queue.openReader("alias");
  rowPane.load();
  alias.load();
  await f.queue.settled();
  const original = await f.queue.readAsset("alias", "alias");
  expect(original).toBeTruthy();
  arm(() => slot.write({ base: "initial", input: "42" }));
  rowPane.close();
  alias.close();
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["row"]);
  expect(await f.queue.readAsset("row", "row")).toBe(original);
  expect(await f.replica.read("SELECT owner FROM replica_blob_owners")).toEqual([{ owner: "download:row" }]);
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "row", operationId: "edit", origin: "local", bytes: Uint8Array.of(0, 0) }));
  let intent: RecoveryIntent | null = null;
  const recovery = new AccountRecovery(f.manager, f.account, {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
  active = false;
  await recovery.begin("sign_out", f.replica);
  await f.queue.settled();
  expect(slot.read()).toBeUndefined();
  expect(await f.queue.readAsset("row", "row")).toBeNull();
  expect(await recovery.finish()).toBe(false);
  expect(await stored(f.replica)).toEqual([]);
  expect(await f.files.exists(original!)).toBe(false);
});

describe("with a second account in the same storage", () => {
  let second: Awaited<ReturnType<typeof open>>;
  beforeEach(async () => {
    second = await fixture(await account.files.root(), { accountId: "second" });
    cleanup.push(second.close);
  });

  it("rolls back deletion for a checkpoint written during cleanup and keeps it across reopen only in its account", async () => {
    let checkpoint: (() => void) | undefined;
    const run = writer.run;
    writer.run = async (sql, args) => {
      const result = await run(sql, args);
      if (sql.startsWith("DELETE FROM download_pages") && checkpoint) {
        checkpoint();
        checkpoint = undefined;
      }
      return result;
    };
    const f = account;
    const other = second;
    const rows = [space(), { ...page("db"), kind: "database" as const }, { ...page("row"), kind: "row" as const }];
    await catalog(f.replica, rows);
    const slot = nativeCellDrafts(f.replica, () => true)("db", "row", "amount");
    await f.queue.pin(selection("row"), true);
    await f.queue.settled();
    const draft = { base: "initial", input: "42" };
    await vi.waitFor(() => expect(cellDraftRetention(f.replica).current.unresolved).toBe(false));
    checkpoint = () => slot.write(draft);
    await f.queue.pin(selection("row"), false);
    await f.queue.settled();
    expect(checkpoint).toBeUndefined();
    expect(await f.queue.readDocument("row")).toBeTruthy();
    expect(f.queue.getSnapshot().pins).toEqual([]);
    await f.close();
    cleanup.splice(cleanup.indexOf(f.close), 1);
    const reopened = await fixture(await f.files.root());
    cleanup.push(reopened.close);
    const recovered = nativeCellDrafts(reopened.replica, () => true)("db", "row", "amount");
    await vi.waitFor(() => expect(cellDraftRetention(reopened.replica).current.unresolved).toBe(false));
    await expect(reopened.queue.removeDownloads(selection("row"))).rejects.toMatchObject({ reason: "unsent" });
    expect(recovered.read()).toEqual(draft);
    await catalog(other.replica, rows);
    nativeCellDrafts(other.replica, () => true);
    await other.queue.pin(selection("row"), true);
    await other.queue.settled();
    await other.queue.removeDownloads(selection("row"));
    await other.queue.settled();
    expect(await stored(other.replica)).toEqual([]);
    expect(await reopened.queue.readDocument("row")).toBeTruthy();
    recovered.write(null);
    await reopened.queue.settled();
    expect(await stored(reopened.replica)).toEqual([]);
  });
});

it("keeps a pin-only row through its source projection and never treats a checkpoint as a read grant", async () => {
  const f = account;
  await catalog(f.replica, [space(), { ...page("db"), kind: "database" }]);
  await f.replica.write(function* (tx) {
    yield* tx.run(
      { table: "database_selections" },
      "INSERT INTO database_selections(key, database_id, session, generation, state) VALUES ('source', 'db', 'session', ?, '{}')",
      [generation],
    );
    yield* tx.run(
      { table: "database_frames" },
      `INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes)
       VALUES ('source', 'row:row', 'row', 'row', 'db', '{"row":{"pageType":"document","title":"Row"}}', 45)`,
    );
  });
  const slot = nativeCellDrafts(f.replica, () => true)("db", "row", "amount");
  await f.queue.pin(selection("row"), true);
  await f.queue.settled();
  expect(await f.queue.readDocument("row")).toBeTruthy();
  slot.write({ base: "initial", input: "29" });
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  await f.queue.pin(selection("row"), false);
  await f.queue.settled();
  expect(await f.queue.readDocument("row")).toBeTruthy();
  expect(f.queue.getSnapshot().pages.get("row")?.canRemove).toBe(true);
  await f.queue.pin(workspace, false);
  await f.replica.write((tx) => tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE subject = 'row'"));
  await f.queue.settled();
  expect(await f.queue.readDocument("row")).toBeNull();
  // Only the row lost its grant. The checkpoint still needs the database.
  expect(await stored(f.replica)).toEqual(["db"]);
  slot.write(null);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
});

it("protects old account-local checkpoints with no target metadata until the matching slot clears", async () => {
  const f = account;
  const key = JSON.stringify(["db", "row", "amount"]);
  writeFileSync(path(f.replica.accountDirectory, key), JSON.stringify({ base: "initial", input: "42" }));
  const slot = nativeCellDrafts(f.replica, () => true)("db", "row", "amount");
  await catalog(f.replica, [space(), { ...page("row"), kind: "row" }, page("clean")]);
  await f.queue.pin(workspace, true);
  await f.queue.settled();
  await f.queue.pin(workspace, false);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["row"]);
  expect(slot.read()).toMatchObject({ input: "42" });
  slot.write(null);
  // The native directory scan runs independently of the SQLite queue.
  // Clearing during that scan triggers a fresh listing before eviction.
  await vi.waitFor(() => expect(cellDraftRetention(f.replica).current.unresolved).toBe(false));
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
});

it("rechecks a leftover stage cleanup job after the stage acquires a page owner", async () => {
  const f = account;
  await catalog(f.replica, [space(), page("owner")]);
  await f.queue.settled();
  const id = await f.replica.createStaging();
  await f.replica.appendStaging(id, Uint8Array.of(42));
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "download_gc" }, "INSERT INTO download_gc VALUES ('stage', ?)", [id]);
    yield* linkPageStaging(tx, "owner", id);
  });
  await f.queue.settled();
  expect(await f.replica.read("SELECT id FROM download_gc")).toEqual([]);
  expect(await f.replica.stagingSize(id)).toBe(1);
  await catalog(f.replica, [space()], "2");
  await finishFilePurges(f.replica);
  await expect(f.replica.stagingSize(id)).rejects.toMatchObject({ code: "file-io" });
});

it("protects a renamed checkpoint after editor release even when directory sync fails", async () => {
  const f = account;
  const slot = nativeCellDrafts(f.replica, () => true)("db", "row", "amount");
  await catalog(f.replica, [space(), { ...page("row"), kind: "row" }]);
  await f.queue.pin(selection("row"), true);
  await f.queue.settled();
  await vi.waitFor(() => expect(cellDraftRetention(f.replica).current.unresolved).toBe(false));
  const release = slot.retainEditor!();
  const write = nibloftCore.writeCellDraft;
  vi.spyOn(nibloftCore, "writeCellDraft").mockImplementationOnce((...args) => {
    write(...args);
    throw new Error("Directory sync failed");
  });
  const draft = { base: "initial", input: "42" };
  expect(() => slot.write(draft)).toThrow("Directory sync failed");
  release();
  await f.queue.pin(selection("row"), false);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual(["row"]);
  await expect(f.queue.removeDownloads(selection("row"))).rejects.toMatchObject({ reason: "unsent" });
  expect(slot.read()).toEqual(draft);
  slot.write(null);
  await f.queue.settled();
  expect(await stored(f.replica)).toEqual([]);
});
