import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyedScope } from "../src/delivery/crypto.js";
import { setup } from "../test/support.js";

const directory = mkdtempSync(join(tmpdir(), "nibloft-relay-pilot-"));
try {
  for (const { historical, count } of [
    { historical: 0, count: 500 },
    { historical: 11_600, count: 400 },
  ]) {
    const path = join(directory, `queue-${historical}.sqlite`);
    const budgetKey = Buffer.alloc(32, 7);
    const h = await setup({ path, budgetKey, realClock: true, timeoutMs: 5000 });
    try {
      const scope = keyedScope(budgetKey, ["instance", h.instance.instanceHandle]);
      const now = h.seconds();
      h.store.transaction(() => {
        for (let n = 0; n < historical; n++) {
          const at = now - 3560 + Math.floor((n * 3490) / historical);
          h.store.count("admitAlert", [{ key: scope, seconds: 3600 }], at);
          h.store.count("sendAlert", [{ key: scope, seconds: 3600 }], at);
        }
      });
      const capabilities = Array.from({ length: count }, () => h.capability());
      h.fake.script(() => ({ kind: "reply", status: 200, delayMs: 15 }));
      const start = performance.now();
      for (const capability of capabilities) {
        if (h.send(capability, { kind: "mention" }).result.status !== "accepted") throw new Error("Pilot admission failed");
      }
      const admitted = performance.now();
      let delivered = 0;
      let observed = 0;
      await h.until(() => {
        for (; observed < h.logs.length; observed++) if (h.logs[observed].outcome === "delivered") delivered++;
        return delivered === count;
      }, 30_000);
      const completed = performance.now();
      console.log(
        JSON.stringify({
          node: process.version,
          count,
          historical,
          admissionPerSecond: Math.round((count * 1000) / (admitted - start)),
          drainPerSecond: Math.round((count * 1000) / (completed - admitted)),
          combinedPerSecond: Math.round((count * 1000) / (completed - start)),
          peakStreams: h.fake.peak,
          sessions: h.fake.sessionCount,
          sqliteBytes: statSync(path).size,
        }),
      );
    } finally {
      await h.close();
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
