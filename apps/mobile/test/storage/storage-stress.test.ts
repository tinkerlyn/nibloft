import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { acknowledgeDocumentUpdate, appendDocumentUpdate, compactDocument } from "../../src/storage/base/documents";
import { confirmBlobUpload, holdBlob, releaseBlobHold, releaseBlobOwner } from "../../src/storage/base/blobs";
import { putCursor, resetStream } from "../../src/storage/base/cursors";
import { putSearchEntry } from "../../src/storage/base/search";
import type { Binding, ReplicaFiles, Row, SqlDriver } from "../../src/storage/driver";
import { pendingFileWork } from "../../src/file/queue";
import { hasPendingRows } from "../../src/storage/recovery";
import { pendingSyncWork } from "../../src/sync/outbox";
import { ReplicaError } from "../../src/storage/errors";
import { accountLayout, child } from "../../src/storage/layout";
import { ReplicaManager } from "../../src/storage/manager";
import { migrationRanges, replicaMigrations, validateMigrations, type AccountIdentity } from "../../src/storage/migrations";
import { nodeFiles, nodeSql } from "./node-driver";
import { putSearchPage } from "./search-pages";
import { documentEdit, documentKeys } from "./yjs-fixture";
import { walHardLimitBytes, walLimitBytes } from "../../src/storage/replica";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const identity: AccountIdentity = {
  canonicalOrigin: "https://example.test",
  instanceId: "0123456789abcdef0123456789abcdef",
  accountId: "account-a",
};
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-storage-stress-"));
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

describe("blob store", () => {
  test("deduplicated authored bytes survive a failed registry commit and collection by the previous owner", async () => {
    const { files } = await fixture();
    let failRegistry = false;
    const sql: SqlDriver = {
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        return {
          ...db,
          async run(statement, args) {
            if (failRegistry && statement.includes("INSERT INTO replica_blobs")) throw new Error("SQLITE_FULL: database or disk is full");
            return db.run(statement, args);
          },
        };
      },
    };
    const store = await new ReplicaManager(sql, files).open(identity);
    const bytes = new TextEncoder().encode("same image bytes");
    const hash = sha(bytes);
    // Page X downloaded the image earlier (server copy, excluded from backup).
    const downloaded = await store.createStaging();
    await store.appendStaging(downloaded, bytes);
    await store.publishBlob(downloaded, { hash, size: bytes.length, owner: "page-x" });
    // The user inserts the same image into page Y; it is pending upload (authored).
    const authored = await store.createStaging();
    await store.appendStaging(authored, bytes);
    failRegistry = true;
    expect(await code(store.publishBlob(authored, { hash, size: bytes.length, owner: "page-y", pendingUploadId: "upload-y" }))).toBe("disk-full");
    failRegistry = false;
    expect(await store.stagingSize(authored)).toBe(bytes.length);
    // Page X is deleted; its owner is released and the blob collected as documented.
    await store.write((tx) => releaseBlobOwner(tx, hash, "page-x"));
    expect(await store.collectBlob(hash)).toBe(true);
    await store.publishBlob(authored, { hash, size: bytes.length, owner: "page-y", pendingUploadId: "upload-y" });
    expect(await store.originalPath(hash)).not.toBeNull();
    await store.close();
  });

  test("releasing an offline hold cannot release a pending upload or another holder", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const bytes = new TextEncoder().encode("authored, not uploaded");
    const hash = sha(bytes);
    const stage = await store.createStaging();
    await store.appendStaging(stage, bytes);
    const first = { kind: "page", id: "p1", reason: "offline_pin" } as const;
    const second = { kind: "page", id: "p2", reason: "offline_pin" } as const;
    await store.publishBlob(stage, { hash, size: bytes.length, owner: "page", pendingUploadId: "upload", hold: first });
    await store.write(function* (tx) {
      yield* holdBlob(tx, hash, second);
      yield* releaseBlobHold(tx, hash, first);
      yield* releaseBlobOwner(tx, hash, "page");
    });
    expect(await store.read("SELECT holder_id FROM replica_blob_holds ORDER BY holder_id")).toEqual([{ holder_id: "p2" }, { holder_id: "upload" }]);
    await store.write((tx) => releaseBlobHold(tx, hash, second));
    await expect(store.write((tx) => tx.run({ table: "not_the_target" }, "DELETE FROM replica_blob_holds"))).rejects.toThrow();
    expect(await store.collectBlob(hash)).toBe(false);
    expect(await store.originalPath(hash)).not.toBeNull();
    await expect(store.write((tx) => confirmBlobUpload(tx, hash, "upload", ""))).rejects.toThrow();
    await store.write((tx) => confirmBlobUpload(tx, hash, "upload", "server-receipt"));
    await store.write((tx) => confirmBlobUpload(tx, hash, "upload", "server-receipt"));
    expect(await store.collectBlob(hash)).toBe(true);
    await store.close();
  });
});

