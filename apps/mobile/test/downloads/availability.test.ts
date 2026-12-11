import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
// a failing test is a finding.
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { catalog, content, fixture, hash, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 60_000 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function open(options?: Parameters<typeof fixture>[1]) {
  const path = await mkdtemp(join(tmpdir(), "nibloft-zz-"));
  cleanup.push(() => removeTestTempDir(path));
  const f = await fixture(path, options);
  cleanup.push(f.close);
  return { ...f, path };
}
type F = Awaited<ReturnType<typeof open>>;
const readiness = (f: F, id: string) => f.queue.getSnapshot().pages.get(id)?.readiness;

it("a ready file stays readable offline after the 5-minute refresh starts and the network drops", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "ready" });
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  // The refresh runs; the network drops as soon as it has written its result.
  const base = f.wire.changes;
  f.wire.changes = async (...input) => {
    const response = await base(...input);
    f.network("offline");
    return response;
  };
  f.tick(5 * 60_000);
  await f.queue.settled();
  expect(await f.replica.read("SELECT manifest FROM download_pages WHERE page_id = 'file'")).toEqual([{ manifest: 1 }]);
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
  expect(readiness(f, "file")).toEqual({ status: "ready" });
});

it("readiness does not leave ready on a routine refresh (no flicker for 5,000-row sidebars)", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  const seen: string[] = [];
  const stop = f.queue.subscribe(() => seen.push(readiness(f, "file")?.status ?? "none"));
  f.tick(5 * 60_000);
  await f.queue.settled();
  stop();
  expect(seen.filter((s) => s !== "ready")).toEqual([]);
});

it("losing access to one unrelated page keeps other pages' files readable offline", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file"), page("other")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.pin({ kind: "page", id: "other" }, true);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "ready" });
  f.network("offline");
  await f.queue.settled();
  await catalog(f.replica, [space(), page("file")], "2");
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeTruthy();
});

it("a catalog change (another page renamed) does not abort a running file transfer", async () => {
  let renamed = false;
  const f = await open();
  await catalog(f.replica, [space(), page("file"), page("x")]);
  const base = f.wire.chunk;
  const flicker: string[] = [];
  f.wire.chunk = async (input, asset, offset, length) => {
    if (offset > 0 && !renamed) {
      renamed = true;
      const stop = f.queue.subscribe(() => flicker.push(f.queue.getSnapshot().paused ?? "-"));
      await catalog(f.replica, [space(), page("file"), { ...page("x"), title: "renamed" }], "2");
      stop();
    }
    return base(input, asset, offset, length);
  };
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "ready" });
  expect(flicker).not.toContain("account");
  expect(f.calls.chunks).toEqual([0, 1024 ** 2, 2 * 1024 ** 2]);
});

it("opening pages while a large file downloads does not restart the in-flight chunks", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file"), page("a"), page("b"), page("c")]);
  const base = f.wire.chunk;
  let opens = 0;
  f.wire.chunk = async (input, asset, offset, length) => {
    if (opens < 3) {
      opens++;
      await f.queue.recordOpen(["a", "b", "c"][opens - 1]!);
    }
    return base(input, asset, offset, length);
  };
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "ready" });
  expect(f.calls.chunks).toEqual([0, 1024 ** 2, 2 * 1024 ** 2]);
});

it("access lost while the verified file is being moved into place leaves no orphan original", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  const move = f.files.move;
  let fired = false;
  f.files.move = async (from, to) => {
    await move(from, to);
    if (!fired && to.includes("/originals/")) {
      fired = true;
      await catalog(f.replica, [space()], "2");
    }
  };
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  const { finishFilePurges } = await import("../../src/sync/catalog");
  await finishFilePurges(f.replica);
  f.queue.wake();
  await f.queue.settled();
  const accounts = join(f.path, "accounts");
  const [partition] = await readdir(accounts);
  const originals = await readdir(join(accounts, partition!, "originals"));
  const blobs = await f.replica.read("SELECT hash FROM replica_blobs");
  expect(fired).toBe(true);
  expect(blobs).toEqual([]);
  expect(originals.filter((name) => name === hash(content))).toEqual([]);
});
