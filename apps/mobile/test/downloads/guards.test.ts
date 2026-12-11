import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { planDownloads } from "../../src/downloads/model";
import { removeAsset } from "../../src/downloads/purge";
import { DownloadFenced, fence, readData } from "../../src/downloads/store";
import { catalog, content, fixture, generation, hash, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 45_000 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function open() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-r04-guards-"));
  cleanup.push(() => removeTestTempDir(root));
  const f = await fixture(root);
  cleanup.push(f.close);
  return f;
}
async function pinFile(f: Awaited<ReturnType<typeof open>>) {
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
}

it("keeps backup-restored bodies and files hidden even when their rows still exist", async () => {
  const f = await open();
  await pinFile(f);
  expect(await f.queue.readDocument("file")).toBeTruthy();
  const restored = vi.spyOn(f.replica, "restoredFromBackup", "get").mockReturnValue(true);
  try {
    expect(await f.queue.readDocument("file")).toBeNull();
    expect(await f.queue.readAsset("file", "file")).toBeNull();
    await expect(f.queue.recordOpen("file")).rejects.toBeInstanceOf(DownloadFenced);
  } finally {
    restored.mockRestore();
  }
});

it("checks the recovery row in a Document read independently of the view", async () => {
  const f = await open();
  await pinFile(f);
  await f.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'sign_out', 'purge')"));
  expect(await f.replica.read("SELECT page_id FROM download_pages")).toEqual([{ page_id: "file" }]);
  expect(await f.queue.readDocument("file")).toBeNull();
});

it("refuses a failed body adapter verification before committing any payload", async () => {
  const f = await open();
  f.wire.bodies.get("document")!.verify = () => false;
  await pinFile(f);
  expect(await f.queue.readDocument("file")).toBeNull();
  expect(f.queue.getSnapshot().pages.get("file")?.readiness).toEqual({ status: "incomplete", reason: "integrity" });
});

it("fences an asset whose manifest row went away just before publication", async () => {
  const f = await open();
  const move = f.files.move;
  let removed = false;
  f.files.move = async (from, to) => {
    await move(from, to);
    if (!to.includes("/originals/") || removed) return;
    removed = true;
    const [row] = await f.replica.read<{ stage: string }>("SELECT stage FROM download_assets WHERE asset_id = 'file'");
    await f.replica.write((tx) => removeAsset(tx, "file", "file", hash(content), row!.stage));
  };
  await pinFile(f);
  expect(removed).toBe(true);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(await f.replica.read("SELECT * FROM replica_blobs")).toEqual([]);
});

it("discards an oversized stage without attempting publication", async () => {
  const f = await open();
  const chunk = f.wire.chunk;
  let changed = false;
  f.wire.chunk = async (input, asset, offset, length) => {
    if (!changed) {
      changed = true;
      throw new Error("Interrupted");
    }
    return chunk(input, asset, offset, length);
  };
  await pinFile(f);
  const [row] = await f.replica.read<{ stage: string }>("SELECT stage FROM download_assets WHERE asset_id = 'file'");
  await f.replica.appendStaging(row!.stage, new Uint8Array(content.length + 1));
  const publish = vi.spyOn(f.replica, "publishBlob");
  f.tick(1_000);
  await f.queue.settled();
  expect(publish).not.toHaveBeenCalled();
  expect(f.queue.getSnapshot().pages.get("file")?.readiness).toEqual({ status: "incomplete", reason: "integrity" });
  f.tick(2_000);
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
});

it("rejects a write fence for a missing page in an otherwise authorized catalog", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("exists")]);
  await expect(f.replica.write((tx) => fence(tx, generation, "missing"))).rejects.toBeInstanceOf(DownloadFenced);
  await expect(f.replica.write((tx) => fence(tx, generation, "exists"))).resolves.toBeUndefined();
});

it.each(["generation", "kind"] as const)("does not follow dependencies from a cached body with an old %s", async (field) => {
  const f = await open();
  await catalog(f.replica, [space(), page("quote"), page("source")]);
  await f.queue.pin({ kind: "page", id: "quote" }, true);
  await f.queue.settled();
  const data = await f.replica.readSnapshot((tx) => readData(tx, now));
  const quote = data.stored.get("quote")!;
  data.stored = new Map(data.stored).set("quote", { ...quote, [field]: field === "generation" ? "other" : "notebook" });
  expect(planDownloads(data).selected).toEqual(new Set(["quote"]));
});

it("preserves a same-page hash owner when one of its verified asset aliases is removed", async () => {
  const f = await open();
  const object = { hash: hash(content), size: content.length, reason: null };
  f.wire.manifest = async () => [
    { id: "one", ...object },
    { id: "two", ...object },
  ];
  await pinFile(f);
  expect(f.calls.chunks).toHaveLength(3);
  const original = await f.queue.readAsset("file", "two");
  await f.replica.write((tx) => removeAsset(tx, "file", "one", object.hash, null));
  expect(await f.replica.read("SELECT owner FROM replica_blob_owners WHERE hash = ?", [object.hash])).toEqual([{ owner: "download:file" }]);
  expect(await f.queue.readAsset("file", "two")).toBe(original);
});

it("never resumes an authored stage as a download", async () => {
  const f = await open();
  const stage = await f.replica.createStaging({ authored: true });
  await f.replica.appendStaging(stage, Uint8Array.of(9));
  await expect(f.replica.createStaging({ resumeId: stage })).rejects.toMatchObject({ code: "pending-work" });
  expect(await f.replica.stagingSize(stage)).toBe(1);
});

it("requires a download commit callback before replacing a bad registered original", async () => {
  const f = await open();
  await pinFile(f);
  const path = (await f.queue.readAsset("file", "file"))!;
  await writeFile(path, new Uint8Array(content.length));
  const id = await f.replica.createStaging();
  await f.replica.appendStaging(id, content);
  await expect(f.replica.publishBlob(id, { hash: hash(content), size: content.length, owner: "ordinary" })).rejects.toMatchObject({ code: "blob-integrity" });
});

it("does not turn a fenced operation into a persistent retry failure", async () => {
  const f = await open();
  const fetch = f.wire.bodies.get("document")!.fetch;
  let first = true;
  f.wire.bodies.get("document")!.fetch = async (input) => {
    if (first) {
      first = false;
      throw new DownloadFenced();
    }
    return fetch(input);
  };
  await pinFile(f);
  expect(f.queue.getSnapshot().pages.get("file")?.readiness).toEqual({ status: "ready" });
});
