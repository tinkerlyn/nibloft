import { afterEach, expect, it } from "vitest";
import type { PendingEnrollment, PushAlertKind } from "@nibloft/mobile-push-contract";
import type { Capability } from "../../src/delivery/index.js";
import { instanceKey, opaque } from "../support.js";
import { kit } from "./kit.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function make(options?: Parameters<typeof kit>[0]) {
  const k = await kit(options);
  cleanup.push(() => k.close());
  return k;
}
const kinds: PushAlertKind[] = ["reminder_due", "comment_reply", "mention"];

it("F1 bounds the queue share of an instance even while the worker is down", { timeout: 60_000 }, async () => {
  const k = await make();
  const { delivery, store } = k.build();
  const caps = Array.from({ length: 40 }, () => k.capability());
  for (const [minute, kind] of kinds.entries()) {
    for (let n = 0; n < 600; n++) {
      const cap = caps[n % caps.length];
      // Spread the traffic across all three installation/kind budgets.
      const { body, proof } = k.sign(cap, { kind: kinds[(Math.floor(n / 40) + kinds.indexOf(kind)) % 3] });
      const result = delivery.submitSend(body, proof);
      if (minute === 0) expect(result.status).toBe("accepted");
      else expect(result).toMatchObject({ status: "rate_limited", retryAfterSeconds: 300 - minute * 60 });
    }
    k.advance(60_000);
  }
  expect(store.sizes("alert").pending).toBe(600);
  const other = instanceKey();
  const { body, proof } = k.sign(k.capability(other), {}, other);
  expect(delivery.submitSend(body, proof).status).toBe("accepted");
});

it("reserves shared space from retained records and challenges, including across sibling keys", async () => {
  const k = await make();
  const sibling = instanceKey();
  const { delivery, store } = k.build(k.path, {
    limits: { pendingAlert: 5, acceptedAlert: 6, challengeRecords: 6 },
    share: { pendingAlert: 4, acceptedAlert: 2, challengeRecords: 2 },
    serverQuota: (instance) => ([k.instance.instanceHandle, sibling.instanceHandle].includes(instance) ? { serverId: "one-enrolled-server" } : undefined),
  });
  const primary = k.capability();
  const second = k.capability(sibling);
  const other = instanceKey();
  const independent = k.capability(other);
  for (const [cap, signer] of [
    [primary, k.instance],
    [second, sibling],
  ] as const) {
    const { body, proof } = k.sign(cap, {}, signer);
    const response = delivery.submitSend(body, proof);
    if (response.status !== "accepted") throw new Error("Expected admission");
    store.transaction(() => store.finish(response.eventHandle));
    expect(delivery.enqueueChallenge(attemptFor(k, cap), "proven:one-enrolled-server").status).toBe("queued");
  }
  const rejected = k.sign(second, {}, sibling);
  expect(delivery.submitSend(rejected.body, rejected.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 300 });
  expect(delivery.enqueueChallenge(attemptFor(k, second), "proven:one-enrolled-server")).toMatchObject({ status: "rate_limited", retryAfterSeconds: 120 });
  const accepted = k.sign(independent, {}, other);
  expect(delivery.submitSend(accepted.body, accepted.proof).status).toBe("accepted");
  expect(delivery.enqueueChallenge(attemptFor(k, independent), "proven:independent").status).toBe("queued");
});

it("enforces the global row caps even when every key is below its share", async () => {
  const k = await make();
  const { delivery, store } = k.build(k.path, { limits: { pendingAlert: 3, acceptedAlert: 4, challengeRecords: 3 } });
  for (let n = 0; n < 4; n++) {
    const instance = instanceKey();
    const cap = k.capability(instance);
    const { body, proof } = k.sign(cap, {}, instance);
    const result = delivery.submitSend(body, proof);
    expect(result.status).toBe(n < 3 ? "accepted" : "rate_limited");
    expect(delivery.enqueueChallenge(attemptFor(k, cap), cap.instanceHandle).status).toBe(n < 3 ? "queued" : "rate_limited");
  }
  const ids = store.db.prepare("SELECT id FROM delivery WHERE lane = 'alert'").all();
  store.transaction(() => ids.forEach(({ id }) => store.finish(id as string)));
  for (let n = 0; n < 2; n++) {
    const instance = instanceKey();
    const { body, proof } = k.sign(k.capability(instance), {}, instance);
    expect(delivery.submitSend(body, proof).status).toBe(n === 0 ? "accepted" : "rate_limited");
  }
});

it("bounds the global rolling-budget storage independently of queue capacity", async () => {
  const k = await make();
  const { delivery, store } = k.build(k.path, { limits: { alertRateRows: 8, challengeRateRows: 2 } });
  for (let n = 0; n < 3; n++) {
    const cap = k.capability();
    const { body, proof } = k.sign(cap);
    expect(delivery.submitSend(body, proof).status).toBe(n < 2 ? "accepted" : "rate_limited");
    expect(delivery.enqueueChallenge(attemptFor(k, cap), cap.instanceHandle).status).toBe(n < 2 ? "queued" : "rate_limited");
  }
  expect(store.sizes("alert").records).toBe(2);
  expect(store.sizes("challenge").records).toBe(2);
});

