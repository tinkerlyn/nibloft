import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendDocumentUpdate } from "../../src/storage";
import { downloadView, emptyView, freeSpaceFloor, planDownloads, recentWindow } from "../../src/downloads/model";
import { readData } from "../../src/downloads/store";
import { markReset } from "../../src/sync/catalog";
import { cacheCopy, catalog, content, fixture, hash, now, page, space } from "./fixtures";
import { independentAsset, linkedAsset, linkedAttachment } from "./linked-attachment";

vi.setConfig({ testTimeout: 45_000 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function open(options?: Parameters<typeof fixture>[1]) {
  const path = await mkdtemp(join(tmpdir(), "nibloft-r04-review-"));
  cleanup.push(() => removeTestTempDir(path));
  const f = await fixture(path, options);
  cleanup.push(f.close);
  return f;
}
const item = { id: "shared", hash: hash(content), size: content.length, reason: null };

it("revokes overlapping attachment IDs only, and independently reauthorizes them on a new manifest", async () => {
  const f = await open({ wire: { manifest: async ({ pageId }) => [{ ...item, id: pageId === "different" ? "independent" : item.id }] } });
  await catalog(f.replica, [space(), page("removed"), page("retained"), page("different")]);
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  expect(f.calls.chunks).toHaveLength(3);
  const old = await f.queue.readAsset("different", "independent");
  expect(old).toBeTruthy();
  f.network("offline");
  await f.queue.settled();
  await catalog(f.replica, [space(), page("retained"), page("different")], "2");
  await f.replica.write((tx) => markReset(tx, "access_changed"));
  await f.queue.settled();
  expect(await f.queue.readAsset("removed", item.id)).toBeNull();
  expect(await f.queue.readAsset("retained", item.id)).toBeNull();
  expect(await f.queue.readAsset("different", "independent")).toBe(old);
  expect(await f.queue.readDocument("different")).toBeTruthy();
  expect(f.queue.getStatuses().get("retained")).not.toBe("ready");
  expect(f.queue.getStatuses().get("different")).toBe("ready");
  await catalog(f.replica, [space(), page("retained"), page("different")], "3");
  f.network("wifi");
  await f.queue.settled();
  expect(await f.queue.readAsset("retained", item.id)).toBeTruthy();
  expect(f.calls.chunks).toHaveLength(3);
});

it("keeps a linked grant pending across a late manifest and cold reopen until a fresh manifest repairs it", async () => {
  const f = await open();
  const body = linkedAttachment(f);
  const owner = page("owner", "A");
  const remaining = [space("A"), space("C"), page("linked", "C"), page("independent", "C")];
  const frames = [owner, ...remaining];
  await catalog(f.replica, frames);
  for (const id of ["owner", "linked", "independent"]) await f.queue.pin({ kind: "page", id }, true);
  await f.queue.settled();
  expect(f.calls.chunks).toHaveLength(3);
  expect(await f.replica.read("SELECT dependencies, required_assets FROM download_pages WHERE page_id = 'linked'")).toEqual([
    { dependencies: "[]", required_assets: JSON.stringify([linkedAsset.id]) },
  ]);
  const path = await f.queue.readAsset("independent", independentAsset.id);
  expect(path).toBeTruthy();

  const old = Promise.withResolvers<void>();
  const fresh = Promise.withResolvers<void>();
  const releaseOld = Promise.withResolvers<void>();
  const releaseFresh = Promise.withResolvers<void>();
  const manifest = f.wire.manifest;
  let requests = 0;
  f.wire.manifest = async (request) => {
    if (request.pageId !== "linked") return manifest(request);
    if (++requests === 1) {
      old.resolve();
      await releaseOld.promise;
      return [];
    }
    fresh.resolve();
    await releaseFresh.promise;
    return manifest(request);
  };
  const pending = (device: typeof f) =>
    device.replica.read(
      `SELECT grant_pending, verified, manifest_due, completed_at
       FROM download_assets JOIN download_pages USING (page_id) WHERE page_id = 'linked'`,
    );
  const stale = [{ grant_pending: 1, verified: 1, manifest_due: 1, completed_at: now }];
  try {
    await f.queue.retry("linked");
    await old.promise;
    await catalog(f.replica, remaining, "2");
    await catalog(f.replica, frames, "3");
    releaseOld.resolve();
    await fresh.promise;
    expect(await pending(f)).toEqual(stale);
    expect(await f.queue.readAsset("linked", linkedAsset.id)).toBeNull();
    expect(await f.queue.readAsset("independent", independentAsset.id)).toBe(path);
    expect(f.queue.getStatuses().get("linked")).not.toBe("ready");
  } finally {
    f.network("offline");
    releaseOld.resolve();
    releaseFresh.resolve();
    await f.queue.settled();
  }
  await f.close();
  const cold = await fixture(await f.files.root(), { at: now + 60_000 });
  cleanup.push(cold.close);
  linkedAttachment(cold);
  cold.network("offline");
  await cold.queue.settled();
  expect(await pending(cold)).toEqual(stale);
  expect(await cold.queue.readDocument("linked")).toMatchObject({ body });
  expect(await cold.queue.readAsset("linked", linkedAsset.id)).toBeNull();
  expect(await cold.queue.readAsset("independent", independentAsset.id)).toBe(path);
  expect(cold.queue.getSnapshot().pages.get("linked")?.copy).toMatchObject({
    updatedAt: now,
    used: body.length + linkedAsset.size,
    readiness: { status: "queued", paused: "offline" },
  });
  expect(cold.calls).toEqual({ bodies: [], changes: [], manifests: [], chunks: [] });

  cold.network("wifi");
  await cold.queue.settled();
  expect(await pending(cold)).toEqual([{ grant_pending: 0, verified: 1, manifest_due: 0, completed_at: now }]);
  expect(await cold.queue.readAsset("linked", linkedAsset.id)).toBe(path);
  expect(cold.queue.getStatuses().get("linked")).toBe("ready");
  expect(cold.calls.manifests.filter((id) => id !== "owner")).toEqual(["linked"]);
  expect(cold.calls.chunks).toHaveLength(0);
});

it("a newer verified body retains its last authorized file until the manifest arrives", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  f.setVersion("2");
  const fetchManifest = f.wire.manifest;
  f.wire.manifest = async (input) => {
    f.network("offline");
    return fetchManifest(input);
  };
  f.tick(300_000);
  await f.queue.settled();
  expect(await f.queue.readDocument("file")).toMatchObject({ version: "2" });
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  expect(f.queue.getSnapshot().pages.get("file")?.readiness.status).toBe("ready");
});

it("an expired dormant pin gives no access and does not become active again", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  await catalog(f.replica, [space()], "2");
  await f.queue.settled();
  expect(f.queue.getSnapshot().pins).toEqual([]);
  expect(await f.queue.readDocument("file")).toBeNull();
  const writes = vi.spyOn(f.replica, "write");
  f.tick(recentWindow + 60_000);
  await f.queue.settled();
  expect(writes.mock.calls.length).toBeLessThan(5);
  expect(await f.replica.read("SELECT id FROM download_pins")).toEqual([]);
  await catalog(f.replica, [space(), page("file")], "3");
  await f.queue.settled();
  expect(f.queue.getSnapshot().pins).toEqual([]);
  expect(f.calls.bodies).toEqual(["file"]);
});