describe("namespaces", () => {
  test("a stuck tombstone is reported and retried without blocking other accounts", async () => {
    const { files } = await fixture();
    const other = { ...identity, accountId: "account-b" };
    const manager = new ReplicaManager(nodeSql, files);
    await (await manager.open(identity)).close();
    const key = await files.sha256(JSON.stringify([identity.canonicalOrigin, identity.instanceId, identity.accountId]));
    const tombstones = child(await files.root(), "tombstones");
    await files.mkdir(child(tombstones, key), false);
    let stalled = true;
    let removalStarted!: () => void;
    let finishRemoval!: () => void;
    const started = new Promise<void>((resolve) => {
      removalStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      finishRemoval = resolve;
    });
    const stuck: ReplicaFiles = {
      ...files,
      async remove(path) {
        if (stalled && path.endsWith(key)) {
          removalStarted();
          await resume;
          throw new Error("EPERM: operation not permitted");
        }
        return files.remove(path);
      },
    };
    const next = new ReplicaManager(nodeSql, stuck);
    const recovery = next.initialize();
    await started;
    const openOther = next.open(other);
    let timer: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([
        openOther,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The unrelated open waited on a tombstone.")), 1500);
        }),
      ]);
    } finally {
      clearTimeout(timer!);
      finishRemoval();
      await (await openOther).close();
    }
    expect(await recovery).toMatchObject([{ namespace: key, error: { code: "inaccessible" } }]);
    await expect(next.open(identity)).rejects.toMatchObject({ code: "inaccessible" });
    stalled = false;
    expect(await next.initialize()).toEqual([]);
    expect(await files.exists(child(tombstones, key))).toBe(false);
  });

  test("an in-flight explicit deletion cannot serialize another account's open", async () => {
    const { files, root } = await fixture();
    const key = sha(new TextEncoder().encode(JSON.stringify(Object.values(identity))));
    const directory = join(root, "accounts", key);
    let begin!: () => void;
    let unblock!: () => void;
    const deleting = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const manager = new ReplicaManager(nodeSql, {
      ...files,
      async remove(path) {
        if (path === directory) {
          begin();
          await resume;
        }
        await files.remove(path);
      },
    });
    await (await manager.open(identity)).close();
    const deletion = manager.delete(identity);
    await deleting;
    const other = manager.open({ ...identity, accountId: "other" });
    let timer: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([
        other,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("An unrelated open waited on explicit deletion.")), 1500);
        }),
      ]);
    } finally {
      clearTimeout(timer!);
      unblock();
      await deletion;
      await (await other).close();
    }
  });

  test("a stale recovery listing cannot delete a recreated namespace", async () => {
    const { files, root } = await fixture();
    const key = sha(new TextEncoder().encode(JSON.stringify(Object.values(identity))));
    const tombstones = join(root, "tombstones");
    let listed!: () => void;
    let resumeList!: () => void;
    const captured = new Promise<void>((resolve) => {
      listed = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      resumeList = resolve;
    });
    const manager = new ReplicaManager(nodeSql, {
      ...files,
      async list(path) {
        const entries = await files.list(path);
        if (path === tombstones) {
          listed();
          await resume;
        }
        return entries;
      },
    });
    await (await manager.open(identity)).close();
    await files.mkdir(join(tombstones, key), false);
    const recovery = manager.initialize();
    await captured;
    try {
      const replacement = await manager.open(identity);
      await replacement.write((tx) =>
        appendDocumentUpdate(tx, {
          pageId: "p",
          operationId: "new",
          bytes: documentEdit("new"),
          origin: "local",
        }),
      );
      await replacement.close();
    } finally {
      resumeList();
    }
    expect(await recovery).toEqual([]);
    const reopened = await manager.open(identity);
    expect(await reopened.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "new" }]);
    await reopened.close();
  });

  test("deletion refuses pending Document work until discard is explicit", async () => {
    const { files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const store = await manager.open(identity);
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "o", bytes: Uint8Array.of(1), origin: "local" }));
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    expect(await store.read("SELECT bytes FROM document_updates")).toHaveLength(1);
    await store.close();
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await manager.delete(identity, { discardUnsent: true });
    const reopened = await manager.open(identity);
    expect(await reopened.read("SELECT * FROM document_updates")).toHaveLength(0);
    await reopened.close();
  });

  test("noncanonical identifiers are rejected and an invalid identity marker is rebuilt", async () => {
    const { files, root } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    for (const variant of [
      { accountId: "josé" },
      { accountId: "josé" },
      { accountId: "../other" },
      { instanceId: identity.instanceId.toUpperCase() },
      { canonicalOrigin: "https://example.test." },
    ]) {
      await expect(manager.open({ ...identity, ...variant })).rejects.toBeInstanceOf(TypeError);
    }
    await (await manager.open(identity)).close();
    const key = sha(new TextEncoder().encode(JSON.stringify(Object.values(identity))));
    const marker = join(root, "accounts", key, "identity.json");
    await files.remove(marker);
    await files.writeText(marker, '["https://example.test","other","other"]', false);
    await (await manager.open(identity)).close();
    expect(await files.readText(marker)).toBe(JSON.stringify(Object.values(identity)));
    await files.remove(marker);
    await manager.delete(identity);
    expect(await files.exists(marker)).toBe(false);
  });

  test("invalidating a runtime releases its lease and a stale close cannot release the new runtime's lease", async () => {
    const { root, files } = await fixture();
    const previous = await new ReplicaManager(nodeSql, files).open(identity);
    const next = new ReplicaManager(nodeSql, nodeFiles(root));
    await expect(next.open(identity)).rejects.toMatchObject({ code: "inaccessible" });
    files.invalidate();
    const current = await next.open(identity);
    await previous.close();
    await expect(new ReplicaManager(nodeSql, nodeFiles(root)).open(identity)).rejects.toMatchObject({ code: "inaccessible" });
    await current.close();
  });
});

