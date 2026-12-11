import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { catalog, content, fixture, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 120_000 });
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

it("a server that fails the 5-minute change check is not polled every second", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc")]);
  await f.queue.pin({ kind: "page", id: "doc" }, true);
  await f.queue.settled();
  let calls = 0;
  f.wire.changes = async () => {
    calls++;
    throw new ConnectionError("server_error", { status: 503, retryAfterMs: 8_000 });
  };
  f.tick(5 * 60_000);
  await f.queue.settled();
  f.tick(7_999);
  await f.queue.settled();
  expect(calls).toBe(1);
  f.tick(1);
  await f.queue.settled();
  expect(calls).toBe(2);
  for (let i = 0; i < 60; i++) {
    f.tick(1_000);
    await f.queue.settled();
  }
  expect(calls).toBeLessThan(10);
  expect(readiness(f, "doc")).toEqual({ status: "ready" });
});

it("a pinned page that is trashed and restored stays pinned", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("doc"), page("x")]);
  await f.queue.pin({ kind: "page", id: "doc" }, true);
  await f.queue.settled();
  await catalog(f.replica, [space(), page("x")], "2");
  await f.queue.settled();
  expect(await f.replica.read("SELECT dormant_at FROM download_pins")).toEqual([{ dormant_at: now }]);
  expect(await f.queue.readDocument("doc")).toBeNull();
  await catalog(f.replica, [space(), page("doc"), page("x")], "3");
  await f.queue.settled();
  expect(await f.replica.read("SELECT kind, id, dormant_at FROM download_pins")).toEqual([{ kind: "page", id: "doc", dormant_at: null }]);
  expect(f.queue.getSnapshot().pins).toEqual([{ kind: "page", id: "doc", dormant_at: null }]);
  expect(readiness(f, "doc")).toEqual({ status: "ready" });
  expect(f.calls.bodies).toEqual(["doc", "doc"]);
});

it("a download does not take the device's last free bytes", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.settings({ automatic: true, wifiOnly: true, budget: 1024 ** 3 });
  f.disk(content.length + 2);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().paused).toBe("free_space");
  expect(readiness(f, "file")).toEqual({ status: "queued", paused: "free_space" });
  expect(f.calls.bodies).toEqual([]);
  f.disk(1024 ** 3 + content.length + 4096);
  f.tick(15_000);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "ready" });
});

it("a permanently unsupported body is not retried in a loop", async () => {
  const f = await open();
  await catalog(f.replica, [space(), { ...page("db"), kind: "database" } as never]);
  let manifests = 0;
  const base = f.wire.manifest;
  f.wire.manifest = async (input) => {
    manifests++;
    return base(input);
  };
  await f.queue.pin({ kind: "page", id: "db" }, true);
  await f.queue.settled();
  for (let i = 0; i < 20; i++) {
    f.tick(60_000);
    await f.queue.settled();
  }
  const [row] = await f.replica.read<{ attempts: number }>("SELECT attempts FROM download_pages WHERE page_id = 'db'");
  expect(row?.attempts).toBe(1);
  expect(manifests).toBe(1);
});

it("network backoff on a failing file grows and stays bounded over an hour", async () => {
  const f = await open();
  await catalog(f.replica, [space(), page("file")]);
  f.wire.chunk = async () => {
    f.calls.chunks.push(-1);
    throw new ConnectionError("server_error", { status: 503 });
  };
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  for (let i = 0; i < 360; i++) {
    f.tick(10_000);
    await f.queue.settled();
  }
  expect(f.calls.chunks.length).toBeLessThan(30);
});
