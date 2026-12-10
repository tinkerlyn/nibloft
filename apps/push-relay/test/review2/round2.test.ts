// Second-round reviewer tests (untracked). Each test asserts the behaviour the PR should have; a failure is a finding.
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import type { PendingEnrollment } from "@nibloft/mobile-push-contract";
import { instanceKey, opaque, testRoute } from "../support.js";
import { kit } from "../review/kit.js";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function make(options?: Parameters<typeof kit>[0]) {
  const k = await kit(options);
  cleanup.push(() => k.close());
  return k;
}
const ROUTE = "sandbox/dev.nibloft.ipad";
const race = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "stopped"), wait(ms).then(() => "hung")]);

it("W1 a non-busy adapter exception releases the claim and lets other alerts flow", async () => {
  const k = await make({ stopTimeoutMs: 1000 });
  const { delivery, store } = k.build();
  k.enrollment.retireInvalidToken = () => {
    throw new Error("private adapter details");
  };
  k.fake.script(() => (k.fake.requests.length === 1 ? { kind: "reply", status: 410, reason: "Unregistered" } : { kind: "reply", status: 200 }));
  const a = k.sign(k.capability());
  expect(delivery.submitSend(a.body, a.proof).status).toBe("accepted");
  await k.drive(delivery, () => k.count("failure") === 1);
  const claim = store.db.prepare("SELECT claim, readyAt FROM delivery").get()!;
  expect(claim.claim).not.toBeNull();
  expect(JSON.stringify(k.logs)).not.toContain("private adapter details");
  const b = k.sign(k.capability());
  expect(delivery.submitSend(b.body, b.proof).status).toBe("accepted");
  await k.drive(delivery, () => k.count("delivered") === 1, 1500);
  expect(delivery.health().healthy).toBe(false);
  k.advance(Number(claim.readyAt) - k.now());
  await k.drive(delivery, () => k.count("ambiguous_retry") === 1);
  k.advance(500);
  await k.drive(delivery, () => k.count("delivered") === 2);
  expect(await race(delivery.stop(), 1000)).toBe("stopped");
});

it("W2 stop() returns by its deadline even while the database stays locked", { timeout: 5000 }, async () => {
  const k = await make({ stopTimeoutMs: 150 });
  const { delivery, store } = k.build();
  k.fake.script(() => ({ kind: "reply", status: 200, delayMs: 30 }));
  const a = k.sign(k.capability());
  delivery.submitSend(a.body, a.proof);
  await k.drive(delivery, () => k.fake.requests.length === 1);
  const other = new DatabaseSync(k.path);
  other.exec("BEGIN IMMEDIATE");
  try {
    expect(await race(delivery.stop(), 1000)).toBe("stopped");
    const row = store.db.prepare("SELECT pending, claim FROM delivery").get()!;
    expect(row.pending).toBe(1);
    expect(row.claim).not.toBeNull();
  } finally {
    other.exec("COMMIT");
    other.close();
  }
  await wait(300);
  expect(store.sizes("alert").pending).toBe(1);
  expect(k.count("delivered")).toBe(0);
});

it("W3 a crash after a 200 but before recording retains both identifiers and counts the resend as ambiguous", async () => {
  const k = await make();
  const a = k.build();
  k.fake.script(() => ({ kind: "reply", status: 200, delayMs: 40 }));
  const s = k.sign(k.capability());
  a.delivery.submitSend(s.body, s.proof);
  await k.drive(a.delivery, () => k.fake.requests.length === 1);
  const other = new DatabaseSync(k.path);
  other.exec("BEGIN IMMEDIATE");
  let copy: string;
  try {
    await k.drive(a.delivery, () => k.count("failure") === 1);
    expect(k.fake.requests[0].acknowledged).toBe(true);
    copy = k.crashCopy("crash.sqlite");
  } finally {
    other.exec("COMMIT");
    other.close();
  }
  await a.delivery.stop();
  k.advance(20_000);
  const b = k.build(copy);
  await k.drive(b.delivery, () => k.count("ambiguous_retry") === 1);
  k.advance(1000);
  await k.drive(b.delivery, () => b.store.sizes("alert").pending === 0);
  const [first, second] = k.fake.requests;
  expect(second.headers["apns-id"]).toBe(first.headers["apns-id"]);
  expect(second.headers["apns-collapse-id"]).toBe(first.headers["apns-collapse-id"]);
  expect(second.body).toBe(first.body);
  expect(k.fake.requests).toHaveLength(2);
  expect(b.store.db.prepare("SELECT ambiguous FROM delivery").get()?.ambiguous).toBe(1);
});

