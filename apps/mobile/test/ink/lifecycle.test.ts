import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { FileInkSync, type AnnotationReadPage, type AnnotationOutcome, type AnnotationTransport } from "../../src/ink/sync/annotations";
import { SurfaceInkSync } from "../../src/ink/sync/surface";
import { forgetSeen, rememberSeen, seenObject } from "../../src/ink/objects/seen";
import type { SurfaceItemsPage, SurfaceManifest, SurfaceOperation } from "../../src/reuse/surface";
import type { ConnectionClient, RequestOptions } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseReplica } from "../../src/database/model/replica";
import { device, fakeProjection, follow, generation as sourceGeneration, row, selection } from "../database/fixture";
import { applyChanges, markReset, readFrames, replaceCatalog, withCatalogRead } from "../../src/sync/catalog";
import { fenceReferencedInk, purgeInk, purgeSourceInk } from "../../src/ink/sync/cache";
import { reconcilePendingEdits } from "../../src/policy/pending";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { inkTransports } from "../../src/ink/sync/transport";
import { replicaMigrations } from "../../src/storage/migrations";
import { purgeReplicaDerivedData, type Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { catalog, generation, hash, identity, page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));

const pages = ["file", "notebook", "whiteboard"].map((id) => ({ ...page(id), pageType: id }));
const roots: string[] = [];
const replicas: Replica[] = [];
afterEach(async () => {
  for (const replica of replicas.splice(0)) if (!replica.closeSignal.aborted) await replica.close();
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});

async function setup(driver = nodeSql) {
  const root = await mkdtemp(join(tmpdir(), "ink-lifecycle-"));
  roots.push(root);
  const manager = new ReplicaManager(driver, nodeFiles(root));
  manager.registerUnsentWork(pendingFileInk);
  manager.registerUnsentWork(pendingSurfaceInk);
  const open = async (accountId = identity.accountId) => {
    const replica = await manager.open({ ...identity, accountId });
    replicas.push(replica);
    return replica;
  };
  const replica = await open();
  await catalog(replica, pages);
  return { replica, open, root, manager };
}

const original = Buffer.from("original pdf");
function engines(replica: Replica, writes?: ReturnType<typeof inkTransports>) {
  const file = { id: "original", sha256: hash(original) };
  const epoch = { incarnation: generation, generation: 1 };
  const annotations = {
    incarnation: async () => generation,
    read: vi.fn(async (): Promise<AnnotationReadPage> => ({
      status: "page",
      incarnation: generation,
      file,
      mode: "full",
      cursor: "1",
      next: null,
      deleted: [],
      annotations: [{ id: "remote", kind: "ink", rev: 1, color: "blue", anchor: { pages: [{ page: 1 }], strokes: [] }, page: 1 }],
    })),
    write: vi.fn(
      writes?.annotations.write ??
        (async (): Promise<AnnotationOutcome[]> => {
          throw new Error("offline");
        }),
    ),
  };
  const surfaces = {
    manifest: vi.fn(async (pageId: string) => ({
      notModified: false as const,
      etag: "v1",
      manifest: {
        pageId,
        pageType: pageId,
        epoch,
        seq: 1,
        lowWater: 0,
        limits: { opsPerRequest: 1 },
        actions: { edit: true },
        scopes: [{ id: "scope", kind: pageId === "notebook" ? "sheet" : "board", order: "a0", itemSeq: 1, deletedAt: null }],
      } as unknown as SurfaceManifest,
    })),
    items: vi.fn(
      async (): Promise<SurfaceItemsPage> =>
        ({
          scopeId: "scope",
          epoch,
          mode: "full",
          next: null,
          cursor: 1,
          deleted: [],
          items: [{ id: "remote", scopeId: "scope", type: "stroke", order: "a0", rev: 1, payload: { data: "TkkBQAABKAABAAAA" } }],
        }) as unknown as SurfaceItemsPage,
    ),
    ops: vi.fn(
      writes?.surfaces.ops ??
        (async () => {
          throw new Error("offline");
        }),
    ),
  };
  const pdf = new FileInkSync(replica, "file", annotations);
  const book = new SurfaceInkSync(replica, "notebook", surfaces);
  const board = new SurfaceInkSync(replica, "whiteboard", surfaces);
  const all = [pdf, book, board];
  return {
    pdf,
    book,
    board,
    all,
    annotations,
    surfaces,
    file,
    epoch,
    sync: () => Promise.all(all.map((engine) => engine.sync())),
    load: () => Promise.all(all.map((engine) => engine.load())),
  };
}

function expectHidden(e: ReturnType<typeof engines>) {
  expect.soft(e.pdf.getSnapshot().file).toBeNull();
  for (const engine of e.all) expect.soft(engine.view()).toHaveLength(0);
  for (const engine of [e.book, e.board]) {
    expect.soft(engine.getSnapshot().manifest).toBeNull();
    expect.soft(engine.scopes()).toHaveLength(0);
  }
}

it("revokes PDF, Notebook and Whiteboard caches for mounted readers, new readers and offline restart", async () => {
  const { replica, open } = await setup();
  const e = engines(replica);
  await e.sync();
  for (const engine of e.all) expect(engine.view()).toHaveLength(1);
  await catalog(replica, []);
  expectHidden(e);
  const fresh = engines(replica);
  await fresh.load();
  expectHidden(fresh);
  await replica.close();
  const restarted = engines(await open());
  await restarted.load();
  expectHidden(restarted);
});

it("forgets the notes and shapes a page's engine saw when that engine is retired, and only that page's", async () => {
  forgetSeen();
  const { replica } = await setup();
  const e = engines(replica);
  const note = { id: "note", scopeId: "scope", type: "sticky", order: "a1", rev: 1, payload: { rect: [0, 0, 220, 220], text: "Theirs", color: "yellow" } };
  e.surfaces.items.mockImplementation(
    async () =>
      ({ scopeId: "scope", epoch: e.epoch, mode: "full", next: null, cursor: 1, deleted: [], items: [note] }) as unknown as SurfaceItemsPage,
  );
  await e.board.sync();
  expect(seenObject("whiteboard", "note")?.payload).toEqual(note.payload);
  rememberSeen("elsewhere", { ...note, id: "kept" } as Parameters<typeof rememberSeen>[1]);
  // Access ended (as on sign-out or an account switch, which retire every engine): nothing it saw may name or place
  // another account's refused change on this iPad.
  await catalog(replica, []);
  expect(e.board.access.retired).toBe(true);
  expect(seenObject("whiteboard", "note")).toBeUndefined();
  expect(seenObject("elsewhere", "kept")).toBeDefined();
  forgetSeen();
});

