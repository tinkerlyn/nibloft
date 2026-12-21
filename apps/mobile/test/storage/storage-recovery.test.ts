import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, open, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate } from "yjs";
import { abandonBlobUpload, confirmBlobUpload, holdBlob, releaseBlobHold, releaseBlobOwner } from "../../src/storage/base/blobs";
import { putCursor, resetStream } from "../../src/storage/base/cursors";
import { acknowledgeDocumentUpdate, appendDocumentUpdate, compactDocument } from "../../src/storage/base/documents";
import { ReplicaError } from "../../src/storage/errors";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations, type AccountIdentity, type Migration } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "./node-driver";

const identity: AccountIdentity = {
  canonicalOrigin: "https://example.test",
  instanceId: "0123456789abcdef0123456789abcdef",
  accountId: "account-a",
};
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const keyOf = (id: AccountIdentity) => sha(JSON.stringify([id.canonicalOrigin, id.instanceId, id.accountId]));
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-recovery-"));
  roots.push(root);
  return { root, files: nodeFiles(root) };
}
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});
async function code(promise: Promise<unknown>) {
  try {
    await promise;
    return "ok";
  } catch (error) {
    return error instanceof ReplicaError ? error.code : String(error);
  }
}

// A Yjs client edits one shared array; returns the update each edit generates.
function client() {
  const doc = new Doc();
  const updates: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => updates.push(u));
  return {
    doc,
    updates,
    insert(text: string) {
      doc.getArray("a").push([text]);
      return updates[updates.length - 1]!;
    },
  };
}
const items = (doc: Doc) => (doc.getArray("a").toJSON() as string[]).sort();

describe("compaction against arbitrary arrival order (item 5)", () => {
  test("out-of-order, duplicated and interleaved-ack updates never lose an edit", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const a = client();
    const b = client();
    const ua = ["a1", "a2", "a3"].map((t) => a.insert(t));
    applyUpdate(b.doc, ua[0]!);
    const ub = ["b1", "b2"].map((t) => b.insert(t));
    // remote arrival order: b2 (depends on b1, a1), a3, then the rest; duplicates; local rows too.
    const arrivals: [string, Uint8Array, "local" | "remote"][] = [
      ["b2", ub[1]!, "remote"],
      ["a3", ua[2]!, "remote"],
      ["l1", ua[1]!, "local"],
      ["b2-dup", ub[1]!, "remote"],
      ["b1", ub[0]!, "remote"],
      ["a1", ua[0]!, "remote"],
    ];
    const expected = new Doc();
    for (const u of [...ua, ...ub]) applyUpdate(expected, u);
    for (const [i, [op, bytes, origin]] of arrivals.entries()) {
      await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: op, bytes, origin }));
      if (i % 2 === 0) await store.write((tx) => compactDocument(tx, "p"));
      if (op === "l1") await store.write((tx) => acknowledgeDocumentUpdate(tx, "p", "l1"));
    }
    await store.write((tx) => compactDocument(tx, "p"));
    const [snap] = await store.read<{ snapshot: Uint8Array }>("SELECT snapshot FROM document_snapshots WHERE page_id = 'p'");
    const rows = await store.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = 'p'");
    const rebuilt = new Doc();
    applyUpdate(rebuilt, snap!.snapshot);
    for (const r of rows) applyUpdate(rebuilt, r.bytes);
    expect(items(rebuilt)).toEqual(items(expected));
    expect(encodeStateAsUpdate(rebuilt)).toEqual(encodeStateAsUpdate(expected));
    await store.close();
  });

  test("a local update appended while compaction is queued is never dropped and stays replayable", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const a = client();
    const first = a.insert("x");
    const second = a.insert("y");
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "o1", bytes: first, origin: "local" }));
    const jobs = [
      store.write((tx) => compactDocument(tx, "p")),
      store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "o2", bytes: second, origin: "local" })),
      store.write((tx) => acknowledgeDocumentUpdate(tx, "p", "o1")),
      store.write((tx) => compactDocument(tx, "p")),
    ];
    await Promise.all(jobs);
    const left = await store.read("SELECT operation_id, acknowledged FROM document_updates ORDER BY sequence");
    expect(left).toEqual([{ operation_id: "o2", acknowledged: 0 }]);
    await store.close();
  });
});