it("ignores an expired dormant pin for a restored page before the cleanup write", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  await f.queue.settled();
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind, id, dormant_at) VALUES ('page', 'doc', ?)", [now - recentWindow]);
  });
  const data = await f.replica.readSnapshot((tx) => readData(tx, now));
  expect(data.pins).toEqual([]);
  expect(planDownloads(data).selected.has("doc")).toBe(false);
});

it("never selects or schedules a future-dated visit", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  const data = await f.replica.readSnapshot((tx) => readData(tx, now));
  const visits = new Map([["doc", { at: now + 365 * 86_400_000, removed: false, budgetEvicted: false }]]);
  const plan = planDownloads({ ...data, visits });
  expect(plan.selected.has("doc")).toBe(false);
  expect(plan.next).toBe(Infinity);
});

it("continues showing ready while an already verified page has active download progress", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  const data = await f.replica.readSnapshot((tx) => readData(tx, now));
  const view = downloadView(data, planDownloads(data), emptyView, [{ pageId: "file", bytes: 1 }]);
  expect(view.pages.get("file")?.readiness).toEqual({ status: "ready" });
});

it("clamps an explicit future timestamp and normalizes persisted future dates after a backwards clock change", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.recordOpen("file", now + 365 * 86_400_000);
  await f.queue.settled();
  expect(await f.replica.read("SELECT opened_at FROM download_visits")).toEqual([{ opened_at: now }]);
  f.tick(-40 * 86_400_000);
  await f.queue.settled();
  expect(await f.replica.read("SELECT opened_at FROM download_visits")).toEqual([{ opened_at: now - 40 * 86_400_000 }]);
  f.tick(recentWindow + 1);
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeNull();
});