const tables = ["file_ink_reads", "file_ink_annotations", "surface_ink_heads", "surface_ink_items", "surface_ink_cursors"];
const confirmed = (replica: Replica) => replica.read(tables.map((name) => "SELECT page_id FROM " + name).join(" UNION ALL "));
const journals = (replica: Replica) =>
  Promise.all(["file_ink_commands", "surface_ink_ops"].map((name) => replica.read("SELECT * FROM " + name + " ORDER BY sequence")));

type InkBody = { commands: Parameters<AnnotationTransport["write"]>[3] } | { operations: SurfaceOperation[] };

it.each(["scheduled", "offline retry", "late receipt", "recovery before dispatch", "recovery before receipt", "pane close and unpin"] as const)(
  "handles PDF and surface sends at the %s boundary",
  async (boundary) => {
    const { replica } = await setup();
    const resume = Promise.withResolvers<void>();
    const bothWaiting = Promise.withResolvers<void>();
    const retire = !boundary.startsWith("recovery");
    const afterDispatch = boundary === "late receipt" || boundary === "recovery before receipt";
    let waiting = 0;
    const pause = async () => {
      if (++waiting === 2) bothWaiting.resolve();
      await resume.promise;
    };
    let offline = boundary === "offline retry";
    const dispatched = vi.fn((body: InkBody) =>
      "commands" in body
        ? { outcomes: body.commands.map(({ id, annotationId }) => ({ id, annotationId, outcome: "applied", revision: 1, deleted: false })) }
        : { results: body.operations.map(({ opId }) => ({ opId, outcome: "applied", items: [] })) },
    );
    const connection = {
      pinAccount: async () => ({
        async request(path: string, options: RequestOptions) {
          const hold = !offline && !path.includes("/whiteboard/");
          if (hold && boundary === "scheduled") await pause();
          const guard = await options.beforeSend?.();
          if (hold && !afterDispatch && boundary !== "scheduled") await pause();
          const send = async () => {
            if (offline) throw new ConnectionError("offline");
            const data = dispatched(options.body as InkBody);
            if (hold && afterDispatch) await pause();
            return { notModified: false, data };
          };
          return typeof guard === "function" ? guard(send) : send();
        },
      }),
    } as unknown as ConnectionClient;
    const writes = inkTransports(
      connection,
      { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId },
      async () => generation,
    );
    const e = engines(replica, writes);
    await e.sync();
    const release = e.pdf.retainCanvas();
    await e.pdf.commit([{ items: [{ ...e.pdf.view()[0]!, id: "local" }] }]);
    const stroke = { id: "local", payload: { data: "TkkBQAABKAABAAAA" } };
    for (const engine of [e.book, e.board]) await engine.commit("scope", [{ items: [stroke] }]);
    await release();
    if (offline) {
      await expect(e.pdf.sync()).rejects.toThrow("offline");
      await expect(e.book.sync()).rejects.toThrow("offline");
      offline = false;
    }
    const sends = Promise.allSettled([e.pdf.sync(), e.book.sync()]);
    try {
      await bothWaiting.promise;
      await replica.write(function* (tx) {
        yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins VALUES ('page','file',NULL)");
        yield* tx.run({ table: "download_pins" }, "DELETE FROM download_pins");
      });
      await e.board.sync();
      const before = await journals(replica);
      if (boundary === "pane close and unpin") {
        resume.resolve();
        expect((await sends).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
        expect(dispatched).toHaveBeenCalledTimes(3);
        expect(await journals(replica)).toEqual([[], []]);
        expect(await replica.read("SELECT * FROM ink_recovery")).toEqual([]);
        return;
      }
      if (retire) {
        await catalog(replica, [pages[2]!], "2");
        expect(e.pdf.access.retired).toBe(true);
        expect(e.book.access.retired).toBe(true);
      } else {
        // Recovery membership alone must fence both dispatch and receipt application.
        await replica.write(function* (tx) {
          for (const [kind, journal] of [
            ["file", "file_ink_commands"],
            ["surface", "surface_ink_ops"],
          ] as const) {
            yield* tx.run({ table: "ink_recovery" }, "INSERT INTO ink_recovery SELECT ?, sequence, page_id, NULL FROM " + journal, [kind]);
          }
        });
      }
      const recovery = await replica.read("SELECT * FROM ink_recovery ORDER BY kind, sequence");
      expect(recovery).toHaveLength(2);
      resume.resolve();
      expect((await sends).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
      expect(dispatched).toHaveBeenCalledTimes(afterDispatch ? 3 : 1);
      expect(await journals(replica)).toEqual(before);
      expect(await replica.read("SELECT * FROM ink_recovery ORDER BY kind, sequence")).toEqual(recovery);
      if (retire) {
        await catalog(replica, pages, "3");
        await e.sync();
      }
      const fresh = engines(replica, writes);
      await fresh.sync();
      // Publishing catalog frames alone leaves retired work hidden until access is rechecked.
      const failed = retire ? 0 : 1;
      expect(fresh.pdf.getSnapshot()).toMatchObject({ pending: 0, failed });
      expect(fresh.book.getSnapshot()).toMatchObject({ pending: 0, failed });
      expect(dispatched).toHaveBeenCalledTimes(afterDispatch ? 3 : 1);
      expect(await journals(replica)).toEqual(before);
      expect(await replica.read("SELECT * FROM ink_recovery ORDER BY kind, sequence")).toEqual(recovery);
    } finally {
      resume.resolve();
      await sends;
    }
  },
);

async function pending(replica: Replica) {
  const e = engines(replica);
  await e.sync();
  const local = { ...e.pdf.view()[0]!, id: "local" };
  await e.pdf.commit([{ items: [local] }]);
  await e.pdf.commit([{ replace: local.id, base: local, items: [] }]);
  for (const engine of [e.book, e.board]) await engine.commit("scope", [{ items: [{ id: "local", payload: { data: "TkkBQAABKAABAAAA" } }] }]);
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "file_ink_commands" },
      "INSERT INTO file_ink_commands(id,page_id,annotation_id,type,state,error,created_at) VALUES ('failed','file','remote','delete','failed','refused',1)",
    );
    yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET state='failed',error='refused' WHERE page_id='whiteboard'");
    yield* tx.run({ table: "surface_ink_ops" }, "UPDATE surface_ink_ops SET frozen=? WHERE page_id='notebook'", [JSON.stringify({ ...e.epoch, baseSeq: 1 })]);
  });
  return e;
}

