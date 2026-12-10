import { afterEach, expect, it } from "vitest";
import { rateRetryAfter } from "@nibloft/mobile-push-contract";
import { keyedScope } from "../../src/delivery/crypto.js";
import { kit } from "./kit.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function admissionCost(rowsInHour: number) {
  const k = await kit();
  cleanup.push(() => k.close());
  const { delivery, store } = k.build();
  const now = k.seconds();
  const scope = keyedScope(k.budgetKey, ["instance", k.instance.instanceHandle]);
  store.transaction(() => {
    for (let n = 0; n < rowsInHour; n++) {
      const at = now - 3560 + Math.floor((n * 3500) / rowsInHour);
      store.count("admitAlert", [{ key: scope, seconds: 3600 }], at);
    }
  });
  const caps = Array.from({ length: 300 }, () => k.capability());
  const signed = caps.map((cap) => k.sign(cap));
  const plans = new Set<string>();
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => {
    if (/^SELECT (seq|at) FROM delivery_usage\b/.test(sql) && !plans.has(sql)) plans.add(sql);
    return prepare(sql);
  };
  const times = [];
  for (const { body, proof } of signed) {
    const started = performance.now();
    expect(delivery.submitSend(body, proof).status).toBe("accepted");
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  store.db.prepare = prepare;
  const details = [...plans].flatMap((sql) =>
    prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all("admitAlert", scope, now)
      .map(({ detail }) => String(detail)),
  );
  expect(details).toHaveLength(rowsInHour ? 2 : 1);
  expect(details.every((detail) => detail.startsWith("SEARCH delivery_usage USING"))).toBe(true);
  return times[Math.floor(times.length / 2)];
}

it("P1 indexed rolling checks keep admission cost flat near the hourly limit", { timeout: 60_000 }, async () => {
  const empty = await admissionCost(0);
  const loaded = await admissionCost(11_600);
  console.log("P1 admission median ms", { empty, loaded });
});

it("P2 keeps a full queue of deferred work out of the transport", { timeout: 60_000 }, async () => {
  const k = await kit();
  cleanup.push(() => k.close());
  const { delivery, store } = k.build();
  const cap = k.capability();
  // Fill 2,000 pending rows directly (as admission would), all waiting in the future.
  const now = k.now();
  store.transaction(() => {
    for (let n = 0; n < 2_000; n++)
      store.add({
        id: Buffer.alloc(24, n % 256).toString("base64url") + n,
        lane: "alert",
        route: "sandbox/dev.nibloft.ipad",
        instanceHandle: cap.instanceHandle,
        installationId: cap.installationId,
        reference: cap.capabilityId,
        tokenScope: `scope-${n}`,
        kind: "mention",
        idempotencyKey: `key-${n}`,
        acceptedAt: Math.floor(now / 1000),
        expiresAt: Math.floor(now / 1000) + 300,
        queueUntil: Math.floor(now / 1000) + 300,
        readyAt: now + 60_000,
      });
  });
  const started = performance.now();
  for (let n = 0; n < 200; n++) delivery.tick();
  console.log("P2 deferred queue mean tick ms", (performance.now() - started) / 200);
  expect(k.fake.requests).toHaveLength(0);
  expect(store.sizes("alert").pending).toBe(2000);
});

it("matches the contract's rolling-window decision at equal timestamps and expiry boundaries", async () => {
  const k = await kit();
  cleanup.push(() => k.close());
  const { store } = k.build();
  const samples = [1, 1, 5, 5, 5, 30, 55, 59, 60, 60, 65, 110, 3670];
  const windows = [
    { count: 6, seconds: 60 },
    { count: 12, seconds: 3600 },
  ];
  store.transaction(() => {
    for (const [index, at] of samples.entries()) {
      store.purge(at * 1000, at * 1000);
      expect(store.usageWait("admitAlert", "sample", windows, at)).toBe(rateRetryAfter(windows, samples.slice(0, index), at));
      store.count("admitAlert", [{ key: "sample", seconds: 3600 }], at);
    }
  });
});