it("makes room for explicit reading and prioritizes pins and unsent pages over old copies", async () => {
  const f = await open();
  await catalog(f.replica, [space(), ...["old", "new", "pin", "draft", "third"].map((id) => page(id))]);
  await f.queue.settings({ budget: 6, wifiOnly: true });
  await f.queue.pin({ kind: "page", id: "pin" }, true);
  await cacheCopy(f, "draft");
  await f.queue.settled();
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "draft", operationId: "local", origin: "local", bytes: Uint8Array.of(0, 0) }));
  f.tick(1);
  await cacheCopy(f, "old");
  await f.queue.settled();
  expect(await f.queue.readDocument("old")).toBeTruthy();
  f.tick(1);
  f.queue.openReader("new").load();
  await f.queue.settled();
  expect(await f.queue.readDocument("old")).toBeNull();
  expect(await f.queue.readDocument("new")).toBeTruthy();
  expect(await f.queue.readDocument("pin")).toBeTruthy();
  expect(await f.queue.readDocument("draft")).toBeTruthy();
  expect(f.calls.bodies.filter((id) => id === "old")).toHaveLength(1);
  await f.queue.settings({ budget: 0, wifiOnly: true });
  await f.queue.pin({ kind: "page", id: "third" }, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().paused).toBe("budget");
  expect(f.queue.getSnapshot().pinnedBytes).toBe(4);
  expect(await f.queue.readDocument("pin")).toBeTruthy();
});

it("keeps a still-selected quote's required source under budget pressure", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("quote"), page("source"), page("candidate")]);
  await f.queue.settings({ budget: 4, wifiOnly: true });
  f.queue.openReader("quote").load();
  await f.queue.settled();
  expect(f.queue.getStatuses().get("quote")).toBe("ready");
  const failed = vi.fn();
  f.queue.openReader("candidate", failed).load();
  await f.queue.settled();
  expect(await f.queue.readDocument("source")).toBeTruthy();
  expect(f.queue.getStatuses().get("quote")).toBe("ready");
  expect(failed).toHaveBeenCalledWith("budget");
  expect(f.queue.getSnapshot().pages.has("candidate")).toBe(false);
});

it("a second reader cannot evict the first reader", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("newer"), page("older")]);
  await f.queue.settings({ budget: 2, wifiOnly: true });
  f.queue.openReader("newer").load();
  await f.queue.settled();
  const failed = vi.fn();
  f.queue.openReader("older", failed).load();
  await f.queue.settled();
  expect(await f.queue.readDocument("newer")).toBeTruthy();
  expect(failed).toHaveBeenCalledWith("budget");
  expect(f.queue.getSnapshot().pages.has("older")).toBe(false);
});

it("keeps a confirmed clean removal guarded against a concurrent unsent edit", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("draft")]);
  await f.queue.pin({ kind: "page", id: "draft" }, true);
  await f.queue.settled();
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "draft", operationId: "draft", origin: "local", bytes: Uint8Array.of(0, 0) }));
  await expect(f.queue.removeDownloads({ kind: "page", id: "draft" })).rejects.toMatchObject({ reason: "unsent" });
  expect(await f.queue.readDocument("draft")).toBeTruthy();
});

it("opens files with unchanged fingerprints without hashing and refuses a same-size, same-mtime replacement", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  const digest = vi.spyOn(f.files, "digest");
  const path = (await f.queue.readAsset("file", "file"))!;
  expect(path).toBeTruthy();
  expect(await f.queue.readAsset("file", "file")).toBe(path);
  expect(digest).toHaveBeenCalledTimes(0);
  const { stat } = await import("node:fs/promises");
  const before = await stat(path);
  f.network("offline");
  await f.queue.settled();
  await writeFile(path, new Uint8Array(content.length));
  await utimes(path, before.atime, before.mtime);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(digest).toHaveBeenCalledTimes(1);
});

it("rejects a truncated file by its fingerprint size before hashing", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  await f.queue.integrityCheck(false);
  const path = await f.queue.readAsset("file", "file");
  expect(path).toBeTruthy();
  f.network("offline");
  await f.queue.settled();
  await writeFile(path!, Uint8Array.of(0));
  const digest = vi.spyOn(f.files, "digest");
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(digest).not.toHaveBeenCalled();
});

it("opens independently of a background integrity pass and schedules at most one automatic pass per week", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  await f.queue.integrityCheck(false);
  const ordinaryDigest = f.files.digest.bind(f.files);
  const digest = vi.spyOn(f.files, "digest");
  await f.queue.integrityCheck(false);
  expect(digest).not.toHaveBeenCalled();
  let finish!: () => void;
  let started!: () => void;
  const startedHashing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  digest.mockImplementation(async (path) => {
    started();
    await held;
    return ordinaryDigest(path);
  });
  const sweep = f.queue.integrityCheck();
  await startedHashing;
  try {
    expect(await f.queue.readAsset("file", "file")).toBeTruthy();
    expect(digest).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    await sweep;
  }
});