describe("migrations", () => {
  test.each([204, 1002, 702])("preserves the offline cache and UI preferences when upgrading from %i", async (last) => {
    const { files } = await fixture();
    const prefix = replicaMigrations.slice(0, replicaMigrations.findIndex(({ id }) => id === last) + 1);
    const old = await new ReplicaManager(nodeSql, files, prefix).open(identity);
    try {
      await old.write(function* (tx) {
        yield* tx.run(
          { table: "download_settings" },
          last === 702 ? "UPDATE download_settings SET wifi = 0, budget = 123456" : "UPDATE download_settings SET automatic = 1, wifi = 0, budget = 123456",
        );
        yield* tx.run(
          { table: "download_pages" },
          "INSERT INTO download_pages(page_id, kind, generation, version, body, bytes) VALUES ('home', 'document', 'g', '1', x'0000', 2)",
        );
        if (last === 702) {
          yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET cached = 1");
          yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page','home')");
          yield* tx.run({ table: "download_assets" }, "INSERT INTO download_assets(page_id,asset_id,hash,size,verified) VALUES ('home','pdf',?,2,1)", [
            "a".repeat(64),
          ]);
          yield* appendDocumentUpdate(tx, { pageId: "home", operationId: "local", origin: "local", bytes: Uint8Array.of(0, 0) });
        }
        if (last === 1002) {
          yield* tx.run({ table: "database_row_properties" }, "INSERT INTO database_row_properties VALUES ('w', 'db', 'filled')");
          yield* tx.run({ table: "account_preferences" }, "UPDATE account_preferences SET shortcut_order = ?", ['["inbox","home"]']);
        }
      });
    } finally {
      await old.close();
    }
    const current = await new ReplicaManager(nodeSql, files).open(identity);
    try {
      expect(await current.read("SELECT id FROM replica_migrations WHERE id IN (502, 1002, 302, 303, 304, 305) ORDER BY version")).toEqual([
        { id: 502 },
        { id: 1002 },
        { id: 302 },
        { id: 303 },
        { id: 304 },
        { id: 305 },
      ]);
      expect(await current.read("SELECT shortcut_order FROM account_preferences")).toEqual([{ shortcut_order: last === 1002 ? '["inbox","home"]' : "[]" }]);
      expect(await current.read("SELECT view FROM database_row_properties")).toEqual(last === 1002 ? [{ view: "filled" }] : []);
      expect(await current.read("SELECT cached, completed_at, copy_pending, hex(body) AS body FROM download_pages WHERE page_id = 'home'")).toEqual([
        { cached: 1, completed_at: null, copy_pending: 0, body: "0000" },
      ]);
      const [settings] = await current.read("SELECT * FROM download_settings");
      expect(settings).toMatchObject({ budget: 123456 });
      expect(settings).not.toHaveProperty("wifi");
      expect(settings).not.toHaveProperty("automatic");
      if (last === 702) {
        expect(await current.read("SELECT id FROM download_pins")).toEqual([{ id: "home" }]);
        expect(await current.read("SELECT asset_id, verified FROM download_assets")).toEqual([{ asset_id: "pdf", verified: 1 }]);
        expect(await current.read("SELECT operation_id, acknowledged FROM document_updates")).toEqual([{ operation_id: "local", acknowledged: 0 }]);
      }
    } finally {
      await current.close();
    }
  });

  test("a whitespace-only edit of a shipped migration makes every existing replica unopenable", async () => {
    const { files } = await fixture();
    await (await new ReplicaManager(nodeSql, files).open(identity)).close();
    const reformatted = replicaMigrations.map((m) => ({ ...m, statements: m.statements.map((s) => s.replace(/\n\s+/g, "\n  ")) }));
    expect(await code(new ReplicaManager(nodeSql, files, reformatted).open(identity))).toBe("migration");
  });

  test("a missing File table on a pre-203 image cannot hide queued commands or detached edits", async () => {
    const { files } = await fixture();
    const prefix = replicaMigrations.slice(
      0,
      replicaMigrations.findIndex(({ id }) => id === 203),
    );
    const old = await new ReplicaManager(nodeSql, files, prefix).open(identity);
    const directory = old.accountDirectory;
    await old.close();
    const image = await nodeSql.open(directory);
    const checks = [pendingFileWork, pendingSyncWork];
    try {
      expect(await hasPendingRows(image, checks, true)).toBe(false);
      await image.run("INSERT INTO sync_outbox(id, command, effect, generation, session, state) VALUES ('c', '{}', '{}', 'g', 's', 'queued')");
      expect(await hasPendingRows(image, checks, true)).toBe(true);
      await image.run("DELETE FROM sync_outbox");
      await image.run("INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES ('p', 'o', x'01')");
      expect(await hasPendingRows(image, checks, true)).toBe(true);
    } finally {
      await image.close();
    }
    const current = new ReplicaManager(nodeSql, files);
    for (const check of checks) current.registerUnsentWork(check);
    expect(await code(current.delete(identity))).toBe("pending-work");
  });

  test("released migrations match the committed checksums exactly", () => {
    const signatures = replicaMigrations.map(({ id, owner, statements }) => ({
      id,
      owner,
      checksum: createHash("sha256").update(JSON.stringify(statements)).digest("hex"),
    }));
    expect(signatures, "Keep released statement text unchanged. Add a new migration with the next owner ID and append its signature.").toEqual([
      { id: 1, owner: "R01", checksum: "44c0598f0b055c6e70d48e9e317af065de0a38ac566838cbef0aaa698eccf697" },
      { id: 2, owner: "R01", checksum: "05d77033acf7335f2b050e16cc206ecf9f9d0bc9f620c42f2b7cc6792269c210" },
      { id: 1000, owner: "A03", checksum: "acb24b785a2431e2294d20b75008d8a99fb9ca29ec19761e0b348aceee9bf7af" },
      { id: 1001, owner: "A03", checksum: "65924ad95b7022e093e196a25fe49b9d1ef6bda9237206cca1c932267f1b022a" },
      { id: 100, owner: "R02", checksum: "4c699e74f993fcd984d8f98e922b95030aa389c954a5c12d3ed8f6293b7801eb" },
      { id: 101, owner: "R02", checksum: "e384f0cbce5c563c6fe5bc7f0075199da9f6289e1b7a1c2f2b3f270f97c7d3de" },
      { id: 102, owner: "R02", checksum: "8f7342303602afd9b6d9dcea4df1a43f710a81864013cf7cb622e3403be187ac" },
      { id: 200, owner: "R03", checksum: "7f055ec44587e40327e1f4d2025d28ab6dc1e052fed1eb746051d66e6ba64d61" },
      { id: 300, owner: "R04", checksum: "12ae367a86feaf04fae302a67083592adb1c03c636f8d274b4be6b6411afb104" },
      { id: 301, owner: "R04", checksum: "dd6a1720a283d19e65ba6bead6ccfef5274de325c9337ae3006d8939c284e667" },
      { id: 1100, owner: "A02", checksum: "01ae84131920e5d2da8cc94e9ff544579cd2a7576e9a4476411c596ac197cc14" },
      { id: 1200, owner: "Personal", checksum: "e13e2e63bacb8cd19977f323184ef08c5e8e980998bcfb680278152a46337791" },
      { id: 1300, owner: "Sharing", checksum: "247f0a0d955e4b6c137ba5b1c3d272f80d9b93880beafe8e0aadd865013836da" },
      { id: 900, owner: "Push", checksum: "e039acd91ee7fc5b747a64781cd8ca00152fcd2ca75e541337607f82b640d333" },
      { id: 500, owner: "D02", checksum: "d640b52f234b31d1f4299db22e5c80567c3d74fed8291da9a57e52abcebcd9b3" },
      { id: 400, owner: "R05", checksum: "1e0cad7e712a164e6c27dcaee777702d5604ce84e600698edd02938332f48042" },
      { id: 401, owner: "R05", checksum: "651f2b02c64e633ab1fc05ca0c6153dd06fef8e0ce987852931d9248ada1dd53" },
      { id: 201, owner: "R03", checksum: "05efceb6a3a611d7279f26150ef1bb1aec21e18b48a7e02c8c272d7ef6340f66" },
      { id: 501, owner: "D02", checksum: "fc90319577566e6597f5a4e316287e547935625304ee1329a844168454dd4766" },
      { id: 800, owner: "Discovery", checksum: "5a5aabfc69202715f7eb8f075dd44db8f54c70d0108f49f8ad2349010246f933" },
      { id: 1500, owner: "Spaces", checksum: "7b1166cedba717730f6528e23086505497151918bb90d914b77d7f7cd2ed7d51" },
      { id: 1501, owner: "Spaces", checksum: "3c4bf562c1042db83b96e6496707fcb3a341ef864ddb539e27d68bdf8f6356d2" },
      { id: 1101, owner: "A02", checksum: "370615aeb8ac7a007ce3ecb50099337382613081dea7caf7ad68d822b5d351e3" },
      { id: 103, owner: "R02", checksum: "9ca0025952ba6b3fb2b357592b34a282d9aac47b02eed0d308f4115de68e7f65" },
      { id: 801, owner: "Discovery", checksum: "2f60721024885b7c825bad3da4264ee1a0b91d771373a5083800bd3aff7d4545" },
      { id: 202, owner: "R03", checksum: "7c1c06139809b1d3c994d82da6b8695824743d904845dc62492c52f3d204c57c" },
      { id: 700, owner: "Surface", checksum: "a60fb40c12c027889b197d16124ee566afc61ec0d28d753624f1afe6a81b0c5c" },
      { id: 1400, owner: "Annotations", checksum: "c4da323a7fe9f8e3c22e13969b356c9e17b5b59f910b893c8a1f0d1fa3a79c1a" },
      { id: 203, owner: "R03", checksum: "6a05105ed3035fae7d65534f37bb278fae04b9ec88838f4c25883750fb3ae2f8" },
      { id: 204, owner: "R03", checksum: "5d620ca10d7cf90efcd6134d4e51980e3ddc81a84cc82629f03357c92440aa0d" },
      { id: 502, owner: "D02", checksum: "bba23cf137ae44dc3829491516a4ab9db948fc189e0be7e4295b0ae2e7ef6aee" },
      { id: 1002, owner: "A03", checksum: "2a40709783718ab39b00dc7a5b30bf96455a542ac19dbf1a5b37631afc258387" },
      { id: 302, owner: "R04", checksum: "e0fa2eaf972699648c002a4310daf6b906407b8a54a5562172cd72c674e09124" },
      { id: 303, owner: "R04", checksum: "2ef6684b9cacfedfcf690088fa8b7138422c20e175b85579ef09369eaa9dbf3b" },
      { id: 304, owner: "R04", checksum: "6064051eb86e7d216a07f02cad7cdbec5dc53e825739926a9c0e32087dae32b8" },
      { id: 305, owner: "R04", checksum: "e82dc03a4b829e50ab290a9ee0f594e627ce936e9c1dedb08b94d41e424ef4b0" },
      { id: 3, owner: "R01", checksum: "f16d955e677ce170d540486acc017ac6f6e919e2cfbe58fb16711bac02ceef42" },
      { id: 701, owner: "Surface", checksum: "2468e6baf8eed33f607033791cc5005fcf1fbd66e4099988baeb61e0d7a17c79" },
      { id: 702, owner: "Surface", checksum: "a3091f789ad66eb0476ab28aa19b1703fbec4db21315495ec568e2cd5b25b6a2" },
      { id: 306, owner: "R04", checksum: "b8b07d69d9b263ff24cc371b615e77f2244b90a31da1a208ab5e09ad703448bb" },
      { id: 600, owner: "Document", checksum: "ab19d6756d6f6c0b8d51d9522ef56dca422f57bbb4519297347910b307cb5f3f" },
      { id: 601, owner: "Document", checksum: "5b1b376483e63823bef7c1547baf4dfbddafd21b2050005c82c6d87a2b374147" },
      { id: 602, owner: "Document", checksum: "25048b779c0e70cda076b44873090a944392eeeac6247a51c3a951c192cfca80" },
      { id: 402, owner: "R05", checksum: "b6e0a28e9fa5441c91ff56ffd9294a5bc398ec139f41ef8b9d7bf257c5204899" },
      { id: 1401, owner: "Annotations", checksum: "65017ce40ba3e00218375916b7e6a677d682596e3d709a7547c3c08c28845d64" },
      { id: 603, owner: "Document", checksum: "0e80f912d6c706ef0ee10b2dc731285e6a45b8d462a4bf8f44e1850d779c963a" },
      { id: 503, owner: "D02", checksum: "1b2d6d54cda3b9b7ca062b9613159cf66a95d78d511036f2ebcaa1e8396569b1" },
      { id: 504, owner: "D02", checksum: "80dc1393ef1cf961447ee471527540bf23b05ee61860e46833cff192d246fc77" },
      { id: 505, owner: "D02", checksum: "53304be872c02816e9232baf1b322a876fccd34e57a8002bbc6c507617884505" },
      { id: 604, owner: "Document", checksum: "ad14bf34370a85895652635a2336861c9c66a3730b5607009de796d89d613273" },
      { id: 605, owner: "Document", checksum: "d5a03d5767832523602e24ca1acf2f53f7bb3763b69a421d63b9f6f054dd46a0" },
      { id: 606, owner: "Document", checksum: "2aeba7414868e64c99f0775fc93c7b11baac09898c70593214e68eade672cd64" },
      { id: 4, owner: "R01", checksum: "17f7badff40b72e2d450c0ad4c11fb4107d3219dd05ad6c2a18e9fdd5e95033a" },
      { id: 607, owner: "Document", checksum: "acf43ee3fd48944f45cdfcf5698989646a827ed9d0a323db1328ba5f3fae6303" },
      { id: 703, owner: "Surface", checksum: "a9cd8b2109b78fa47e6542643c07282a4147fdeefdaafa58c5c555b20d9c7b65" },
      { id: 104, owner: "R02", checksum: "f8b23c9e9c82b8933882dff5b4ba9399a0ef1208844c7095a93670fe9ed81002" },
      { id: 704, owner: "Surface", checksum: "e3e000edbf36e252ced59a082b115a0a5a3f77d538a724208acbff143fd04fe0" },
      { id: 608, owner: "Document", checksum: "99a92bab8c9700becb25a0d0ee8ddf77a7a9a6af740157072e5018036000f254" },
      { id: 403, owner: "R05", checksum: "7cdf96bf6097f347f98112c8858091b4f5efd857d2f5f0d37da7299c0d80e63b" },
      { id: 506, owner: "D02", checksum: "64fa2e508e115832417a1f0a3166cd73279c5f1b84847ceffe36f877420bf161" },
      { id: 507, owner: "D02", checksum: "518776590a4334992f6d50d05aff4f373184be322159d7fb468c7aafd319817f" },
      { id: 508, owner: "D02", checksum: "e96256bf54b36ebcc7e56c40b382d6d5aa8af785b349a0f7af169bb408524361" },
      { id: 509, owner: "D02", checksum: "78e0cc3cbf9d35cd7b6c858404312fa1e9b1c990c64d41d9941784e1c8ee4c1e" },
      { id: 510, owner: "D02", checksum: "901ed908a4154329809e5719e2d9b93b70d085c57bc92681aa8f672c56f9eecf" },
      { id: 511, owner: "D02", checksum: "10c1c34a95a0000313fe829a365e99b5d3ae1018f2f7717050e93274c5c239a4" },
      { id: 512, owner: "D02", checksum: "a64cb4f763414cc919eddffe155ca5e2a650c9f8f527bc88e9e5e655ce80f947" },
      { id: 513, owner: "D02", checksum: "c63abbc3280df0ea4409fe035af10b6a60c901e3e16f8953c84b4a3b69a84993" },
      { id: 1201, owner: "Personal", checksum: "0be197f8fe56dcf3ca8b38fc2eececd07b989ea2d5ec08417264a8828a802727" },
      { id: 1202, owner: "Personal", checksum: "120f755e6076823b2f4c55cf15ecd54b9cbaa17d1b2147bd993b01f72df7720c" },
      { id: 514, owner: "D02", checksum: "255249b2716353a1e357058e299be67156e1231842400ac262d0737cce870970" },
      { id: 515, owner: "D02", checksum: "68283620e0025001db273073b2b17f5e5a66b4578aaa33f484e6d0ea7a4fddc2" },
      { id: 802, owner: "Discovery", checksum: "8695c2b637ad3bec96139e73b73901ee052427ba5dddc7d8581370569d35124e" },
      { id: 803, owner: "Discovery", checksum: "45708336795f6d3cc57df9c23f098d846d660e31759e5d8e809aa25b49828821" },
    ]);
  });

  test("feature allocations reserve independent contiguous ID ranges", () => {
    expect(migrationRanges).toEqual({
      R01: 1,
      R02: 100,
      R03: 200,
      R04: 300,
      R05: 400,
      D02: 500,
      Document: 600,
      Surface: 700,
      Discovery: 800,
      Push: 900,
      A03: 1000,
      A02: 1100,
      Personal: 1200,
      Sharing: 1300,
      Annotations: 1400,
      Spaces: 1500,
    });
    const base = replicaMigrations[0]!;
    for (const [name, id] of Object.entries(migrationRanges)) {
      if (name === "R01") continue;
      const owner = name as keyof typeof migrationRanges;
      const first = { id, owner, statements: ["CREATE TABLE reserved(id INTEGER)"] };
      expect(() => validateMigrations([base, first])).not.toThrow();
      expect(() => validateMigrations([base, { ...first, id: id + 1 }])).toThrow(ReplicaError);
      expect(() => validateMigrations([base, { ...first, id: id + 100 }])).toThrow(ReplicaError);
      expect(() => validateMigrations([base, first, first])).toThrow(ReplicaError);
    }
  });

  test("a failing FTS migration leaves no virtual or shadow tables", async () => {
    const { files } = await fixture();
    const broken = [
      ...replicaMigrations,
      { owner: "R05" as const, id: 404, statements: ["CREATE VIRTUAL TABLE x USING fts5(t)", "INSERT INTO missing VALUES (1)"] },
    ];
    expect(await code(new ReplicaManager(nodeSql, files, broken).open(identity))).toBe("migration");
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    expect(await store.read("SELECT name FROM sqlite_schema WHERE name LIKE 'x%'")).toHaveLength(0);
    await store.close();
  });
});

