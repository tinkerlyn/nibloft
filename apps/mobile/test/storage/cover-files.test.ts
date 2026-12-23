import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { confirmBlobUpload, releaseBlobOwner } from "../../src/storage/base/blobs";
import { ReplicaManager } from "../../src/storage/manager";
import { coverSpoolLifetimeMs, type Replica } from "../../src/storage/replica";
import { nodeFiles, nodeSql } from "./node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const identity = { canonicalOrigin: "https://example.test", instanceId: "0".repeat(32), accountId: "account-a" };
const bytes = Buffer.from("cover picture bytes");
const hash = createHash("sha256").update(bytes).digest("hex");
const roots: string[] = [];
const open: Replica[] = [];

afterEach(async () => {
  for (const replica of open.splice(0)) await replica.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A replica whose file layer remembers the last backup policy applied to each path (true: excluded). */
async function replicaFixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-cover-files-"));
  roots.push(root);
  const files = nodeFiles(root);
  const excluded = new Map<string, boolean>();
  const tracked = { ...files, protect: async (path: string, exclude: boolean) => (await files.protect(path, exclude), void excluded.set(path, exclude)) };
  const manager = new ReplicaManager(nodeSql, tracked);
  const start = async () => {
    const replica = await manager.open(identity);
    open.push(replica);
    return replica;
  };
  return { files, excluded, start, replica: await start() };
}

async function download(replica: Replica, pageId: string) {
  const stage = await replica.createStaging();
  await replica.appendStaging(stage, bytes);
  await replica.publishBlob(stage, { hash, size: bytes.length, owner: "download:" + pageId });
}

/** A cover draft publishing the same picture, as `SyncEngine.enqueueCover` does. */
async function coverDraft(replica: Replica) {
  const { id, path } = await replica.createAuthoredFile();
  await writeFile(path, bytes);
  await replica.publishBlob(id, { hash, size: bytes.length, owner: "cover:" + id, pendingUploadId: id });
  return id;
}

/** What the `release_page_cover_file` trigger and the following file purge do once a cover draft is settled. */
async function releaseCover(replica: Replica, uploadId: string) {
  await replica.write(function* (tx) {
    yield* confirmBlobUpload(tx, hash, uploadId, "sent");
    yield* releaseBlobOwner(tx, hash, "cover:" + uploadId);
  });
  return replica.collectBlob(hash);
}

const backedUp = async (replica: Replica) =>
  (await replica.read<{ backed_up: number }>("SELECT backed_up FROM replica_blobs WHERE hash = ?", [hash]))[0]?.backed_up;

it("excludes a downloaded original from backup again once the cover draft that shared it lets go", async () => {
  const { files, excluded, replica } = await replicaFixture();
  await download(replica, "page-a");
  const original = (await replica.originalPath(hash))!;
  const marker = join(dirname(dirname(original)), "authored", hash);
  expect(excluded.get(original)).toBe(true);

  const upload = await coverDraft(replica);
  expect(excluded.get(original)).toBe(false);
  expect(await backedUp(replica)).toBe(1);
  expect(await files.exists(marker)).toBe(true);

  expect(await releaseCover(replica, upload)).toBe(false);
  expect(excluded.get(original)).toBe(true);
  expect(await backedUp(replica)).toBe(0);
  expect(await files.exists(marker)).toBe(false);
  expect(await replica.originalPath(hash)).toBe(original);
  expect(await files.exists(original)).toBe(true);
});

it("keeps the shared original in backup while another authored draft still owns it", async () => {
  const { excluded, replica } = await replicaFixture();
  await download(replica, "page-a");
  const first = await coverDraft(replica);
  const second = await coverDraft(replica);
  const original = (await replica.originalPath(hash))!;

  expect(await releaseCover(replica, first)).toBe(false);
  expect(excluded.get(original)).toBe(false);
  expect(await backedUp(replica)).toBe(1);

  // A pending upload is authored work even after its owner row is gone.
  await replica.write((tx) => releaseBlobOwner(tx, hash, "cover:" + second));
  expect(await replica.collectBlob(hash)).toBe(false);
  expect(excluded.get(original)).toBe(false);
  expect(await backedUp(replica)).toBe(1);

  await replica.write((tx) => confirmBlobUpload(tx, hash, second, "sent"));
  expect(await replica.collectBlob(hash)).toBe(false);
  expect(excluded.get(original)).toBe(true);
  expect(await backedUp(replica)).toBe(0);
});

it("removes an abandoned cover upload body at startup and leaves one an upload may still use", async () => {
  const { files, start, replica } = await replicaFixture();
  await download(replica, "page-a");
  const upload = await coverDraft(replica);
  const original = (await replica.originalPath(hash))!;
  const caches = join(dirname(dirname(original)), "caches");
  const abandoned = join(caches, "cover-" + randomUUID());
  const inUse = join(caches, "cover-" + randomUUID());
  const otherCache = join(caches, "preview-" + randomUUID());
  const old = (Date.now() - coverSpoolLifetimeMs - 60_000) / 1000;
  for (const path of [abandoned, inUse, otherCache]) await writeFile(path, "multipart body");
  for (const path of [abandoned, otherCache]) await utimes(path, old, old);
  await replica.close();

  const reopened = await start();
  expect(await files.exists(abandoned)).toBe(false);
  expect(await files.exists(inUse)).toBe(true);
  expect(await files.exists(otherCache)).toBe(true);
  // The kept draft's picture is an original, never a spool.
  expect(await reopened.originalPath(hash)).toBe(original);
  expect(await reopened.read("SELECT owner FROM replica_blob_owners ORDER BY owner")).toEqual([{ owner: "cover:" + upload }, { owner: "download:page-a" }]);
});