it("F2 preserves rolling admission budgets across a backwards step and process restart", async () => {
  const k = await make();
  const { delivery } = k.build();
  const cap = k.capability();
  for (let n = 0; n < 7; n++) {
    const { body, proof } = k.sign(cap);
    expect(delivery.submitSend(body, proof).status).toBe(n < 6 ? "accepted" : "rate_limited");
  }
  k.advance(-2000);
  const { delivery: restarted } = k.build();
  for (let n = 0; n < 7; n++) {
    const { body, proof } = k.sign(cap);
    expect(restarted.submitSend(body, proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 60 });
  }
  k.advance(62_000);
  const { body, proof } = k.sign(cap);
  expect(restarted.submitSend(body, proof).status).toBe("accepted");
});

function attemptFor(k: Awaited<ReturnType<typeof kit>>, cap: Capability): PendingEnrollment {
  const attempt: PendingEnrollment = {
    start: { instanceHandle: cap.instanceHandle, installationId: cap.installationId, nonce: opaque(32), target: cap.target!, replaces: null },
    secret: opaque(32),
    consumed: false,
    expiresAt: k.seconds() + 120,
  };
  k.enrollment.setAttempt(attempt);
  return attempt;
}

it("F3 counts each accepted challenge once even when APNs requires a retry", async () => {
  const k = await make();
  const { delivery } = k.build();
  const cap = k.capability();
  let calls = 0;
  k.fake.script(() => (++calls === 1 ? { kind: "reply", status: 500, reason: "InternalServerError" } : { kind: "reply", status: 200 }));
  const results: string[] = [];
  for (let n = 0; n < 3; n++) {
    results.push(delivery.enqueueChallenge(attemptFor(k, cap), cap.instanceHandle).status);
    await k.drive(delivery, () => k.count("delivered") + k.count("expired") === n + 1, 5000, 1000);
    k.advance(10 * 60_000); // the app waits ten minutes between first-enrolment retries
  }
  expect(results).toEqual(["queued", "queued", "queued"]);
  expect(k.count("delivered")).toBe(3);
  expect(k.count("expired")).toBe(0);
  expect(k.fake.requests).toHaveLength(4);
});

it("F4 a blocked route refuses new alerts until its scheduled probe, across connections", async () => {
  const k = await make();
  const { delivery } = k.build();
  const { delivery: replica } = k.build(k.path, { role: "admission", routes: [{ topic: "dev.nibloft.ipad", environment: "sandbox" }] });
  const cap = k.capability();
  k.fake.script(() => ({ kind: "reply", status: 403, reason: "InvalidProviderToken" }));
  const first = k.sign(cap);
  expect(delivery.submitSend(first.body, first.proof).status).toBe("accepted");
  await k.drive(delivery, () => delivery.health().routes[0].blocked !== undefined);
  const later = k.sign(cap, { kind: "mention" });
  expect(replica.submitSend(later.body, later.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 60 });
  k.advance(59_000);
  await k.spin(delivery);
  expect(k.fake.requests).toHaveLength(1);
  expect(replica.submitSend(later.body, later.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 1 });
  k.advance(1000);
  k.fake.script(() => ({ kind: "reply", status: 200 }));
  await k.drive(delivery, () => k.count("delivered") === 1);
  expect(delivery.health().healthy).toBe(true);
  expect(replica.submitSend(later.body, later.proof).status).toBe("accepted");
  const missing = k.sign(k.capability(k.instance, { route: { topic: "dev.nibloft.ipad", environment: "production" } }));
  expect(replica.submitSend(missing.body, missing.proof)).toMatchObject({ status: "rate_limited", retryAfterSeconds: 3600 });
});

it("F5 monotonic JWT age survives a backwards wall-clock step", async () => {
  const k = await make();
  const { delivery } = k.build();
  const iat = (header: string) => JSON.parse(Buffer.from(header.split(" ")[1].split(".")[1], "base64url").toString()).iat as number;
  const sent: { elapsedMin: number; iat: number }[] = [];
  let elapsed = 0;
  const sendOne = async (kind: PushAlertKind) => {
    // A fresh token each time, so the per-token cooldown row (see F6) does not interfere.
    const { body, proof } = k.sign(k.capability(), { kind });
    delivery.submitSend(body, proof);
    const before = k.fake.requests.length;
    await k.drive(delivery, () => k.fake.requests.length > before);
    sent.push({ elapsedMin: elapsed, iat: iat(k.fake.requests.at(-1)!.headers.authorization as string) });
  };
  await sendOne("reminder_due");
  k.advance(-30 * 60_000); // the system clock steps back 30 minutes
  for (let n = 1; n <= 7; n++) {
    k.advance(10 * 60_000);
    elapsed += 10;
    await sendOne(kinds[n % 3]);
  }
  expect(sent.find((sample) => sample.elapsedMin === 40)?.iat).toBe(sent[0].iat);
  expect(sent.find((sample) => sample.elapsedMin === 50)?.iat).not.toBe(sent[0].iat);
});

it("F6 a backwards step creates no phantom cooldown, including across connections", async () => {
  const k = await make();
  const { delivery } = k.build();
  const cap = k.capability();
  const first = k.sign(cap);
  delivery.submitSend(first.body, first.proof);
  await k.drive(delivery, () => k.count("delivered") === 1);
  await delivery.stop();
  k.advance(-10 * 60_000);
  const { delivery: restarted } = k.build();
  const second = k.sign(cap, { kind: "mention" });
  expect(restarted.submitSend(second.body, second.proof).status).toBe("accepted");
  await k.drive(restarted, () => k.count("delivered") === 2);
  expect(k.fake.requests).toHaveLength(2);
  expect(k.count("expired")).toBe(0);
});
