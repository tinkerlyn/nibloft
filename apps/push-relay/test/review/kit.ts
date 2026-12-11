// Reviewer harness (untracked). Lets a test build several Delivery instances that share one SQLite file,
// one enrolment state, one virtual clock and one fake APNs, so a "crash" can be simulated by abandoning a
// Delivery without letting it finish and opening a new one on a copy of the file.
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync } from "node:fs";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { SendRequest } from "@nibloft/mobile-push-contract";
import { removeTestTempDirSync } from "../../../../scripts/test-temp.mjs";
import { Delivery, RelayStore, type Capability } from "../../src/delivery/index.js";
import type { RelayLog } from "../../src/delivery/metrics.js";
import { fakeApns } from "../fake-apns.js";
import { EPOCH, MemoryEnrollment, addCapability, credentials, instanceKey, signedSend } from "../support.js";

export type KitOptions = Partial<ConstructorParameters<typeof Delivery>[0]> & { remoteStreams?: number };

export async function kit(options: KitOptions = {}) {
  let virtualNow = EPOCH;
  let elapsed = 0;
  const advance = (ms: number) => {
    virtualNow += ms;
    elapsed += Math.max(0, ms);
  };
  const now = () => virtualNow;
  const seconds = () => Math.floor(now() / 1000);
  const fake = await fakeApns(options.remoteStreams, now);
  const dir = mkdtempSync(join(tmpdir(), "nibloft-review-"));
  const path = join(dir, "relay.sqlite");
  const enrollment = new MemoryEnrollment();
  const collapseKey = randomBytes(32);
  const budgetKey = randomBytes(32);
  const logs: RelayLog[] = [];
  const instance = instanceKey();
  const opened: { delivery: Delivery; store: RelayStore }[] = [];

  function build(file = path, extra: KitOptions = {}) {
    const store = new RelayStore(file);
    const delivery = new Delivery({
      store,
      enrollment,
      routes: [credentials()],
      collapseKey,
      budgetKey,
      now,
      monotonic: () => elapsed,
      random: () => 0,
      timeoutMs: 1000,
      log: (record) => logs.push(record),
      connect: (_route, _origin, settings) => connect(fake.origin, settings),
      ...options,
      ...extra,
    });
    opened.push({ delivery, store });
    return { delivery, store };
  }

  return {
    fake,
    enrollment,
    logs,
    instance,
    path,
    dir,
    collapseKey,
    budgetKey,
    now,
    seconds,
    build,
    advance,
    stepWall(ms: number) {
      virtualNow += ms;
    },
    capability(forInstance = instance, o?: Parameters<typeof addCapability>[3]) {
      return addCapability(enrollment, forInstance, seconds(), o);
    },
    sign(capability: Capability, fields: Partial<SendRequest> = {}, signer = instance) {
      return signedSend(capability, signer, seconds(), fields);
    },
    /** Snapshot the on-disk file as a crash at this instant would leave it (no open transaction, synchronous=FULL). */
    crashCopy(name: string, source = path) {
      const target = join(dir, name);
      copyFileSync(source, target);
      return target;
    },
    async drive(delivery: Delivery, condition: () => boolean, timeout = 3000, stepMs = 0) {
      const end = Date.now() + timeout;
      while (!condition()) {
        if (Date.now() >= end) throw new Error("Timed out");
        advance(stepMs);
        delivery.tick();
        await wait(2);
      }
    },
    async spin(delivery: Delivery, ms = 30, stepMs = 0) {
      const end = Date.now() + ms;
      do {
        advance(stepMs);
        delivery.tick();
        await wait(2);
      } while (Date.now() < end);
    },
    count(outcome: string) {
      return logs.filter((log) => log.outcome === outcome).length;
    },
    async close() {
      for (const { delivery, store } of opened) {
        await delivery.stop().catch(() => {});
        try {
          store.close();
        } catch {
          // already closed
        }
      }
      await fake.close();
      removeTestTempDirSync(dir);
    },
  };
}