describe("API fit", () => {
  test("read-only recursive CTEs work and API validation always rejects by promise", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const recursive = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 3) SELECT x FROM n";
    expect(await store.read(recursive)).toEqual([{ x: 1 }, { x: 2 }, { x: 3 }]);
    await expect(store.read("ATTACH DATABASE 'other' AS other")).rejects.toThrow();
    const mutation = "WITH n(x) AS (SELECT 1) DELETE FROM replica_metadata WHERE singleton IN (SELECT x FROM n) RETURNING singleton";
    await expect(store.read(mutation)).rejects.toThrow();
    await expect(store.write((tx) => tx.all(mutation))).rejects.toThrow();
    expect(await store.read("SELECT singleton FROM replica_metadata")).toEqual([{ singleton: 1 }]);
    await store.close();
    await expect(store.read("SELECT 1")).rejects.toMatchObject({ code: "closed" });
    await expect(store.write((tx) => putSearchEntry(tx, "p", "title", "x"))).rejects.toMatchObject({ code: "closed" });
  });

  test("cursor requires data and monotonic position, and only reset permits a generation change", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const generation = { stream: "doc", scope: "p", restoreGeneration: "g1" };
    const first = { ...generation, cursor: "opaque", position: 10 };
    await expect(store.write((tx) => putCursor(tx, first))).rejects.toMatchObject({ code: "cursor" });
    await store.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "local", bytes: documentEdit("pending"), origin: "local" });
      yield* putCursor(tx, first);
    });
    await store.write((tx) => putCursor(tx, first));
    await expect(
      store.write(function* (tx) {
        yield* putSearchEntry(tx, "p", "title", "rollback");
        yield* putCursor(tx, { ...first, cursor: "older", position: 9 });
      }),
    ).rejects.toMatchObject({ code: "cursor" });
    await expect(store.write((tx) => putCursor(tx, { ...first, restoreGeneration: "g2" }))).rejects.toMatchObject({ code: "cursor" });
    await store.write((tx) => resetStream(tx, generation));
    expect(await store.read("SELECT position FROM replica_cursors")).toEqual([{ position: 10 }]);
    await store.write((tx) => resetStream(tx, { ...generation, restoreGeneration: "g2" }));
    expect(await store.read("SELECT cursor, restore_generation FROM replica_cursors")).toEqual([{ cursor: null, restore_generation: "g2" }]);
    await store.write(function* (tx) {
      yield* putSearchEntry(tx, "p", "title", "new generation");
      yield* putCursor(tx, { ...first, cursor: "new", position: 1, restoreGeneration: "g2" });
    });
    expect(await store.read("SELECT cursor, restore_generation FROM replica_cursors")).toEqual([{ cursor: "new", restore_generation: "g2" }]);
    expect(await store.read("SELECT operation_id FROM document_updates WHERE acknowledged = 0")).toEqual([{ operation_id: "local" }]);
    await store.close();
  });

  test("compaction includes an edit acknowledged after the caller last read the log", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const remote = await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "r", bytes: documentEdit("remote"), origin: "remote" }));
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "l", bytes: documentEdit("local"), origin: "local" }));
    const seen = await store.read("SELECT sequence FROM document_updates WHERE page_id = 'p' AND acknowledged = 1");
    expect(seen).toEqual([{ sequence: remote }]);
    await store.write((tx) => acknowledgeDocumentUpdate(tx, "p", "l"));
    await store.write((tx) => compactDocument(tx, "p"));
    expect(await store.read("SELECT * FROM document_updates")).toHaveLength(0);
    const [saved] = await store.read<{ snapshot: Uint8Array }>("SELECT snapshot FROM document_snapshots");
    expect(documentKeys(saved!.snapshot)).toEqual(["local", "remote"]);
    await store.close();
  });
});