async function stageOf(store: Awaited<ReturnType<ReplicaManager["open"]>>, bytes: Uint8Array, authored = false) {
  const stage = await store.createStaging({ authored });
  await store.appendStaging(stage, bytes);
  return stage;
}

describe("blob holds and publication", () => {
  test("two pages publish the same hash concurrently while another task collects it", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const bytes = new TextEncoder().encode("shared image");
    const hash = sha(bytes);
    const [s1, s2, s3] = [await stageOf(store, bytes), await stageOf(store, bytes), await stageOf(store, bytes, true)];
    const results = await Promise.allSettled([
      store.publishBlob(s1, { hash, size: bytes.length, owner: "page-1" }),
      store.collectBlob(hash),
      store.publishBlob(s2, { hash, size: bytes.length, owner: "page-2", hold: { kind: "page", id: "2", reason: "offline_pin" } }),
      store.collectBlob(hash),
      store.publishBlob(s3, { hash, size: bytes.length, owner: "page-3", pendingUploadId: "up-3" }),
      store.collectBlob(hash),
    ]);
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    expect(await store.read("SELECT refcount, hold_count FROM replica_blob_status")).toEqual([{ refcount: 3, hold_count: 2 }]);
    expect(await store.originalPath(hash)).not.toBeNull();
    for (const s of [s1, s2, s3]) await expect(store.stagingSize(s)).rejects.toMatchObject({ code: "file-io" });
    expect(await store.read("SELECT * FROM replica_blob_publications")).toEqual([]);
    await store.close();
  });

  test("holder deleted while holding, release of a hold that does not exist, confirm without a hold", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const bytes = new TextEncoder().encode("held");
    const hash = sha(bytes);
    const s = await stageOf(store, bytes, true);
    await store.publishBlob(s, { hash, size: bytes.length, owner: "page", pendingUploadId: "up" });
    // owner removed (page deleted), the offline holder removed, pending upload remains
    await store.write(function* (tx) {
      yield* holdBlob(tx, hash, { kind: "page", id: "p", reason: "offline_pin" });
      yield* releaseBlobHold(tx, hash, { kind: "page", id: "never-held", reason: "recent" });
      yield* releaseBlobOwner(tx, hash, "page");
      yield* releaseBlobOwner(tx, hash, "never-owned");
      yield* releaseBlobHold(tx, hash, { kind: "page", id: "p", reason: "offline_pin" });
    });
    expect(await store.collectBlob(hash)).toBe(false);
    // Wrong upload id / wrong hash cannot release it.
    expect(await code(store.write((tx) => confirmBlobUpload(tx, hash, "other-up", "r")))).not.toBe("ok");
    expect(await code(store.write((tx) => confirmBlobUpload(tx, "0".repeat(64), "up", "r")))).not.toBe("ok");
    expect(await store.collectBlob(hash)).toBe(false);
    // A forged "pending_upload" hold through the public hold API is rejected.
    expect(await code(store.write((tx) => holdBlob(tx, hash, { kind: "upload", id: "x", reason: "pending_upload" } as never)))).not.toBe("ok");
    // After confirmation a republish with the same upload id does not create a new pending hold.
    await store.write((tx) => confirmBlobUpload(tx, hash, "up", "receipt"));
    const s2 = await stageOf(store, bytes, true);
    await store.publishBlob(s2, { hash, size: bytes.length, owner: "page2", pendingUploadId: "up" });
    expect(await store.read("SELECT hold_count FROM replica_blob_status")).toEqual([{ hold_count: 0 }]);
    await store.close();
  });

  test("feature SQL cannot reach holds, owners, receipts or publications", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    for (const table of [
      "replica_blob_holds",
      "replica_blob_owners",
      "replica_blob_upload_receipts",
      "replica_blob_upload_abandonments",
      "replica_blob_publications",
      "replica_blobs",
      "replica_metadata",
      "replica_migrations",
    ]) {
      for (const sql of [
        `DELETE FROM ${table}`,
        `DELETE FROM main.${table}`,
        `DELETE FROM "${table}"`,
        `UPDATE ${table} SET hash = 1`,
        `INSERT OR REPLACE INTO ${table} VALUES (1)`,
      ]) {
        expect(await code(store.write((tx) => tx.run({ table }, sql)))).not.toBe("ok");
        expect(await code(store.write((tx) => tx.run({ table: "x" }, sql)))).not.toBe("ok");
      }
    }
    await store.close();
  });
});