it("rechecks authorization after waiting for file validation", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  const original = f.files.digest.bind(f.files);
  const path = (await f.queue.readAsset("file", "file"))!;
  await writeFile(path, content);
  let removed = false;
  f.files.digest = async (path) => {
    const found = await original(path);
    if (!removed) {
      removed = true;
      await catalog(f.replica, [space()], "2");
    }
    return found;
  };
  expect(await f.queue.readAsset("file", "file")).toBeNull();
});

it("keeps the status map unchanged across byte, disk and catalog-title updates", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  const statuses = f.queue.getStatuses();
  const updates = vi.fn();
  const unsubscribe = f.queue.subscribeStatuses(updates);
  await catalog(f.replica, [space(), { ...page("file"), title: "Renamed" }], "2");
  f.network("metered");
  await f.queue.settled();
  expect(f.queue.getStatuses()).toBe(statuses);
  expect(updates).not.toHaveBeenCalled();
  expect(statuses.get("file")).toBe("ready");
  unsubscribe();
});

it("stops an active transfer when the iPad falls below its disk floor", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  const chunk = f.wire.chunk;
  f.wire.chunk = async (req, asset, offset, length) => {
    if (offset > 0) f.disk(freeSpaceFloor);
    return chunk(req, asset, offset, length);
  };
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().paused).toBe("free_space");
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(await f.replica.read("SELECT staged_bytes FROM download_assets")).toEqual([{ staged_bytes: 1024 ** 2 }]);
});

it("does not start a file unless its remaining bytes fit above the disk floor", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  f.disk(freeSpaceFloor + 1_500_000);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["file"]);
  expect(f.calls.chunks).toEqual([]);
  expect(f.queue.getSnapshot().paused).toBe("free_space");
  expect(f.queue.getSnapshot().pages.get("file")?.readiness).toEqual({ status: "incomplete", reason: "free_space" });
});

it("counts the bytes reserved by concurrent files toward the disk floor", async () => {
  const f = await open();
  const payloads = { one: Buffer.alloc(1024, 1), two: Buffer.alloc(1024, 2) };
  const payload = (id: string) => payloads[id as keyof typeof payloads];
  f.wire.manifest = async ({ pageId }) => [{ id: pageId, hash: hash(payload(pageId)), size: 1024, reason: null }];
  const started: string[] = [];
  let release!: () => void;
  const reserved = new Promise<void>((resolve) => (release = resolve));
  f.wire.chunk = async ({ pageId }) => {
    started.push(pageId);
    await reserved;
    return { bytes: payload(pageId), restart: false };
  };
  await catalog(f.replica, [space(), page("one"), page("two")]);
  f.disk(freeSpaceFloor + 1500);
  try {
    await f.queue.pin({ kind: "space", id: "w" }, true);
    await vi.waitFor(
      async () => {
        const failures = await f.replica.read("SELECT page_id FROM download_assets WHERE reason = 'free_space'");
        expect(started.length === 2 || failures.length === 1).toBe(true);
      },
      { timeout: 10_000 },
    );
  } finally {
    release();
  }
  await f.queue.settled();
  expect(started).toHaveLength(1);
  expect(f.queue.getSnapshot().paused).toBe("free_space");
  const refused = started[0] === "one" ? "two" : "one";
  expect(f.queue.getSnapshot().pages.get(refused)?.readiness).toEqual({ status: "incomplete", reason: "free_space" });
});

it("pauses before fetching a non-file body if only one byte remains above the floor", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  f.disk(freeSpaceFloor + 1);
  await f.queue.pin({ kind: "page", id: "doc" }, true);
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  expect(f.queue.getSnapshot().pages.get("doc")?.readiness).toEqual({ status: "incomplete", reason: "free_space" });
});

it("hides old-generation data when the server reports a generation change", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  await f.replica.write((tx) => markReset(tx, "generation_changed"));
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(await f.queue.readDocument("file")).toBeNull();
});

it("discards a manifest response captured before a grant removal completed", async () => {
  const f = await open();
  let requests = 0;
  f.wire.manifest = async () => {
    requests++;
    if (requests === 1) {
      await catalog(f.replica, [space(), page("file")], "2");
      return [item];
    }
    return [];
  };
  await catalog(f.replica, [space(), page("source"), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(requests).toBe(2);
  expect(await f.queue.readAsset("file", item.id)).toBeNull();
  expect(f.calls.chunks).toHaveLength(0);
});