describe("transaction queue under async interleaving and failures", () => {
  test("random delays, random step failures, COMMIT failures and sync throws never split data from cursor or stall the queue", async () => {
    const { files } = await fixture();
    let seed = 12345;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const delay = () => new Promise((r) => setTimeout(r, Math.floor(rand() * 3)));
    let armed = false;
    const sql: SqlDriver = {
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        return {
          ...db,
          async exec(s) {
            await delay();
            if (armed && s === "COMMIT" && rand() < 0.1) throw new Error("SQLITE_IOERR: injected commit failure");
            return db.exec(s);
          },
          async all(s, a) {
            await delay();
            return db.all(s, a);
          },
          async run(s, a) {
            await delay();
            if (armed && rand() < 0.1) {
              if (rand() < 0.5 && (await db.inTransaction())) await db.exec("ROLLBACK"); // SQLITE_FULL auto-rollback
              throw new Error("SQLITE_FULL: database or disk is full");
            }
            return db.run(s, a);
          },
        };
      },
    };
    const store = await new ReplicaManager(sql, files).open(identity);
    armed = true;
    let committed = 0;
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 400; i++) {
      const kind = rand();
      if (kind < 0.6) {
        jobs.push(
          store
            .write(function* (tx) {
              yield* putSearchEntry(tx, `page-${i}`, "title", `t${i}`);
              if (rand() < 0.05) throw new Error("callback bug");
              yield* putCursor(tx, { stream: "s", scope: `page-${i}`, cursor: String(i), position: i });
            })
            .then(
              () => committed++,
              () => undefined,
            ),
        );
      } else if (kind < 0.8) {
        jobs.push(
          store
            .readSnapshot(function* (tx) {
              const a = yield* tx.all<{ n: number }>("SELECT count(*) AS n FROM replica_search_entries");
              const b = yield* tx.all<{ n: number }>("SELECT count(*) AS n FROM replica_cursors");
              expect(a[0]!.n).toBe(b[0]!.n);
            })
            .catch((e: unknown) => {
              if (!String((e as Error).cause ?? e).includes("injected")) throw e;
            }),
        );
      } else {
        jobs.push(store.read("SELECT count(*) AS n FROM replica_search_entries"));
      }
    }
    await Promise.all(jobs);
    armed = false;
    const [entries] = await store.read<{ n: number }>("SELECT count(*) AS n FROM replica_search_entries");
    const [cursors] = await store.read<{ n: number }>("SELECT count(*) AS n FROM replica_cursors");
    const orphans = await store.read("SELECT e.page_id FROM replica_search_entries e LEFT JOIN replica_cursors c ON c.scope = e.page_id WHERE c.scope IS NULL");
    expect(orphans).toHaveLength(0);
    expect(entries!.n).toBe(committed);
    expect(cursors!.n).toBe(committed);
    const integrity = await store.read("SELECT * FROM replica_search WHERE replica_search MATCH 't1'");
    expect(integrity.length).toBeGreaterThanOrEqual(0);
    await store.close();
  }, 60_000);

  test("a stalled SQL step holds later writes and close until the step can finish", async () => {
    const { files } = await fixture();
    let hang = 0;
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const sql: SqlDriver = {
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        return {
          ...db,
          run: async (s, a) => {
            if (hang-- === 1) await blocked;
            return db.run(s, a);
          },
        };
      },
    };
    const store = await new ReplicaManager(sql, files).open(identity);
    hang = 1;
    void store.write((tx) => putSearchEntry(tx, "a", "t", "x"));
    const timeout = new Promise((r) => setTimeout(() => r("stuck"), 300));
    expect(await Promise.race([store.write((tx) => putSearchEntry(tx, "b", "t", "y")).then(() => "ok"), timeout])).toBe("stuck");
    const closing = store.close();
    expect(await Promise.race([closing.then(() => "closed"), timeout])).toBe("stuck");
    resume();
    await closing;
  });
});

