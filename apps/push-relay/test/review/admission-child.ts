// Child process for the cross-process admission test. Reads a JSON job from argv[2].
import { setTimeout as wait } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { Delivery, RelayStore } from "../../src/delivery/index.js";
import { databaseBusy } from "../../src/delivery/store.js";
import { MemoryEnrollment, testRoute } from "../support.js";

/** Two processes can meet on the write lock. A real sender is told to send again, so the child waits and repeats. */
async function whenFree<T>(work: () => T): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return work();
    } catch (error) {
      if (!databaseBusy(error) || attempt >= 200) throw error;
      await wait(25);
    }
  }
}

const job = JSON.parse(readFileSync(process.argv[2], "utf8"));
const store = await whenFree(() => new RelayStore(job.path));
const enrollment = new MemoryEnrollment();
for (const capability of job.capabilities) enrollment.setCapability(capability);
const delivery = new Delivery({
  store,
  enrollment,
  role: "admission",
  routes: [testRoute],
  collapseKey: Buffer.from(job.collapseKey, "base64url"),
  budgetKey: Buffer.from(job.budgetKey, "base64url"),
  now: () => job.now,
});
await wait(Math.max(0, job.startAt - Date.now()));
const results: string[] = [];
for (const { body, proof } of job.sends) {
  // The other process can hold the write lock longer than the store waits, for example during a slow disk sync.
  // The HTTP route answers that with `rate_limited`.
  try {
    const result = await whenFree(() => delivery.submitSend(body, proof));
    results.push(result.status === "accepted" || result.status === "deduplicated" ? `${result.status}:${result.eventHandle}` : result.status);
  } catch (error) {
    results.push(`error:${(error as Error).message}`);
  }
}
process.stdout.write(JSON.stringify(results));
store.close();
