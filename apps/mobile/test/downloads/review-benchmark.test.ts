import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { catalog, fixture, page, space } from "./fixtures";

it("loads and rechecks 5,000 pinned Documents with bounded writes and view publications", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-r04-scale-"));
  const f = await fixture(root);
  try {
    await catalog(f.replica, [space(), ...Array.from({ length: 5_000 }, (_, i) => page("p" + i))]);
    let writes = 0;
    let reads = 0;
    let views = 0;
    const write = f.replica.write.bind(f.replica);
    f.replica.write = ((...args: Parameters<typeof write>) => {
      writes++;
      return write(...args);
    }) as typeof write;
    const read = f.replica.readSnapshot.bind(f.replica);
    f.replica.readSnapshot = ((...args: Parameters<typeof read>) => {
      reads++;
      return read(...args);
    }) as typeof read;
    const stop = f.queue.subscribe(() => views++);
    let start = performance.now();
    await f.queue.pin({ kind: "space", id: "w" }, true);
    await f.queue.settled();
    expect(f.queue.getSnapshot().account.ready).toBe(5_000);
    console.info(JSON.stringify({ scale: "initial", wallMs: performance.now() - start, writes, reads, views, manifests: f.calls.manifests.length }));
    if (!process.env.NIBLOFT_R04_BASELINE) {
      expect(writes).toBeLessThan(250);
      expect(views).toBeLessThan(150);
    }
    const before = f.calls.manifests.length;
    writes = reads = views = 0;
    start = performance.now();
    const cpu = process.threadCpuUsage();
    f.tick(300_000);
    await f.queue.settled();
    const { user, system } = process.threadCpuUsage(cpu);
    console.info(
      JSON.stringify({
        scale: "refresh",
        wallMs: performance.now() - start,
        mainThreadCpuMs: (user + system) / 1000,
        writes,
        reads,
        views,
        manifests: f.calls.manifests.length - before,
        probes: f.calls.changes.length,
      }),
    );
    if (!process.env.NIBLOFT_R04_BASELINE) {
      expect(f.calls.changes).toHaveLength(5_000);
      expect({ writes, reads, views, manifests: f.calls.manifests.length - before }).toEqual({ writes: 0, reads: 0, views: 0, manifests: 0 });
    }
    stop();
  } finally {
    await f.close();
    await removeTestTempDir(root);
  }
}, 280_000);