describe("FTS", () => {
  test("index size for 10,000 pages and FTS integrity after rolled-back writes", async () => {
    const { files, root } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const words = "Straße résumé español italiano 中文測試 the quick brown fox jumps over lazy dog Häuser naïve".split(" ");
    let text = 0;
    for (let batch = 0; batch < 100; batch++) {
      await store.write(function* (tx) {
        for (let i = 0; i < 100; i++) {
          const body = Array.from({ length: 300 }, (_, j) => words[(batch * 7 + i * 13 + j) % words.length]).join(" ");
          text += body.length;
          yield* putSearchPage(tx, `page-${batch}-${i}`, "Page", body);
        }
      });
    }
    await expect(
      store.write(function* (tx) {
        yield* putSearchPage(tx, "page-0-0", "Page", "rolled back replacement");
        throw new Error("abort");
      }),
    ).rejects.toThrow();
    const [hit] = await store.read<{ n: number }>("SELECT count(*) AS n FROM replica_search WHERE replica_search MATCH 'rolled'");
    expect(hit!.n).toBe(0);
    const [{ size }] = (await store
      .read<{ size: number }>("SELECT sum(pgsize) AS size FROM dbstat WHERE name LIKE 'replica_search%' AND name != 'replica_search_entries'")
      .catch(() => [{ size: -1 }])) as { size: number }[];
    await store.checkpoint();
    await store.close();
    const key = await files.sha256(JSON.stringify([identity.canonicalOrigin, identity.instanceId, identity.accountId]));
    const dbBytes = (await stat(join(root, "accounts", key, "replica.sqlite"))).size;
    expect(text).toBeGreaterThan(10_000_000);
    expect(size === -1 || size > 1_000_000).toBe(true);
    expect(dbBytes).toBeGreaterThan(size);
    // German ß is not folded to ss by the unicode61 tokenizer, as on the server.
    const again = await new ReplicaManager(nodeSql, files).open(identity);
    const [strasse] = await again.read<{ n: number }>("SELECT count(*) AS n FROM replica_search WHERE replica_search MATCH 'strasse'");
    expect(strasse!.n).toBe(0);
    await again.close();
  }, 120_000);
});

