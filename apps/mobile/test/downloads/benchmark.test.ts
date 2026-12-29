import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MOBILE_ASSET_DOWNLOADS_PER_MINUTE } from "../../src/reuse/contracts";
import { catalog, fixture, generation, hash, page, space } from "./fixtures";

const workers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of workers.splice(0).reverse()) await stop();
});
async function open(...args: [Parameters<typeof fixture>[1]?]) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-r04-bench-"));
  workers.push(() => removeTestTempDir(root));
  const f = await fixture(root, args[0]);
  workers.push(f.close);
  return f;
}

it("benchmarks a 200-file Document with at most three active transfers", async () => {
  const files = Array.from({ length: 200 }, (_, id) => {
    const data = Buffer.alloc(16 * 1024, id);
    return { id: String(id), hash: hash(data), size: data.length, reason: null, data };
  });
  let active = 0;
  let peak = 0;
  let started = 0;
  let release = () => {};
  const threeStarted = new Promise<void>((resolve) => (release = resolve));
  const f = await open({
    wire: {
      manifest: async () => files,
      async chunk(_input, asset) {
        peak = Math.max(peak, ++active);
        started++;
        // The first three wait for each other, as on a busy machine they do not all start within 2 ms. If fewer than
        // three ever start, they go on after a while and the peak says so.
        if (started === 1) setTimeout(release, 10_000);
        if (started === 3) release();
        if (started <= 3) await threeStarted;
        await new Promise((resolve) => setTimeout(resolve, 2));
        active--;
        return { bytes: files[Number(asset.id)]!.data, restart: false };
      },
    },
  });
  await catalog(f.replica, [space(), page("file")]);
  const start = performance.now();
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  // The queue stops short of the files the server allows in a minute, and goes on by itself in the next one.
  expect(started).toBeGreaterThanOrEqual(100);
  expect(started).toBeLessThan(MOBILE_ASSET_DOWNLOADS_PER_MINUTE);
  f.tick(61_000);
  await f.queue.settled();
  const elapsed = (performance.now() - start) / 1000;
  expect(f.queue.getSnapshot().pages.get("file")?.readiness).toEqual({ status: "ready" });
  expect(f.queue.getSnapshot().account.used).toBe(200 * 16 * 1024 + 2);
  expect(peak).toBe(3);
  console.info(`R04 200-file Node fixture: ${elapsed.toFixed(3)} s, ${(200 / elapsed).toFixed(1)} files/s, peak ${peak}`);
}, 150_000);

it("benchmarks durable eviction of 10,000 expired entries and leaves all catalog frames", async () => {
  const f = await open();
  const ids = Array.from({ length: 10_000 }, (_, i) => "old-" + i);
  await catalog(f.replica, [space(), ...ids.map((id) => page(id))]);
  await f.replica.write(function* (tx) {
    yield* tx.run(
      { table: "download_pages" },
      `INSERT INTO download_pages(page_id, kind, generation, version, bytes, manifest)
      SELECT value, 'document', ?, '1', 42, 1 FROM json_each(?)`,
      [generation, JSON.stringify(ids)],
    );
  });
  const start = performance.now();
  f.queue.wake();
  await f.queue.settled();
  const elapsed = performance.now() - start;
  expect(await f.replica.read("SELECT count(*) AS count FROM download_pages")).toEqual([{ count: 0 }]);
  expect(await f.replica.read("SELECT count(*) AS count FROM sync_frames")).toEqual([{ count: 10_002 }]);
  console.info(`R04 10,000-entry Node eviction: ${elapsed.toFixed(1)} ms`);
}, 90_000);