describe("delete races (item 6)", () => {
  test("a write accepted around delete() is either refused-delete or busy, never silently deleted", { timeout: 120_000 }, async () => {
    for (let round = 0; round < 40; round++) {
      const { files } = await fixture();
      const manager = new ReplicaManager(nodeSql, files);
      const store = await manager.open(identity);
      const bytes = new Doc();
      bytes.getArray("a").push(["x"]);
      const update = encodeStateAsUpdate(bytes);
      const delay = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 3)));
      const write = (async () => {
        await delay();
        return code(store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "o", bytes: update, origin: "local" })));
      })();
      const del = (async () => {
        await delay();
        return code(manager.delete(identity));
      })();
      const [w, d] = await Promise.all([write, del]);
      // Silent loss = the write reported success and the delete also succeeded.
      expect(w === "ok" && d === "ok", `round ${round}: write ${w}, delete ${d}`).toBe(false);
      await store.close().catch(() => undefined);
    }
  });
});

describe("real corruption and salvage (item 9)", () => {
  async function seeded(rows: number) {
    const { root, files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const db = join(root, "accounts", keyOf(identity), "replica.sqlite");
    // The empty schema fills the start of the file and grows with every migration. Damage is placed after it, among the edits.
    await (await manager.open(identity)).close();
    const schemaBytes = (await stat(db)).size;
    const store = await manager.open(identity);
    for (let i = 0; i < rows; i++) {
      const d = new Doc();
      d.getArray("a").push([`edit-${i}`, "x".repeat(3000)]);
      await store.write((tx) => appendDocumentUpdate(tx, { pageId: `p${i % 7}`, operationId: `op-${i}`, bytes: encodeStateAsUpdate(d), origin: "local" }));
    }
    await store.close();
    return { root, files, manager, db, schemaBytes, quarantine: join(root, "quarantine", keyOf(identity)) };
  }
  async function smash(path: string, offset: number, length: number) {
    const handle = await open(path, "r+");
    try {
      await handle.write(randomBytes(length), 0, length, offset);
    } finally {
      await handle.close();
    }
  }

  test.each([
    [0.3, 4096],
    [0.5, 4096],
    [0.72, 6144],
  ])("damage at fraction %s (%s bytes) preserves readable edits and quarantined bytes", { timeout: 20_000 }, async (position, length) => {
    const { root, manager, db, quarantine, files, schemaBytes } = await seeded(200);
    const size = (await stat(db)).size;
    await smash(db, schemaBytes + Math.floor((size - schemaBytes) * position), length);
    expect(await code(manager.open(identity))).toBe("corrupt");
    const qdb = join(quarantine, "replica.sqlite");
    const before = sha(await readFile(qdb));
    const salvaged = await manager.salvageQuarantined(identity);
    const after = sha(await readFile(qdb));
    expect(after).toBe(before);
    const oracle = join(root, "row-oracle");
    await files.mkdir(oracle, true);
    await files.copy(qdb, join(oracle, "replica.sqlite"), true);
    const image = await nodeSql.open(oracle);
    const readableEdits = [];
    let unreadableEdits = 0;
    try {
      for (let sequence = 1; sequence <= 200; sequence++) {
        try {
          readableEdits.push(
            ...(await image.all(
              "SELECT page_id, operation_id, sequence, bytes FROM document_updates WHERE sequence = ? AND origin = 'local' AND acknowledged = 0",
              [sequence],
            )),
          );
        } catch (error) {
          expect(String(error)).toMatch(/malformed|corrupt/i);
          unreadableEdits++;
        }
      }
    } finally {
      await image.close();
    }
    expect(readableEdits.length).toBeGreaterThanOrEqual(130);
    expect(readableEdits.length).toBeLessThan(200);
    expect(salvaged.documentUpdates.map((row) => row.sequence)).toEqual(readableEdits.map((row) => row.sequence));
    expect(salvaged.documentUpdates).toEqual(readableEdits);
    expect(salvaged.counts.documentUpdates).toEqual({
      recovered: readableEdits.length,
      unreadable: unreadableEdits,
      exact: false,
    });
    expect(await code(manager.retryQuarantined(identity))).toBe("corrupt");
    expect(await files.exists(quarantine)).toBe(true);
    expect(await code(manager.salvageQuarantined(identity))).toBe("ok");
    // delete without discard stays refused for a replica whose pending work cannot be read
    expect(await code(manager.delete(identity))).toBe("pending-work");
  });

  test("a destroyed header (not a database) quarantines and salvage reports unreadable instead of throwing", async () => {
    const { manager, db, quarantine } = await seeded(5);
    await smash(db, 0, 100);
    expect(await code(manager.open(identity))).toBe("corrupt");
    const salvaged = await manager.salvageQuarantined(identity);
    expect(salvaged.unreadable.length).toBeGreaterThan(0);
    expect(await readFile(join(quarantine, "replica.sqlite"))).toBeDefined();
  });

  test("a truncated database file quarantines", async () => {
    const { manager, db } = await seeded(50);
    const handle = await open(db, "r+");
    await handle.truncate(4096 * 3);
    await handle.close();
    expect(await code(manager.open(identity))).toBe("corrupt");
    const salvaged = await manager.salvageQuarantined(identity);
    expect(salvaged.counts.documentUpdates.exact).toBe(false);
    expect(salvaged.unreadable.length).toBeGreaterThan(0);
  });

  test("a zero-length database with an initialized marker quarantines", async () => {
    const { manager, db } = await seeded(5);
    await writeFile(db, "");
    expect(await code(manager.open(identity))).toBe("corrupt");
  });
});

describe("install marker (item 12)", () => {
  test("a failed restore commit stays locked and only a durable retry notifies subscribers", async () => {
    const { files } = await fixture();
    const original = await new ReplicaManager(nodeSql, files).open(identity);
    await original.close();
    await files.remove((await files.root()) + "/install-id");
    let fail = false;
    const manager = new ReplicaManager(
      {
        ...nodeSql,
        async open(directory) {
          const db = await nodeSql.open(directory);
          return {
            ...db,
            async exec(sql) {
              if (fail && sql === "COMMIT") throw new Error("Injected restore commit failure");
              await db.exec(sql);
            },
          };
        },
      },
      files,
    );
    const replica = await manager.open(identity);
    const reports: boolean[] = [];
    replica.subscribe(() => {
      reports.push(replica.restoredFromBackup);
    });
    try {
      fail = true;
      await expect(replica.acknowledgeRestore()).rejects.toThrow("Injected restore commit failure");
      expect(replica.restoredFromBackup).toBe(true);
      expect(reports).toEqual([]);
      fail = false;
      await replica.acknowledgeRestore();
      expect(reports).toEqual([false]);
    } finally {
      await replica.close();
    }
  });

  test("acknowledging a restore clears its report until another restore", async () => {
    const { root, files } = await fixture();
    const other = { ...identity, accountId: "account-b" };
    const m1 = new ReplicaManager(nodeSql, files);
    const a = await m1.open(identity);
    const b = await m1.open(other);
    expect([a.restoredFromBackup, b.restoredFromBackup]).toEqual([false, false]);
    await a.close();
    await b.close();
    const m2 = new ReplicaManager(nodeSql, files);
    const a2 = await m2.open(identity);
    expect(a2.restoredFromBackup).toBe(false);
    await a2.close();
    // restore to another device: excluded marker missing, DB present
    await files.remove(join(root, "install-id"));
    const m3 = new ReplicaManager(nodeSql, files);
    const [r1, r2] = [await m3.open(identity), await m3.open(other)];
    expect([r1.restoredFromBackup, r2.restoredFromBackup]).toEqual([true, true]);
    await r1.close();
    await r2.close();
    const m4 = new ReplicaManager(nodeSql, files);
    const pending = await m4.open(identity);
    expect(pending.restoredFromBackup).toBe(true);
    await pending.acknowledgeRestore();
    expect(pending.restoredFromBackup).toBe(false);
    await pending.close();
    const acknowledged = await m4.open(identity);
    const otherPending = await m4.open(other);
    expect([acknowledged.restoredFromBackup, otherPending.restoredFromBackup]).toEqual([false, true]);
    await acknowledged.close();
    await otherPending.close();
    await files.remove(join(root, "install-id"));
    const restoredAgain = await m4.open(identity);
    expect(restoredAgain.restoredFromBackup).toBe(true);
    expect(restoredAgain.installMarkerLost).toBe(false);
    await restoredAgain.close();
  });

  test.each([false, true])("a damaged install marker heals and reports lost status (read failure: %s)", async (unreadable) => {
    const { root, files } = await fixture();
    const m = new ReplicaManager(nodeSql, files);
    await (await m.open(identity)).close();
    const path = join(root, "install-id");
    await writeFile(path, "garbage\n");
    const repaired = new ReplicaManager(nodeSql, {
      ...files,
      async readText(target) {
        const value = await files.readText(target);
        if (unreadable && target === path && value === "garbage\n") throw new Error("EACCES: injected failed read of marker");
        return value;
      },
    });
    const old = await repaired.open(identity);
    expect([old.restoredFromBackup, old.installMarkerLost]).toEqual([true, true]);
    await old.close();
    const fresh = await repaired.open({ ...identity, accountId: "fresh" });
    expect([fresh.restoredFromBackup, fresh.installMarkerLost]).toEqual([false, false]);
    await fresh.close();
    const pending = await repaired.open(identity);
    expect(pending.installMarkerLost).toBe(true);
    await pending.acknowledgeRestore();
    await pending.close();
    const reconciled = await repaired.open(identity);
    expect([reconciled.restoredFromBackup, reconciled.installMarkerLost]).toEqual([false, false]);
    await reconciled.close();
  });
});

describe("cursor fence and API shape (items 10, 11)", () => {
  test("advance with unrelated data, reset keeps unsent rows", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const d = new Doc();
    d.getArray("a").push(["x"]);
    const bytes = encodeStateAsUpdate(d);
    await store.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "unsent", bytes, origin: "local" });
      yield* putCursor(tx, { stream: "s", scope: "p", cursor: "c1", position: 1, restoreGeneration: "g1" });
    });
    await store.write(function* (tx) {
      yield* resetStream(tx, { stream: "s", scope: "p", restoreGeneration: "g2" });
    });
    expect(await store.read("SELECT cursor, restore_generation FROM replica_cursors")).toEqual([{ cursor: null, restore_generation: "g2" }]);
    expect(await store.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "unsent" }]);
    // a stale producer from g1 can no longer advance
    expect(
      await code(
        store.write(function* (tx) {
          yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "late", bytes, origin: "remote" });
          yield* putCursor(tx, { stream: "s", scope: "p", cursor: "c2", position: 2, restoreGeneration: "g1" });
        }),
      ),
    ).toBe("cursor");
    await store.close();
  });

  test("CTE with DML is rejected in read() and inside a write, and the writer stays writable", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    expect(await code(store.read("WITH x AS (SELECT 1) DELETE FROM replica_cursors"))).not.toBe("ok");
    expect(
      await code(
        store.write(function* (tx) {
          yield* tx.all("WITH x AS (SELECT 1 AS n) INSERT INTO replica_cursors(stream, scope) SELECT 'a','b' FROM x RETURNING *");
        }),
      ),
    ).not.toBe("ok");
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "after", bytes: Uint8Array.of(1), origin: "local" }));
    expect(await store.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "after" }]);
    await store.close();
  });

  test("sync throw audit: blob and checkpoint APIs reject by promise after close", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    await store.close();
    const stage = "0".repeat(32);
    const hash = "0".repeat(64);
    for (const call of [
      () => store.createStaging(),
      () => store.appendStaging(stage, Uint8Array.of(1)),
      () => store.stagingSize(stage),
      () => store.discardStaging(stage),
      () => store.originalPath(hash),
      () => store.collectBlob(hash),
      () => store.removeCaches(),
      () => store.checkpoint(),
      () => store.readSnapshot((tx) => tx.all("SELECT 1")),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "closed" });
    }
  });
});