describe("publication recovery", () => {
  test("keeps a committed publication's authored stage when its original is damaged", async () => {
    const { files } = await fixture();
    const bytes = new TextEncoder().encode("Recoverable cover bytes");
    const hash = sha(bytes);
    let stagePath = "";
    const store = await new ReplicaManager(nodeSql, {
      ...files,
      async remove(path) {
        if (path === stagePath) throw new Error("Cleanup interrupted");
        await files.remove(path);
      },
    }).open(identity);
    const stage = await store.createAuthoredFile();
    stagePath = stage.path;
    await store.appendStaging(stage.id, bytes);
    await expect(store.publishBlob(stage.id, { hash, size: bytes.length, owner: "cover", pendingUploadId: stage.id })).rejects.toThrow();
    const original = await store.originalPath(hash);
    expect(original).not.toBeNull();
    await writeFile(original!, new Uint8Array(bytes.length));
    await store.close();

    const reopened = await new ReplicaManager(nodeSql, files).open(identity);
    expect(await reopened.read("SELECT stage_id, hash FROM replica_blob_publications")).toEqual([{ stage_id: stage.id, hash }]);
    expect(await reopened.stagingSize(stage.id)).toBe(bytes.length);
    expect(new Uint8Array(await readFile(stage.path))).toEqual(bytes);
    expect(await reopened.countAuthoredStaging()).toBe(1);
    await reopened.close();
  });

  test("sweeps only day-old bare staging files without download or draft references", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const [download, draft, orphan, recent] = await Promise.all(Array.from({ length: 4 }, () => store.createStaging()));
    const staging = (id: string) => join(store.accountDirectory, "staging", id);
    for (const id of [download!, draft!, orphan!]) {
      const before = new Date(Date.now() - 172_800_000);
      await utimes(staging(id), before, before);
    }
    await store.write(function* (tx) {
      yield* tx.run({ table: "download_pages" }, "INSERT INTO download_pages(page_id, kind, generation) VALUES ('page', 'document', 'generation')");
      yield* tx.run({ table: "download_assets" }, "INSERT INTO download_assets(page_id, asset_id, size, stage) VALUES ('page', 'asset', 1, ?)", [download!]);
      yield* tx.run(
        { table: "sync_outbox" },
        "INSERT INTO sync_outbox(id, command, effect, generation, session, state) VALUES ('draft', '{}', '{}', 'generation', 'session', 'queued')",
      );
      yield* tx.run({ table: "page_cover_drafts" }, "INSERT INTO page_cover_drafts(command_id, upload_id) VALUES ('draft', ?)", [draft!]);
    });
    const paths = [download!, draft!, orphan!, recent!].map(staging);
    await store.close();
    const reopened = await new ReplicaManager(nodeSql, files).open(identity);
    expect(await Promise.all(paths.map((path) => files.exists(path)))).toEqual([true, true, false, true]);
    await reopened.close();
  });

  test("leaves provisional copies and orphan originals alone when startup cannot read their registry", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    const stage = await store.createAuthoredFile();
    const bytes = new TextEncoder().encode("Interrupted publication");
    await store.appendStaging(stage.id, bytes);
    const original = join(store.accountDirectory, "originals", sha(bytes));
    await writeFile(original, bytes);
    await store.close();
    const unreadable: SqlDriver = {
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        return {
          ...db,
          all: async (sql, args) => {
            if (sql === "SELECT hash FROM replica_blobs") throw new ReplicaError("busy", "Registry busy");
            return await db.all(sql, args);
          },
        };
      },
    };
    const warnings: unknown[] = [];
    const reopened = await new ReplicaManager(unreadable, files, replicaMigrations, { onPublicationCleanupError: (error) => warnings.push(error) }).open(
      identity,
    );
    expect(warnings).toMatchObject([{ code: "busy" }]);
    expect(await Promise.all([stage.path, stage.path + ".provisional", original].map((path) => files.exists(path)))).toEqual([true, true, true]);
    await reopened.close();
  });

  test.each(["clone", "rename", "owner", "commit", "committed", "remove-stage", "removed-stage"] as const)(
    "reconciles an interruption at %s without losing authored bytes",
    async (point) => {
      const { root, files } = await fixture();
      const bytes = new TextEncoder().encode("Pending authored original");
      const hash = sha(bytes);
      const key = sha(new TextEncoder().encode(JSON.stringify(Object.values(identity))));
      const layout = accountLayout(join(root, "accounts", key));
      let stage = "";
      let armed = false;
      const interrupt = () => {
        throw new Error("Injected publication interruption");
      };
      const fault: ReplicaFiles = {
        ...files,
        async copy(from, to, excluded) {
          await files.copy(from, to, excluded);
          if (armed && point === "clone" && to.endsWith(".publish")) interrupt();
        },
        async move(from, to) {
          await files.move(from, to);
          if (armed && point === "rename" && to === child(layout.originals, hash)) interrupt();
        },
        async remove(path) {
          if (armed && point === "remove-stage" && path === child(layout.staging, stage)) interrupt();
          await files.remove(path);
          if (armed && point === "removed-stage" && path === child(layout.staging, stage)) interrupt();
        },
      };
      const sql: SqlDriver = {
        ...nodeSql,
        async open(directory) {
          const db = await nodeSql.open(directory);
          return {
            ...db,
            async run(statement, args) {
              const result = await db.run(statement, args);
              if (armed && point === "owner" && statement.includes("INSERT INTO replica_blob_owners")) interrupt();
              return result;
            },
            async exec(statement) {
              if (armed && point === "commit" && statement === "COMMIT") interrupt();
              await db.exec(statement);
              if (armed && point === "committed" && statement === "COMMIT") interrupt();
            },
          };
        },
      };
      const store = await new ReplicaManager(sql, fault).open(identity);
      stage = await store.createStaging({ authored: true });
      await store.appendStaging(stage, bytes);
      const manifest = { hash, size: bytes.length, owner: "page", pendingUploadId: "upload" };
      armed = true;
      await expect(store.publishBlob(stage, manifest)).rejects.toThrow();
      armed = false;

      const committed = ["committed", "remove-stage", "removed-stage"].includes(point);
      if (point !== "removed-stage") expect(await store.stagingSize(stage)).toBe(bytes.length);
      expect(Boolean(await store.originalPath(hash))).toBe(committed);
      await store.close();

      const recovered = await new ReplicaManager(nodeSql, files).open(identity);
      if (committed) await expect(recovered.stagingSize(stage)).rejects.toMatchObject({ code: "file-io" });
      else expect(await recovered.stagingSize(stage)).toBe(bytes.length);
      await recovered.publishBlob(stage, manifest);
      expect(await recovered.read("SELECT refcount, hold_count FROM replica_blob_status")).toEqual([{ refcount: 1, hold_count: 1 }]);
      const path = await recovered.originalPath(hash);
      expect(await files.digest(path!)).toEqual({ hash, size: bytes.length });
      await recovered.close();
    },
  );
});