it("C1 an APNs retry advances by elapsed time after a corrected forward step", async () => {
  const k = await make();
  const { delivery } = k.build();
  k.stepWall(3_600_000);
  delivery.tick();
  k.stepWall(-3_600_000);
  let n = 0;
  k.fake.script(() => (++n === 1 ? { kind: "reply", status: 503, retryAfter: "2" } : { kind: "reply", status: 200 }));
  const s = k.sign(k.capability());
  expect(delivery.submitSend(s.body, s.proof).status).toBe("accepted");
  await k.drive(delivery, () => k.count("retried") === 1);
  k.advance(1999);
  await k.spin(delivery);
  expect(k.fake.requests).toHaveLength(1);
  k.advance(1);
  await k.drive(delivery, () => k.count("delivered") === 1);
  expect(k.fake.requests[1].at - k.fake.requests[0].at).toBe(2000);
});

it("C2 a rolling budget resumes at Retry-After after clock correction and restart", async () => {
  const k = await make();
  const { delivery } = k.build();
  k.stepWall(3_600_000);
  delivery.tick();
  k.stepWall(-3_600_000);
  const cap = k.capability();
  for (let i = 0; i < 6; i++) {
    const s = k.sign(cap, { kind: "mention" });
    expect(delivery.submitSend(s.body, s.proof).status).toBe("accepted");
  }
  const refused = k.sign(cap, { kind: "mention" });
  expect(delivery.submitSend(refused.body, refused.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 60 });
  await delivery.stop();
  const { delivery: restarted } = k.build();
  k.advance(59_000);
  expect(restarted.submitSend(refused.body, refused.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 1 });
  k.advance(1000);
  expect(restarted.submitSend(refused.body, refused.proof).status).toBe("accepted");
});

it("C3 a corrected forward step and restart preserve the route probe delay in elapsed seconds", async () => {
  const k = await make();
  const { delivery } = k.build();
  k.stepWall(3_600_000);
  delivery.tick();
  k.stepWall(-3_600_000);
  k.fake.script(() => ({ kind: "reply", status: 403, reason: "InvalidProviderToken" }));
  const s = k.sign(k.capability());
  delivery.submitSend(s.body, s.proof);
  await k.drive(delivery, () => !!delivery.health().routes[0].blocked);
  const later = k.sign(k.capability());
  expect(delivery.submitSend(later.body, later.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 60 });
  await delivery.stop();
  const { delivery: restarted } = k.build();
  k.advance(59_000);
  expect(restarted.submitSend(later.body, later.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 1 });
  k.advance(1000);
  k.fake.script(() => ({ kind: "reply", status: 200 }));
  await k.drive(restarted, () => k.count("delivered") === 1);
  expect(restarted.submitSend(later.body, later.proof).status).toBe("accepted");
});

it("B1 simultaneous credential failures start one block and only the failed probe doubles it", async () => {
  const k = await make();
  const { delivery, store } = k.build();
  const warm = k.sign(k.capability());
  delivery.submitSend(warm.body, warm.proof);
  await k.drive(delivery, () => k.count("delivered") === 1);
  k.fake.script(() => ({ kind: "reply", status: 403, reason: "InvalidProviderToken", delayMs: 60 }));
  for (let i = 0; i < 8; i++) {
    const s = k.sign(k.capability());
    expect(delivery.submitSend(s.body, s.proof).status).toBe("accepted");
  }
  await k.drive(delivery, () => store.db.prepare("SELECT COUNT(*) AS count FROM delivery WHERE lastStatus = 403").get()?.count === 8);
  expect(k.fake.requests).toHaveLength(9);
  const block = store.blocked(ROUTE);
  expect(block).toMatchObject({ delay: 60_000, until: store.relayTime() + 60_000 });
  k.advance(60_000);
  await k.drive(delivery, () => store.blocked(ROUTE)?.delay === 120_000);
  expect(k.fake.requests).toHaveLength(10);
  expect(store.blocked(ROUTE)?.until).toBe(store.relayTime() + 120_000);
});