it("keeps ordinary offline replicas and simultaneous accounts independent, even when IDs match", async () => {
  const { replica, open } = await setup();
  const first = await pending(replica);
  const other = await open("second");
  await catalog(other, pages);
  const second = engines(other);
  await second.sync();
  await replica.close();
  expectHidden(first);
  const restarted = await open();
  const local = engines(restarted);
  await local.load();
  expect(local.pdf.getSnapshot()).toMatchObject({ file: first.file, pending: 2, failed: 1 });
  expect(local.book.view().map((item) => item.id)).toEqual(["remote", "local"]);
  expect(local.board.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  await catalog(restarted, [pages[1]!]);
  expect(local.pdf.view()).toEqual([]);
  expect(local.board.view()).toEqual([]);
  expect(local.book.view()).toHaveLength(2);
  for (const engine of second.all) expect(engine.view()).toHaveLength(1);
});

it("keeps authored commands, dependencies, frozen proofs and failures on revocation without replay on regrant", async () => {
  const { replica, open, manager } = await setup();
  const old = await pending(replica);
  const before = await journals(replica);
  await catalog(replica, []);
  expectHidden(old);
  expect(await confirmed(replica)).toEqual([]);
  expect(await journals(replica)).toEqual(before);
  const proof = await replica.read<{ proof: string }>("SELECT proof FROM ink_recovery WHERE kind='file' ORDER BY sequence");
  expect(JSON.parse(proof[0]!.proof)).toMatchObject({ fileId: old.file.id, sha256: old.file.sha256, incarnation: generation });
  expect(JSON.parse(proof[2]!.proof)).toMatchObject({ observedRevision: 1 });
  await replica.close();
  const next = await open();
  await catalog(next, pages);
  const fresh = engines(next);
  fresh.file.id = "new";
  fresh.file.sha256 = "b".repeat(64);
  fresh.epoch.generation++;
  await fresh.load();
  expectHidden(fresh);
  await fresh.sync();
  expect(fresh.pdf.getSnapshot().file).toEqual(fresh.file);
  for (const engine of fresh.all) expect(engine.view().map((item) => item.id)).toEqual(["remote"]);
  expect(fresh.annotations.write).not.toHaveBeenCalled();
  expect(fresh.surfaces.ops).not.toHaveBeenCalled();
  expect(await journals(next)).toEqual(before);
  expect(await manager.hasOtherUnsentWork(next)).toBe(true);
});

it.each(["catalog", "database"])("shows a page listed by the %s without the ink locked there, read-only, and sends that ink once when it may be edited again", async (source) => {
  const { replica, open } = await setup();
  const listed = (role: "editor" | "viewer") =>
    source === "catalog"
      ? pages.map((p) => ({ ...p, role }))
      : [{ ...db, role }, ...pages.map((p) => ({ ...p, role, kind: "row" as const, parentId: db.id }))];
  await catalog(replica, listed("editor"));
  const old = await pending(replica);
  const before = await journals(replica);
  await catalog(replica, listed("viewer"), "2");
  for (const engine of old.all) expect(engine.access.retired).toBe(true);
  const expectReadable = (e: ReturnType<typeof engines>) => {
    expect(e.pdf.getSnapshot()).toMatchObject({ file: old.file, pending: 0, failed: 0 });
    for (const engine of e.all) expect(engine.view().map(({ id }) => id)).toEqual(["remote"]);
    for (const engine of [e.book, e.board]) expect(engine.getSnapshot()).toMatchObject({ editable: false, pending: 0, failed: 0 });
  };
  const online = engines(replica);
  await online.load();
  expectReadable(online);
  await online.sync();
  expectReadable(online);
  // Nothing joins the locked ink, and nothing of it is sent.
  await expect(online.pdf.commit([{ items: [{ ...online.pdf.view()[0]!, id: "more" }] }])).rejects.toThrow("unavailable");
  await expect(online.book.commit("scope", [{ items: [{ id: "more", payload: { data: "TkkBQAABKAABAAAA" } }] }])).rejects.toThrow();
  expect(online.annotations.write).not.toHaveBeenCalled();
  expect(online.surfaces.ops).not.toHaveBeenCalled();
  expect(await journals(replica)).toEqual(before);

  await replica.close();
  const reopened = await open();
  const offline = engines(reopened);
  await offline.load();
  expectReadable(offline);

  await catalog(reopened, listed("editor"), "3");
  await reopened.write((tx) => reconcilePendingEdits(tx, reopened, "session", true));
  expect(offline.pdf.access.retired).toBe(true);
  const again = engines(reopened);
  await again.load();
  expect(again.pdf.getSnapshot()).toMatchObject({ pending: 2, failed: 1 });
  expect(again.book.view().map(({ id }) => id)).toEqual(["remote", "local"]);
  await again.book.sync().catch(() => undefined);
  expect(again.surfaces.ops).toHaveBeenCalledTimes(1);

  await catalog(reopened, [], "4");
  expectHidden(again);
  const lost = engines(reopened);
  await lost.load();
  expectHidden(lost);
});

it.each(["catalog", "projection"])("detaches a changed PDF hash or surface epoch before sending queued edits through a %s grant", async (mode) => {
  const { replica } = await setup();
  if (mode === "projection") await catalog(replica, [db, ...pages.map((p) => ({ ...p, kind: "row" as const, parentId: db.id }))]);
  let e = await pending(replica);
  const before = await journals(replica);
  if (mode === "projection") {
    await catalog(replica, [db], "2");
    expectHidden(e);
    await project(replica, ...pages.map((p) => p.id));
    e = engines(replica);
    await e.load();
  }
  e.annotations.read.mockResolvedValueOnce({ ...(await e.annotations.read()), file: { ...e.file, sha256: "f".repeat(64) } } as AnnotationReadPage);
  const response = await e.surfaces.manifest("notebook");
  e.surfaces.manifest.mockResolvedValueOnce({ ...response, manifest: { ...response.manifest, epoch: { ...e.epoch, generation: 2 } } });
  await expect(e.pdf.sync()).rejects.toThrow();
  await expect(e.book.sync()).rejects.toThrow();
  expect(e.pdf.getSnapshot().file).toBeNull();
  expect(e.book.scopes()).toEqual([]);
  expect(e.annotations.write).not.toHaveBeenCalled();
  expect(e.surfaces.ops).not.toHaveBeenCalled();
  expect(await journals(replica)).toEqual(before);
});

it("rejects late read, path and send completions even across revoke and immediate same-ID regrant", async () => {
  const { replica } = await setup();
  const e = await pending(replica);
  const wait = Promise.withResolvers<void>();
  const stage = await replica.createStaging();
  await replica.appendStaging(stage, original);
  await replica.publishBlob(stage, { hash: hash(original), size: original.length, owner: "independent" });
  const verified = await replica.originalPath(hash(original));
  expect(verified).toBeTruthy();
  expect(await e.pdf.localPath(e.pdf.getSnapshot().file!, async () => verified)).toBe(verified);
  expect(await e.pdf.localPath(e.pdf.getSnapshot().file!, async () => "different-account")).toBeNull();
  const path = e.pdf.localPath(e.pdf.getSnapshot().file!, async () => {
    await wait.promise;
    return verified;
  });
  const reply = await e.annotations.read();
  const items = await e.surfaces.items();
  const writing = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const [{ id }] = await replica.read<{ id: string }>("SELECT id FROM file_ink_commands ORDER BY sequence LIMIT 1");
  e.annotations.write.mockImplementationOnce(async () => {
    writing.resolve();
    await wait.promise;
    return [{ id, outcome: "applied", annotationId: "local", revision: 1, deleted: false }];
  });
  const updated = await e.surfaces.manifest("notebook");
  updated.manifest.seq++;
  updated.manifest.scopes[0]!.itemSeq++;
  e.surfaces.manifest.mockResolvedValueOnce(updated);
  e.surfaces.items.mockImplementationOnce(async () => {
    reading.resolve();
    await wait.promise;
    return items;
  });
  const onRead = engines(replica);
  const late = Promise.withResolvers<void>();
  onRead.annotations.read.mockImplementationOnce(async () => {
    late.resolve();
    await wait.promise;
    return reply;
  });
  const pulls = Promise.allSettled([e.pdf.sync(), onRead.pdf.pull(), e.book.pull(true)]);
  await Promise.all([writing.promise, late.promise, reading.promise]);
  await catalog(replica, []);
  await catalog(replica, pages);
  wait.resolve();
  expect((await pulls).every(({ status }) => status === "rejected")).toBe(true);
  expect(await replica.originalPath(hash(original))).toBe(verified);
  expect(await path).toBeNull();
  expectHidden(e);
  expectHidden(onRead);
  expect(await confirmed(replica)).toEqual([]);
  expect(await replica.read("SELECT 1 FROM file_ink_commands")).toHaveLength(3);
});

it("rolls back both detachment and invalidation on cancellation", async () => {
  const { replica } = await setup();
  const e = await pending(replica);
  const before = await journals(replica);
  const read = e.pdf.getSnapshot();
  await expect(
    replica.write(function* (tx) {
      yield* purgeInk(tx);
      throw new Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  expect(e.pdf.getSnapshot()).toBe(read);
  expect(await journals(replica)).toEqual(before);
  expect(await replica.read("SELECT * FROM ink_recovery")).toEqual([]);
  expect(await confirmed(replica)).toHaveLength(8);
});

it.each(["generation_changed", "terminal", "restore"])("clears every confirmed table on %s and preserves pending and failed work", async (mode) => {
  const { replica, open, root, manager } = await setup();
  const e = await pending(replica);
  const before = await journals(replica);
  let current = replica;
  if (mode === "restore") {
    await replica.close();
    await writeFile(join(root, "install-id"), "d".repeat(32));
    current = await open();
    expect(current.restoredFromBackup).toBe(true);
    expect(await confirmed(current)).toEqual([]);
    const locked = engines(current);
    await locked.sync();
    expectHidden(locked);
    expect(locked.annotations.read).not.toHaveBeenCalled();
    await catalog(current, pages);
    await current.acknowledgeRestore();
  } else if (mode === "terminal") {
    await replica.write(purgeReplicaDerivedData);
  } else await replica.write((tx) => markReset(tx, mode));
  expectHidden(e);
  expect(await confirmed(current)).toEqual([]);
  expect(await journals(current)).toEqual(before);
  await current.write(function* (tx) {
    for (const table of ["file_ink_commands", "surface_ink_ops"]) yield* tx.run({ table }, "DELETE FROM " + table + " WHERE state='queued'");
  });
  expect(await manager.hasOtherUnsentWork(current, "Surface")).toBe(true);
  expect(await manager.hasOtherUnsentWork(current, "Annotations")).toBe(true);
});

const db = { ...page("db"), kind: "database" as const };
async function project(replica: Replica, ...rowIds: string[]) {
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "database_selections", key: "source" },
      "INSERT INTO database_selections(key, database_id, session, generation, state) VALUES ('source', 'db', 'session', ?, '{}')",
      [generation],
    );
    for (const id of rowIds)
      yield* tx.run(
        { table: "database_frames", key: "source" },
        "INSERT INTO database_frames(selection,key,kind,subject,source,body,bytes) VALUES ('source',?,'row',?,'db',?,1)",
        [id, id, JSON.stringify({ row: { id, pageType: id } })],
      );
  });
}