describe("safe deletion, quarantine and restore", () => {
  test("deletion checks authored staging, pending uploads and registered feature queries", async () => {
    const { files } = await fixture();
    const migrations = [
      ...replicaMigrations,
      {
        owner: "R02" as const,
        id: 105,
        statements: ["CREATE TABLE unsent_intents(id INTEGER PRIMARY KEY)"],
      },
    ];
    const manager = new ReplicaManager(nodeSql, files, migrations);
    const store = await manager.open(identity);
    manager.registerUnsentWork({ owner: "R02", query: "SELECT 1 FROM unsent_intents LIMIT 1", salvage: [{ table: "unsent_intents" }] });
    const stage = await store.createStaging({ authored: true });
    const bytes = new TextEncoder().encode("draft");
    const hash = sha(bytes);
    await store.appendStaging(stage, bytes);
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await store.publishBlob(stage, { hash, size: bytes.length, owner: "page", pendingUploadId: "upload" });
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await store.write(function* (tx) {
      yield* confirmBlobUpload(tx, hash, "upload", "server receipt");
      yield* tx.run({ table: "unsent_intents" }, "INSERT INTO unsent_intents VALUES (1)");
    });
    await store.close();
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await manager.delete(identity, { discardUnsent: true });
  });

  test("quarantine salvages recoverable authored work without writes and can re-attempt opening it", async () => {
    const { root, files } = await fixture();
    const key = sha(new TextEncoder().encode(JSON.stringify(Object.values(identity))));
    const layout = accountLayout(join(root, "quarantine", key));
    let damaged = false;
    const sql: SqlDriver = {
      ...nodeSql,
      async open(directory) {
        const db = await nodeSql.open(directory);
        const all: typeof db.all = (statement, args) =>
          damaged && statement === "PRAGMA quick_check(1)" ? Promise.reject(new Error("SQLITE_CORRUPT: injected integrity failure")) : db.all(statement, args);
        return { ...db, all };
      },
    };
    const manager = new ReplicaManager(sql, files);
    const store = await manager.open(identity);
    const bytes = new TextEncoder().encode("my original");
    const hash = sha(bytes);
    const stage = await store.createStaging({ authored: true });
    await store.appendStaging(stage, bytes);
    await store.publishBlob(stage, { hash, size: bytes.length, owner: "page", pendingUploadId: "upload" });
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "pending", bytes: documentEdit("pending"), origin: "local" }));
    await store.close();
    damaged = true;
    await expect(manager.open(identity)).rejects.toMatchObject({ code: "corrupt" });
    const digest = await files.digest(layout.database);
    const recovered = await manager.salvageQuarantined(identity);
    expect(recovered.documentUpdates.map((row) => row.operation_id)).toEqual(["pending"]);
    expect(recovered.authoredOriginals.map((row) => row.hash)).toEqual([hash]);
    expect(recovered.unreadable).toEqual([]);
    expect(await files.digest(layout.database)).toEqual(digest);
    await expect(manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    await expect(manager.retryQuarantined(identity)).rejects.toMatchObject({ code: "corrupt" });
    damaged = false;
    const reopened = await manager.retryQuarantined(identity);
    expect(await reopened.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "pending" }]);
    await reopened.close();
  });

  test.each([
    ["ENOSPC", "disk-full"],
    ["EACCES: protected data unavailable", "inaccessible"],
    ["SQLITE_BUSY", "busy"],
  ])("opening with %s preserves the namespace", async (message, expected) => {
    const { root, files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    await (await manager.open(identity)).close();
    const sql: SqlDriver = {
      ...nodeSql,
      async version() {
        throw new Error(message);
      },
    };
    await expect(new ReplicaManager(sql, files).open(identity)).rejects.toMatchObject({ code: expected });
    expect(await files.list(join(root, "quarantine"))).toEqual([]);
    await (await manager.open(identity)).close();
  });

  test("a missing device-only install marker reports a restored replica across repeated opens", async () => {
    const { root, files } = await fixture();
    const manager = new ReplicaManager(nodeSql, files);
    const store = await manager.open(identity);
    expect(store.restoredFromBackup).toBe(false);
    await store.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "preserved", bytes: documentEdit("restore"), origin: "local" }));
    await store.close();
    await files.remove(join(root, "install-id"));
    const after = new ReplicaManager(nodeSql, files);
    for (let i = 0; i < 2; i++) {
      const restored = await after.open(identity);
      expect(restored.restoredFromBackup).toBe(true);
      expect(await restored.read("SELECT operation_id FROM document_updates")).toEqual([{ operation_id: "preserved" }]);
      await restored.close();
    }
  });
});

describe("checkpoint policy", () => {
  test("a pinned snapshot allows writes above the soft limit and truncates the WAL after release", async () => {
    const { root, files } = await fixture();
    const key = sha(new TextEncoder().encode(JSON.stringify(Object.values(identity))));
    const wal = join(root, "accounts", key, "replica.sqlite-wal");
    let readStarted!: () => void;
    let resumeRead!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      resumeRead = resolve;
    });
    const sql: SqlDriver = {
      ...nodeSql,
      async open(path) {
        const db = await nodeSql.open(path);
        async function all<T extends Row>(statement: string, args?: readonly Binding[]): Promise<T[]> {
          const rows = await db.all<T>(statement, args);
          if (statement.includes("/* held WAL */")) {
            readStarted();
            await hold;
          }
          return rows;
        }
        return { ...db, all };
      },
    };
    const migrations = [
      ...replicaMigrations,
      {
        owner: "R04" as const,
        id: 307,
        statements: ["CREATE TABLE wal_probe(id INTEGER PRIMARY KEY, bytes BLOB)"],
      },
    ];
    let simulateHardLimit = false;
    let refreshes = 0;
    const store = await new ReplicaManager(
      sql,
      {
        ...files,
        size: (path) => (simulateHardLimit && path === wal ? Promise.resolve(walHardLimitBytes) : files.size(path)),
      },
      migrations,
    ).open(identity);
    const snapshot = store.readSnapshot(
      function* (tx) {
        yield* tx.all("SELECT count(*) FROM wal_probe /* held WAL */");
        return yield* tx.all("SELECT count(*) AS n FROM wal_probe");
      },
      {
        onRefreshRequested: () => {
          refreshes++;
        },
      },
    );
    await started;
    try {
      await store.write((tx) => tx.run({ table: "wal_probe" }, "INSERT INTO wal_probe VALUES (1, zeroblob(?))", [walLimitBytes + 1_048_576]));
      const size = await files.size(wal);
      expect(size).toBeGreaterThan(walLimitBytes);
      const checkpoint = await store.checkpoint();
      expect(checkpoint.checkpointed).toBeLessThan(checkpoint.log);
      for (let id = 2; id <= 5; id++) {
        await store.write((tx) => tx.run({ table: "wal_probe" }, "INSERT INTO wal_probe VALUES (?, zeroblob(65536))", [id]));
      }
      expect(await files.size(wal)).toBeGreaterThan(size);
      expect(refreshes).toBe(1);
      simulateHardLimit = true;
      await expect(store.write((tx) => tx.run({ table: "wal_probe" }, "INSERT INTO wal_probe VALUES (6, x'01')"))).rejects.toMatchObject({
        code: "wal-reader-limit",
      });
    } finally {
      resumeRead();
    }
    expect(await snapshot).toEqual([{ n: 0 }]);
    expect(await store.read("SELECT count(*) AS n FROM wal_probe")).toEqual([{ n: 5 }]);
    expect(await files.size(wal)).toBe(0);
    await store.write((tx) => tx.run({ table: "wal_probe" }, "INSERT INTO wal_probe VALUES (6, x'01')"));
    expect(await files.size(wal)).toBeLessThanOrEqual(walLimitBytes);
    await store.close();
  });

  test("SQLite failure runs synchronous generator cleanup while leaving the write rolled back", async () => {
    const { files } = await fixture();
    const store = await new ReplicaManager(nodeSql, files).open(identity);
    let cleaned = false;
    await expect(
      store.write(function* (tx) {
        try {
          yield* putSearchEntry(tx, "p", "title", "discard");
          yield* tx.run({ table: "missing" }, "INSERT INTO missing VALUES (1)");
        } finally {
          cleaned = true;
        }
      }),
    ).rejects.toThrow();
    expect(cleaned).toBe(true);
    expect(await store.read("SELECT * FROM replica_search_entries")).toEqual([]);
    await store.close();
  });
});