describe("authored upload recovery", () => {
  test("only an explicit abandonment dismisses a deleted asset's pending upload", async () => {
    const { files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const store = await manager.open(identity);
    const bytes = Uint8Array.of(12, 21, 33);
    const hash = sha(bytes);
    const pin = { kind: "page", id: "parent", reason: "offline_pin" } as const;
    await store.publishBlob(await stageOf(store, bytes, true), { hash, size: bytes.length, owner: "page", pendingUploadId: "upload", hold: pin });
    await store.write(function* (tx) {
      yield* releaseBlobOwner(tx, hash, "page");
      yield* releaseBlobHold(tx, hash, pin);
    });
    expect(await store.collectBlob(hash)).toBe(false);
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await expect(store.write((tx) => abandonBlobUpload(tx, hash, "another upload", "Content deleted locally"))).rejects.toThrow();
    await expect(store.write((tx) => abandonBlobUpload(tx, hash, "upload", "   "))).rejects.toThrow();
    await store.write((tx) => abandonBlobUpload(tx, hash, "upload", "Content deleted locally"));
    await store.write((tx) => abandonBlobUpload(tx, hash, "upload", "Content deleted locally"));
    await expect(store.write((tx) => confirmBlobUpload(tx, hash, "upload", "receipt"))).rejects.toThrow();
    await store.publishBlob(await stageOf(store, bytes, true), { hash, size: bytes.length, owner: "retry", pendingUploadId: "upload" });
    expect(await store.read("SELECT reason FROM replica_blob_upload_abandonments")).toEqual([{ reason: "Content deleted locally" }]);
    await store.write((tx) => releaseBlobOwner(tx, hash, "retry"));
    expect(await store.collectBlob(hash)).toBe(true);
    await manager.delete(identity);
  });

  test.each([false, true])("verifies authored originals with one provenance source damaged (database: %s)", async (databaseDamaged) => {
    const { root, files } = await fixture();
    let badIntegrity = false;
    const manager = new ReplicaManager(
      {
        ...nodeSql,
        async open(directory) {
          const connection = await nodeSql.open(directory);
          return {
            ...connection,
            all: (sql, args) =>
              badIntegrity && sql === "PRAGMA quick_check(1)"
                ? Promise.reject(new Error("SQLITE_CORRUPT: injected integrity failure"))
                : connection.all(sql, args),
          };
        },
      },
      files,
    );
    const store = await manager.open(identity);
    const account = join(root, "accounts", keyOf(identity));
    const authored = Uint8Array.of(1, 2, 3);
    const damaged = Uint8Array.of(4, 5, 6);
    const download = Uint8Array.of(7, 8, 9);
    for (const [bytes, upload] of [
      [authored, "authored"],
      [damaged, "damaged"],
      [download, undefined],
    ] as const) {
      await store.publishBlob(await stageOf(store, bytes, !!upload), { hash: sha(bytes), size: bytes.length, owner: "page", pendingUploadId: upload });
    }
    await store.close();
    await writeFile(join(account, "originals", sha(damaged)), download);
    if (databaseDamaged) await writeFile(join(account, "replica.sqlite"), "not sqlite");
    else await files.remove(join(account, "authored"));
    badIntegrity = true;
    await expect(manager.open(identity)).rejects.toMatchObject({ code: "corrupt" });
    const result = await manager.salvageQuarantined(identity);
    expect(result.authoredOriginals).toEqual([
      { hash: sha(authored), size: authored.length, path: join(root, "quarantine", keyOf(identity), "originals", sha(authored)) },
    ]);
    expect(result.counts.authoredOriginals).toEqual({ recovered: 1, unreadable: 1, exact: !databaseDamaged });
    expect(result.counts.blobMetadata.recovered).toBe(databaseDamaged ? 0 : 2);
  });
});

describe("namespace recovery and feature hooks", () => {
  test("a wrong-account directory is quarantined for its rightful owner", async () => {
    const { root, files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const other = { ...identity, accountId: "other" };
    const store = await manager.open(identity);
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "private", bytes: Uint8Array.of(1), origin: "local" }));
    await store.close();
    await files.move(join(root, "accounts", keyOf(identity)), join(root, "accounts", keyOf(other)));
    const fresh = await manager.open(other);
    expect(await fresh.read("SELECT operation_id FROM document_updates")).toEqual([]);
    await fresh.close();
    await expect(manager.salvageQuarantined(other)).rejects.toMatchObject({ code: "identity-mismatch" });
    expect((await manager.salvageQuarantined(identity)).documentUpdates.map((row) => row.operation_id)).toEqual(["private"]);
  });

  test("bad migration history is quarantined and unsent rows can be salvaged", async () => {
    const { root, files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const store = await manager.open(identity);
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "kept", bytes: Uint8Array.of(1), origin: "local" }));
    await store.close();
    const db = await nodeSql.open(join(root, "accounts", keyOf(identity)));
    await db.run("UPDATE replica_migrations SET checksum = 'edited' WHERE id = ?", [replicaMigrations[0]!.id]);
    await db.close();
    await expect(manager.open(identity)).rejects.toMatchObject({ code: "migration" });
    expect((await manager.salvageQuarantined(identity)).documentUpdates.map((row) => row.operation_id)).toEqual(["kept"]);
    await expect(manager.retryQuarantined(identity)).rejects.toMatchObject({ code: "migration" });
  });

  test("a late feature registration fences deletion and recovers readable pending rows", async () => {
    const { files } = await fixture();
    const migration: Migration = {
      owner: "R02",
      id: 104,
      statements: ["CREATE TABLE journal_probe(id INTEGER PRIMARY KEY AUTOINCREMENT, pending INTEGER NOT NULL, payload TEXT NOT NULL)"],
    };
    let damaged = false;
    const manager = new ReplicaManager(
      {
        ...nodeSql,
        async open(directory) {
          const connection = await nodeSql.open(directory);
          return {
            ...connection,
            all: (sql, args) =>
              damaged &&
              (sql === "PRAGMA quick_check(1)" ||
                (sql.includes('FROM "journal_probe" NOT INDEXED') && sql.includes('"payload"') && (!args || args.includes(2))))
                ? Promise.reject(new Error("SQLITE_CORRUPT: range touches damaged row"))
                : connection.all(sql, args),
          };
        },
      },
      files,
      [...replicaMigrations, migration],
    );
    const store = await manager.open(identity);
    manager.registerUnsentWork({
      owner: "R02",
      query: "SELECT 1 FROM journal_probe WHERE pending = 1",
      salvage: [{ table: "journal_probe", columns: ["id", "payload"], where: "pending = 1" }],
    });
    await store.write((tx) =>
      tx.run({ table: "journal_probe" }, "INSERT INTO journal_probe(pending, payload) VALUES (1, 'a'), (1, 'damaged'), (0, 'acknowledged'), (1, 'b')"),
    );
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await store.close();
    damaged = true;
    await expect(manager.open(identity)).rejects.toMatchObject({ code: "corrupt" });
    expect((await manager.salvageQuarantined(identity)).featureWork.R02?.journal_probe).toEqual({
      rows: [
        { id: 1, payload: "a" },
        { id: 4, payload: "b" },
      ],
      recovered: 2,
      unreadable: 1,
      exact: false,
    });
  });

  test("a failed registered unsent-work check refuses deletion", async () => {
    const { files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const store = await manager.open(identity);
    manager.registerUnsentWork({ owner: "R02", query: "SELECT 1 FROM missing_feature_table", salvage: [{ table: "missing_feature_table" }] });
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    expect(await store.read("SELECT 1 AS usable")).toEqual([{ usable: 1 }]);
    await manager.delete(identity, { discardUnsent: true });
  });
});