it("fences an in-flight initial projection at catalog omission and waits for a verified replacement", async () => {
  const { replica } = await setup();
  const database = { ...db, id: selection.databaseId };
  await catalog(replica, [database, ...pages.map((p) => ({ ...p, kind: "row" as const, parentId: database.id }))]);
  const old = await pending(replica);
  const before = await journals(replica);
  const schema = { type: "schema" as const, ...selection, properties: [], role: "full" as const };
  const frames = pages.map(({ id }, index) => {
    const frame = row(id, pages[index - 1]?.id ?? null, {});
    frame.row.pageType = id;
    return frame;
  });
  const projection = fakeProjection([schema, ...frames]);
  projection.generation(generation);
  const source = new DatabaseReplica(replica, { ...projection.transport, session: async () => "session" });
  await source.follow(selection);
  projection.fault(async () => catalog(replica, [database], "2"));
  expect(await source.refresh(selection)).toBe("superseded");
  expectHidden(old);
  const waiting = engines(replica);
  await waiting.sync();
  expectHidden(waiting);
  expect(waiting.surfaces.manifest).not.toHaveBeenCalled();
  expect(waiting.annotations.read).not.toHaveBeenCalled();
  expect(await journals(replica)).toEqual(before);
  expect(await replica.read("SELECT * FROM ink_recovery")).toEqual([]);

  projection.fault();
  expect(await source.refresh(selection)).toBe("current");
  const resumed = engines(replica);
  await resumed.load();
  expect(resumed.book.view().map((item) => item.id)).toEqual(["remote", "local"]);
  expect(resumed.pdf.getSnapshot()).toMatchObject({ file: old.file, pending: 2, failed: 1 });
  expect(resumed.board.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  await replica.write((tx) => markReset(tx, "grants_changed"));
  expectHidden(resumed);
  expect(await replica.read("SELECT * FROM ink_recovery")).toEqual([]);
  await catalog(replica, [database], "3");
  projection.snapshot(database.id, [schema, frames[0]!]);
  expect(await source.refresh(selection)).toBe("current");
  expect(await confirmed(replica)).toEqual([{ page_id: "file" }, { page_id: "file" }]);
  expect(await replica.read("SELECT page_id FROM ink_recovery ORDER BY page_id")).toEqual([{ page_id: "notebook" }, { page_id: "whiteboard" }]);
  expect(await journals(replica)).toEqual(before);
});

it("distinguishes projection trimming, omission, independent grants, and authoritative database loss", async () => {
  const { replica } = await setup();
  const frames = [db, { ...pages[2]!, kind: "row" as const, parentId: "db" }];
  await catalog(replica, frames);
  await project(replica, "file", "notebook", "whiteboard");
  const e = engines(replica);
  await e.sync();
  await catalog(replica, frames);
  for (const engine of e.all) expect(engine.view()).toHaveLength(1);
  await replica.write((tx) => tx.run({ table: "database_selections", key: JSON.stringify(["unavailable", "source"]) }, "DELETE FROM database_selections"));
  expect(e.book.view()).toEqual([]);
  expect(e.pdf.getSnapshot().file).toBeNull();
  expect(e.board.view()).toHaveLength(1);
  expect(await confirmed(replica)).toHaveLength(8);
  const trimmed = engines(replica);
  await trimmed.load();
  expect(trimmed.book.view()).toEqual([]);
  await project(replica, "file", "notebook", "whiteboard");
  const restored = engines(replica);
  await restored.load();
  for (const engine of restored.all) expect(engine.view()).toHaveLength(1);
  await catalog(replica, frames.slice(1));
  expect(restored.pdf.getSnapshot().file).toBeNull();
  expect(restored.book.view()).toEqual([]);
  expect(restored.board.view()).toHaveLength(1);
  expect(await confirmed(replica)).toEqual(Array(3).fill({ page_id: "whiteboard" }));
});

it("only trusts current source rows, and clears removed rows after a complete source refresh", async () => {
  const { replica } = await setup();
  await catalog(replica, [db]);
  await project(replica, "file", "notebook");
  const e = engines(replica);
  await e.sync();
  await replica.write(function* (tx) {
    yield* tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE subject='file'");
    yield* purgeSourceInk(tx, "db", "source");
  });
  expect(e.pdf.getSnapshot().file).toBeNull();
  expect(e.book.view()).toHaveLength(1);
  for (const mutation of [
    "session='old'",
    "session='session', generation='old'",
    "generation='" + generation + "', owner_page='linked'",
    "owner_page=NULL, row_scope='notebook'",
  ]) {
    await replica.write((tx) => tx.run({ table: "database_selections" }, "UPDATE database_selections SET " + mutation));
    const stale = engines(replica);
    await stale.sync();
    expectHidden(stale);
    expect(stale.surfaces.manifest).not.toHaveBeenCalled();
  }
});

it("does not detach a stroke for a different source's row denial or an obsolete session's denial", async () => {
  const { replica } = await setup();
  await catalog(replica, [db, { ...db, id: "other" }]);
  await project(replica, "file", "notebook", "whiteboard");
  await pending(replica);
  const before = await journals(replica);
  for (const [session, target] of [
    ["session", { databaseId: "other", rowId: "notebook" }],
    ["obsolete", { databaseId: "db" }],
  ] as const) {
    const source = new DatabaseReplica(replica, {
      session: async () => session,
      page: async () => {
        throw new ConnectionError("api_error", { status: 404 });
      },
    });
    await source.follow(target);
    expect(await source.refresh(target)).toBe("unavailable");
    expect(await replica.read("SELECT * FROM ink_recovery")).toEqual([]);
    expect(await journals(replica)).toEqual(before);
  }
});

it.each([
  ["access_changed", true],
  ["grants_changed", true],
  ["snapshot_unavailable", true],
  ["cursor_pruned", true],
  ["cursor_ahead", true],
  ["change_too_large", true],
  ["catalog_too_large", true],
  ["projection_budget", true],
  ["catalog_snapshot_only", true],
  ["catalog_reset", true],
  ["catalog_changes_reset", true],
  ["generation_changed", false],
  ["incarnation_changed", false],
  ["mobile_generation_changed", false],
  ["commands_reset", false],
] as const)("scopes source denials to the current catalog incarnation during %s", async (reason, sameGeneration) => {
  const { replica } = await setup();
  const row = { ...pages[0]!, kind: "row" as const, parentId: db.id };
  await catalog(replica, [db, row, { type: "favorite", pageId: row.id, order: 0 }]);
  await replica.write((tx) => markReset(tx, reason));
  const target = { databaseId: db.id };
  for (const session of ["obsolete", "session"]) {
    const source = new DatabaseReplica(replica, {
      session: async () => session,
      page: async () => {
        throw new ConnectionError("api_error", { status: 404 });
      },
    });
    await source.follow(target);
    expect(await source.refresh(target)).toBe("unavailable");
    const fenced = await replica.read("SELECT page_id FROM ink_sources");
    expect(fenced).toEqual(sameGeneration && session === "session" ? [{ page_id: row.id }] : []);
  }
});

it("keeps a catalog row bound to its original database while access is unresolved", async () => {
  const { replica } = await setup();
  const other = { ...db, id: "other" };
  await catalog(replica, [db, other, ...pages.map((p) => ({ ...p, kind: "row" as const, parentId: db.id }))]);
  const old = await pending(replica);
  const before = await journals(replica);
  await catalog(replica, [db, other], "2");
  expectHidden(old);
  await project(replica, ...pages.map((p) => p.id));
  await replica.write(function* (tx) {
    yield* tx.run({ table: "database_selections" }, "UPDATE database_selections SET database_id = 'other'");
    yield* tx.run({ table: "database_frames" }, "UPDATE database_frames SET source = 'other'");
  });
  const wrong = engines(replica);
  await wrong.sync();
  expectHidden(wrong);
  expect(wrong.surfaces.manifest).not.toHaveBeenCalled();
  expect(wrong.annotations.read).not.toHaveBeenCalled();
  await replica.write(function* (tx) {
    yield* tx.run({ table: "database_selections" }, "UPDATE database_selections SET database_id = 'db'");
    yield* tx.run({ table: "database_frames" }, "UPDATE database_frames SET source = 'db', body = json_set(body, '$.row.id', 'different')");
  });
  const mismatch = engines(replica);
  await mismatch.sync();
  expectHidden(mismatch);
  expect(mismatch.surfaces.manifest).not.toHaveBeenCalled();
  expect(mismatch.annotations.read).not.toHaveBeenCalled();
  expect(await replica.read("SELECT * FROM ink_recovery")).toEqual([]);
  await catalog(replica, [other], "3");
  expect(await confirmed(replica)).toEqual([]);
  expect(await journals(replica)).toEqual(before);
  expect(await replica.read("SELECT * FROM ink_recovery")).toHaveLength(5);
});

it("keeps local ink through pin removal, temporary offline/426 failures, and non-authoritative refresh", async () => {
  const { replica } = await setup();
  const e = engines(replica);
  await e.sync();
  await replica.write(function* (tx) {
    yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins VALUES ('page','file',NULL)");
    yield* tx.run({ table: "download_pins" }, "DELETE FROM download_pins");
  });
  e.annotations.read.mockRejectedValueOnce(Object.assign(new Error("upgrade required"), { status: 426 }));
  e.surfaces.manifest.mockRejectedValueOnce(new Error("offline"));
  await expect(e.pdf.sync()).rejects.toThrow("upgrade required");
  await expect(e.board.sync()).rejects.toThrow("offline");
  await replica.write((tx) => markReset(tx, "access_changed"));
  const fresh = engines(replica);
  await fresh.load();
  for (const engine of [...fresh.all, ...e.all]) expect(engine.view()).toHaveLength(1);
});

it("keeps authorized work until the original changes and detaches orphaned journals on upgrade", async () => {
  const root = await mkdtemp(join(tmpdir(), "ink-upgrade-"));
  roots.push(root);
  const files = nodeFiles(root);
  const old = await new ReplicaManager(
    nodeSql,
    files,
    replicaMigrations.slice(
      0,
      replicaMigrations.findIndex((m) => m.id === 3),
    ),
  ).open(identity);
  replicas.push(old);
  await catalog(old, [pages[0]!]);
  await old.write(function* (tx) {
    yield* tx.run({ table: "file_ink_reads" }, "INSERT INTO file_ink_reads VALUES ('file',?,NULL,'old',?)", [generation, "a".repeat(64)]);
    // The annotation the queued delete removes, confirmed at revision 1, which the update makes the delete's base.
    yield* tx.run({ table: "file_ink_annotations" }, "INSERT INTO file_ink_annotations VALUES ('file','id',1,?)", [
      JSON.stringify({ id: "id", kind: "ink", color: "blue", anchor: { v: 1, pages: [{ page: 1 }], strokes: [] }, rev: 1, page: 1 }),
    ]);
    yield* tx.run(
      { table: "file_ink_commands" },
      "INSERT INTO file_ink_commands(id,page_id,annotation_id,type,created_at) VALUES ('legacy','file','id','delete',1)",
    );
    yield* tx.run({ table: "surface_ink_heads" }, "INSERT INTO surface_ink_heads VALUES ('notebook',?,NULL)", [
      JSON.stringify({ epoch: { incarnation: generation, generation: 1 } }),
    ]);
    yield* tx.run(
      { table: "surface_ink_ops" },
      "INSERT INTO surface_ink_ops(op_id,page_id,mutations,state,error,created_at) VALUES ('legacy','notebook','[]','failed','refused',1)",
    );
  });
  const before = await journals(old);
  await old.close();
  const upgraded = await new ReplicaManager(nodeSql, files).open(identity);
  replicas.push(upgraded);
  // The update adds a base revision and a chain to PDF commands (replica migration 1401); the rest is unchanged.
  const legacy = async (replica: Replica) => {
    const [commands, ops] = await journals(replica);
    return [commands!.map(({ base_rev: _base, after: _after, ...row }) => row), ops];
  };
  expect(await legacy(upgraded)).toEqual(before);
  expect(await upgraded.read("SELECT base_rev, after FROM file_ink_commands")).toEqual([{ base_rev: 1, after: null }]);
  expect(await confirmed(upgraded)).toEqual([{ page_id: "file" }, { page_id: "file" }]);
  const e = engines(upgraded);
  await e.load();
  expect(await upgraded.read("SELECT kind FROM ink_recovery")).toEqual([{ kind: "surface" }]);
  expect(e.pdf.getSnapshot()).toMatchObject({ file: { id: "old" }, failed: 0, pending: 1 });
  await expect(e.pdf.sync()).rejects.toThrow();
  expect(await upgraded.read("SELECT kind FROM ink_recovery ORDER BY kind")).toEqual([{ kind: "file" }, { kind: "surface" }]);
  const replacement = engines(upgraded);
  await replacement.sync();
  expect(replacement.annotations.write).not.toHaveBeenCalled();
  expect(e.annotations.write).not.toHaveBeenCalled();
  expect(await legacy(upgraded)).toEqual(before);
});

it("retains a source row receiving an independent grant in the same catalog replacement", async () => {
  const { replica } = await setup();
  await catalog(replica, [db]);
  await project(replica, "file");
  const e = engines(replica);
  await e.pdf.sync();
  const frames = (await replica.readSnapshot(readFrames)).filter((frame) => frame.type === "sidebar");
  const entries = [...frames, { ...pages[0]!, kind: "row" as const, parentId: "db" }];
  const watermark = { incarnation: generation, seq: "2", frameCount: entries.length, proof: "x".repeat(43) };
  await withCatalogRead(replica, (read) => replaceCatalog(replica, "session", watermark, entries, 0, false, read));
  const fresh = engines(replica);
  await fresh.load();
  expect(fresh.pdf.getSnapshot().file).toEqual(e.file);
  expect(fresh.pdf.view()).toHaveLength(1);
});

it("cannot use an in-flight catalog addition to start new requests for purged source ink", async () => {
  const { replica } = await setup();
  await catalog(replica, [db]);
  await project(replica, "file");
  const e = engines(replica);
  await e.pdf.sync();
  const frames = await replica.readSnapshot(readFrames);
  const added = { ...pages[0]!, kind: "row" as const, parentId: db.id };
  const watermark = { incarnation: generation, seq: "2", frameCount: frames.length + 1, proof: "x".repeat(43) };
  await withCatalogRead(replica, async (read) => {
    await replica.write(function* (tx) {
      yield* tx.run({ table: "database_frames" }, "DELETE FROM database_frames");
      yield* purgeSourceInk(tx, db.id);
    });
    await expect(replaceCatalog(replica, "session", watermark, [...frames, added], 0, false, read)).rejects.toMatchObject({ code: "cancelled" });
  });
  const fresh = engines(replica);
  await fresh.pdf.sync();
  expect(fresh.annotations.read).not.toHaveBeenCalled();
  expectHidden(fresh);
});

it("orders catalog evidence against committed denials, including a denial queued ahead of publication", async () => {
  const { replica } = await setup();
  const row = { ...pages[0]!, kind: "row" as const, parentId: db.id };
  await catalog(replica, [db, row, { type: "favorite", pageId: row.id, order: 0 }]);
  const e = engines(replica);
  await e.pdf.sync();
  const frames = await replica.readSnapshot(readFrames);
  const watermark = { incarnation: generation, seq: "2", frameCount: frames.length, proof: "x".repeat(43) };
  const denial = () => replica.write((tx) => fenceReferencedInk(tx, db.id));
  await denial();
  await withCatalogRead(replica, async (read) => {
    await Promise.all([denial(), replaceCatalog(replica, "session", watermark, frames, 0, false, read)]);
  });
  // Replaying the same cached frames without a request is not grant evidence.
  await replaceCatalog(replica, "session", watermark, frames, 0);
  const hidden = engines(replica);
  await hidden.load();
  expectHidden(hidden);
  await withCatalogRead(replica, async (read) => {
    await expect(
      replica.write(function* (tx) {
        yield* fenceReferencedInk(tx, db.id);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    await replaceCatalog(replica, "session", watermark, frames, 0, false, read);
  });
  const restored = engines(replica);
  await restored.load();
  expect(restored.pdf.getSnapshot().file).toEqual(e.file);
});

it.each(["snapshot", "delta"])("rejects a late %s after another catalog has removed the grant", async (late) => {
  const { replica } = await setup();
  const row = { ...pages[0]!, kind: "row" as const, parentId: db.id };
  await catalog(replica, [db, row, { type: "favorite", pageId: row.id, order: 0 }]);
  const e = engines(replica);
  await e.pdf.sync();
  const frames = await replica.readSnapshot(readFrames);
  const watermark = { incarnation: generation, seq: "2", frameCount: frames.length, proof: "x".repeat(43) };
  await withCatalogRead(replica, async (read) => {
    await replica.write((tx) => fenceReferencedInk(tx, db.id));
    await catalog(replica, [], "3");
    const cursor = { stream: "catalog" as const, generation, position: "old" };
    const request =
      late === "snapshot"
        ? replaceCatalog(replica, "session", watermark, frames, 0, false, read)
        : applyChanges(replica, "session", frames, { cursor, watermark, changes: [{ type: "upsert", entry: row }] }, 0, read);
    await expect(request).rejects.toMatchObject({ code: "cancelled" });
  });
  const fresh = engines(replica);
  await fresh.sync();
  expectHidden(fresh);
  expect(fresh.annotations.read).not.toHaveBeenCalled();
});

it("retires the exact runtime account before storage teardown and reopens against the new replica", async () => {
  const { replica, open } = await setup();
  const second = await open("second");
  await catalog(second, pages);
  await engines(replica).sync();
  await engines(second).sync();
  const user = { issuer: identity.canonicalOrigin, instanceId: identity.instanceId, userId: identity.accountId };
  const other = { ...user, userId: "second" };
  const accounts = [
    { identity: user, state: "online" },
    { identity: other, state: "online" },
  ];
  const callbacks = new Set<() => void>();
  const notify = () => callbacks.forEach((callback) => callback());
  vi.doMock("react-native", () => ({ AppState: { currentState: "active" } }));
  vi.doMock("../../src/storage/expo", () => ({ replicaStorage: { registerUnsentWork: vi.fn(), open: ({ accountId }: typeof identity) => open(accountId) } }));
  vi.doMock("../../src/connection/runtime", () => ({
    connection: {
      getSnapshot: () => ({ accounts }),
      subscribe: (cb: () => void) => {
        callbacks.add(cb);
        return () => callbacks.delete(cb);
      },
    },
  }));
  vi.doMock("../../src/sync/native", () => ({ openAccountSync: async () => ({ subscribe: () => () => {}, personalDataAvailable: () => true }) }));
  const { fileInkSync, surfaceSync } = await import("../../src/ink/sync/runtime");
  const a = await fileInkSync(user, "file");
  const board = await surfaceSync(user, "whiteboard");
  const b = await fileInkSync(other, "file");
  await Promise.all([a.load(), b.load(), board.load()]);
  expect(a.view()).toHaveLength(1);
  accounts[0]!.state = "upgrade_required";
  notify();
  expect(await fileInkSync(user, "file")).toBe(a);
  expect(a.view()).toHaveLength(1);
  accounts[0]!.state = "signed_out";
  notify();
  expect(a.getSnapshot().file).toBeNull();
  expect(board.view()).toEqual([]);
  expect(b.view()).toHaveLength(1);
  await expect(fileInkSync(user, "file")).rejects.toThrow();
  await replica.close();
  accounts[0]!.state = "online";
  const fresh = await fileInkSync(user, "file");
  expect(fresh).not.toBe(a);
  await fresh.load();
  expect(fresh.view()).toHaveLength(1);
  expect(a.view()).toEqual([]);
});

it("cancels a cache write at the last guarded commit when its account retires", async () => {
  const root = await mkdtemp(join(tmpdir(), "ink-commit-"));
  roots.push(root);
  const cancel = vi.fn<() => void>();
  const manager = new ReplicaManager(
    {
      ...nodeSql,
      async open(directory) {
        const connection = await nodeSql.open(directory);
        return {
          ...connection,
          commitGuarded(check) {
            cancel();
            return connection.commitGuarded(check);
          },
        };
      },
    },
    nodeFiles(root),
  );
  const replica = await manager.open(identity);
  replicas.push(replica);
  await catalog(replica, pages);
  const e = engines(replica);
  cancel.mockImplementation(e.pdf.access.retire);
  await expect(e.pdf.sync()).rejects.toThrow("unavailable");
  expectHidden(e);
  expect(await confirmed(replica)).toEqual([]);
});

it.each(["row", "database"])("cleans projected ink on authoritative %s denial without deleting a separate row grant", async (mode) => {
  const grant = { ...page("separate"), pageType: "file", kind: "row" as const, parentId: selection.databaseId };
  const entry = row("slides", null, {});
  entry.row.pageType = "file";
  const server = fakeProjection([{ type: "schema", ...selection, properties: [], role: "full" }, entry]);
  const d = await device(server.transport, nodeSql, { catalog: [{ ...db, id: selection.databaseId }, grant] });
  try {
    await follow(d.model);
    const target = mode === "database" ? selection : { ...selection, rowId: "slides" };
    if (mode === "row") await follow(d.model, target);
    const transport = {
      incarnation: async () => sourceGeneration,
      read: async (): Promise<AnnotationReadPage> => ({
        status: "page",
        incarnation: sourceGeneration,
        file: { id: "original", sha256: hash(original) },
        mode: "full",
        annotations: [],
        deleted: [],
        cursor: "1",
        next: null,
      }),
      write: vi.fn(),
    };
    const source = new FileInkSync(d.replica, "slides", transport);
    const independent = new FileInkSync(d.replica, "separate", transport);
    await source.sync();
    await independent.sync();
    expect(source.getSnapshot().file).toBeTruthy();
    server.fault(() => {
      throw new ConnectionError("api_error", { status: 404 });
    });
    expect(await d.model.refresh(target)).toBe("unavailable");
    expect(source.getSnapshot().file).toBeNull();
    expect(independent.getSnapshot().file).toBeTruthy();
    expect(await confirmed(d.replica)).toEqual([{ page_id: "separate" }]);
  } finally {
    await d.close();
  }
});

it("reports an actual journal rollback and publishes only the successful retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "ink-rollback-"));
  roots.push(root);
  let fail = true;
  const manager = new ReplicaManager(
    {
      ...nodeSql,
      async open(directory) {
        const connection = await nodeSql.open(directory);
        return {
          ...connection,
          async run(sql, args) {
            const result = await connection.run(sql, args);
            if (fail && /^INSERT INTO (file_ink_commands|surface_ink_ops)/.test(sql)) throw new Error("rollback gesture");
            return result;
          },
        };
      },
    },
    nodeFiles(root),
  );
  const replica = await manager.open(identity);
  replicas.push(replica);
  await catalog(replica, pages);
  const { pdf, book } = engines(replica);
  await pdf.sync();
  await book.sync();
  const drawPdf = () => pdf.commit([{ items: [{ ...pdf.view()[0]!, id: "local" }] }]);
  const drawBook = () => book.commit("scope", [{ items: [{ id: "local", payload: { data: "TkkBQAABKAABAAAA" } }] }]);
  for (const draw of [drawPdf, drawBook]) await expect(draw()).rejects.toThrow("rollback gesture");
  expect(await journals(replica)).toEqual([[], []]);
  for (const reader of [pdf, book]) expect(reader.view().map((item) => item.id)).toEqual(["remote"]);
  fail = false;
  await drawPdf();
  await drawBook();
  expect((await journals(replica)).map((rows) => rows.length)).toEqual([1, 1]);
  for (const reader of [pdf, book]) expect(reader.view().map((item) => item.id)).toEqual(["remote", "local"]);
});

it.each(["revocation", "session lock", "revocation and fresh checkpoint"] as const)(
  "keeps admitted gestures durable when %s gets the writer first",
  async (boundary) => {
    const held = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pause = false;
    const { replica, open } = await setup({
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        return {
          ...db,
          async run(sql, args) {
            if (pause && /^(INSERT OR IGNORE INTO ink_recovery|INSERT INTO sync_recovery)/.test(sql)) {
              pause = false;
              held.resolve();
              await resume.promise;
            }
            return db.run(sql, args);
          },
        };
      },
    });
    const e = engines(replica);
    await e.sync();
    const item = { ...e.pdf.view()[0]!, id: "preserved" };
    const file = e.pdf.getSnapshot().file!;
    const manifest = JSON.stringify(e.book.getSnapshot().manifest);
    pause = true;
    const retire = (() => {
      if (boundary === "revocation") return catalog(replica, [], "2");
      if (boundary === "session lock")
        return replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'purge')"));
      // Both operations precede the admitted gestures on the same writer.
      // Their physical target looks the same by the time they can save.
      return replica.write(function* (tx) {
        yield* purgeInk(tx);
        yield* tx.run({ table: "file_ink_reads" }, "INSERT INTO file_ink_reads VALUES ('file',?,'fresh',?,?)", [generation, file.id, file.sha256]);
        yield* tx.run({ table: "surface_ink_heads" }, "INSERT INTO surface_ink_heads VALUES ('notebook',?,NULL)", [manifest]);
      });
    })();
    const writer = vi.spyOn(replica, "write");
    try {
      await held.promise;
      const accepted = Promise.all([
        e.pdf.commit([{ items: [item] }]),
        e.book.commit("scope", [{ items: [{ id: "preserved", payload: { data: "TkkBQAABKAABAAAA" } }] }]),
      ]);
      await vi.waitFor(() => expect(writer).toHaveBeenCalledTimes(2));
      resume.resolve();
      await Promise.all([retire, accepted]);
    } finally {
      resume.resolve();
      writer.mockRestore();
      await retire;
    }
    expectHidden(e);
    await expect(e.pdf.commit([{ items: [{ ...item, id: "after-lock" }] }])).rejects.toThrow("unavailable");
    const authored = await journals(replica);
    expect(authored.map((rows) => rows.length)).toEqual([1, 1]);
    expect(await replica.read("SELECT kind, page_id FROM ink_recovery ORDER BY kind")).toEqual(
      boundary !== "session lock"
        ? [
            { kind: "file", page_id: "file" },
            { kind: "surface", page_id: "notebook" },
          ]
        : [],
    );
    await replica.close();
    const restarted = await open();
    const cold = engines(restarted);
    await cold.load();
    if (boundary === "revocation and fresh checkpoint") {
      expect(cold.pdf.getSnapshot()).toMatchObject({ file, items: [], pending: 0, failed: 1 });
      expect(cold.book.getSnapshot()).toMatchObject({ items: [], pending: 0, failed: 1 });
    } else expectHidden(cold);
    expect(await journals(restarted)).toEqual(authored);
  },
);