it.each(["reset", "503"] as const)("handles a removed route block during a probe that gets %s", async (failure) => {
  const k = await make();
  const { delivery, store } = k.build();
  const s = k.sign(k.capability());
  k.fake.script(() => ({ kind: "reply", status: 403, reason: "InvalidProviderToken" }));
  delivery.submitSend(s.body, s.proof);
  await k.drive(delivery, () => !!store.blocked(ROUTE));
  k.advance(60_000);
  k.fake.script(() => {
    store.transaction(() => store.unblock(ROUTE));
    return failure === "reset" ? { kind: "reset" } : { kind: "reply", status: 503, reason: "ServiceUnavailable" };
  });
  await k.drive(delivery, () => k.count("retried") === 2);
  expect(k.count("failure")).toBe(0);
  k.advance(1000);
  k.fake.script(() => ({ kind: "reply", status: 200 }));
  await k.drive(delivery, () => k.count("delivered") === 1);
  expect(delivery.health().healthy).toBe(true);
});

it("S1 challenge shares key on a proven source rather than the named instance handle", async () => {
  const k = await make();
  const { delivery } = k.build();
  const victim = instanceKey();
  const attempt = (instanceHandle: string): PendingEnrollment => {
    const a: PendingEnrollment = {
      start: {
        instanceHandle,
        installationId: instanceKey().instanceHandle,
        nonce: opaque(32),
        target: { ...testRoute, deviceToken: opaque(32) },
        replaces: null,
      },
      secret: opaque(32),
      consumed: false,
      expiresAt: k.seconds() + 120,
    };
    k.enrollment.setAttempt(a);
    return a;
  };
  for (let i = 0; i < 50; i++) expect(delivery.enqueueChallenge(attempt(victim.instanceHandle), "source-a").status).toBe("queued");
  expect(delivery.enqueueChallenge(attempt(instanceKey().instanceHandle), "source-a")).toMatchObject({ status: "rate_limited", retryAfterSeconds: 120 });
  expect(delivery.enqueueChallenge(attempt(victim.instanceHandle), "source-b").status).toBe("queued");
});

it("server quota overrides can raise and lower per-instance shares", async () => {
  const k = await make();
  const higher = instanceKey();
  const lower = instanceKey();
  const { delivery } = k.build(k.path, {
    share: { pendingAlert: 2, acceptedAlert: 2 },
    serverQuota: (instance) => {
      if (instance === higher.instanceHandle) return { serverId: "higher", share: { pendingAlert: 4, acceptedAlert: 4 } };
      if (instance === lower.instanceHandle) return { serverId: "lower", share: { pendingAlert: 1, acceptedAlert: 1 } };
    },
  });
  for (const [instance, maximum] of [
    [higher, 4],
    [lower, 1],
    [k.instance, 2],
  ] as const) {
    const cap = k.capability(instance);
    for (let i = 0; i <= maximum; i++) {
      const { body, proof } = k.sign(cap, {}, instance);
      expect(delivery.submitSend(body, proof).status).toBe(i < maximum ? "accepted" : "rate_limited");
    }
  }
});

it("P3 admission cost with a full queue of retained records", { timeout: 60_000 }, async () => {
  async function median(fill: number) {
    const k = await make();
    const { delivery, store } = k.build();
    store.transaction(() => {
      for (let i = 0; i < fill; i++) {
        store.add({
          id: opaque(24),
          lane: "alert",
          route: ROUTE,
          instanceHandle: opaque(32),
          installationId: opaque(32),
          reference: opaque(24),
          tokenScope: opaque(32),
          kind: "mention",
          idempotencyKey: opaque(16),
          acceptedAt: k.seconds(),
          expiresAt: k.seconds() + 300,
          queueUntil: k.seconds() + 300,
          readyAt: k.now() + 10_000_000,
        });
      }
      store.db.prepare("UPDATE delivery SET pending = 0 WHERE rowid > 1900").run();
    });
    const times: number[] = [];
    for (let i = 0; i < 80; i++) {
      const s = k.sign(k.capability());
      const t = performance.now();
      expect(delivery.submitSend(s.body, s.proof).status).toBe("accepted");
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    return times[40];
  }
  const empty = await median(0);
  const full = await median(5_900);
  console.log("P3 median admission ms", JSON.stringify({ empty: empty.toFixed(3), full: full.toFixed(3) }));
});