describe("recovery text is unsent work whatever was registered", () => {
  // A page's recovery text: what was typed and not sent when access to it ended, as an update holding only that text.
  const recoveryText = (store: Awaited<ReturnType<ReplicaManager["open"]>>) =>
    store.write((tx) =>
      tx.run(
        { table: "sync_detached_updates", key: "p" },
        "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('p', 'recovered-text', ?)",
        [Uint8Array.of(1, 2, 3)],
      ),
    );

  test("refuses to delete a replica that holds recovery text, open or closed, with no feature registered, and salvages it", async () => {
    const { root, files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const store = await manager.open(identity);
    await recoveryText(store);
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await store.close();
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    const db = await nodeSql.open(join(root, "accounts", keyOf(identity)));
    await db.run("UPDATE replica_migrations SET checksum = 'edited' WHERE id = ?", [replicaMigrations[0]!.id]);
    await db.close();
    await expect(manager.open(identity)).rejects.toMatchObject({ code: "migration" });
    const salvaged = await manager.salvageQuarantined(identity);
    expect(salvaged.detachedUpdates).toEqual([{ page_id: "p", operation_id: "recovered-text", bytes: Uint8Array.of(1, 2, 3) }]);
    expect(salvaged.counts.detachedUpdates).toEqual({ recovered: 1, unreadable: 0, exact: true });
    expect(salvaged.unreadable).toEqual([]);
    expect(salvaged.featureWork).toEqual({});
  });

  test("a replica opened without the sync feature has no recovery text: nothing keeps it, and salvage finds none missing", async () => {
    const { root, files } = await fixture();
    // The storage layer's own migrations, before any feature's.
    const base = replicaMigrations.slice(0, 2);
    const manager = new ReplicaManager(nodeSql, files, base);
    const store = await manager.open(identity);
    expect(await store.read("SELECT 1 FROM sqlite_schema WHERE name = 'sync_detached_updates'")).toEqual([]);
    await store.close();
    const db = await nodeSql.open(join(root, "accounts", keyOf(identity)));
    await db.run("UPDATE replica_migrations SET checksum = 'edited' WHERE id = ?", [base[0]!.id]);
    await db.close();
    await expect(manager.open(identity)).rejects.toMatchObject({ code: "migration" });
    const salvaged = await manager.salvageQuarantined(identity);
    expect(salvaged.detachedUpdates).toEqual([]);
    expect(salvaged.counts.detachedUpdates).toEqual({ recovered: 0, unreadable: 0, exact: true });
    expect(salvaged.unreadable).toEqual([]);
    const fresh = await new ReplicaManager(nodeSql, (await fixture()).files, base).open(identity);
    await fresh.close();
  });

  test("deletes a replica without the sync feature's tables when nothing else is unsent", async () => {
    const { files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, 2));
    const store = await manager.open(identity);
    await store.close();
    await manager.delete(identity);
    expect(await code(manager.salvageQuarantined(identity))).toBe("identity-mismatch");
  });
});
