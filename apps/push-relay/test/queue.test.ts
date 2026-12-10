import { afterEach, expect, it } from "vitest";
import { instanceKey, opaque, setup, type Harness, type TestOptions } from "./support.js";
import type { FakeAction, FakeRequest } from "./fake-apns.js";

const fixtures: Harness[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close();
});

async function harness(options?: TestOptions) {
  const h = await setup(options);
  fixtures.push(h);
  return h;
}

const count = (h: Harness, outcome: string) => h.logs.filter((log) => log.outcome === outcome).length;

it.each(["alert", "challenge"] as const)("keeps the other pool live while the %s queue and stream are saturated", async (saturated) => {
  const h = await harness({
    limits: { pendingAlert: 1, challengeRecords: 1, alertStreams: 1, challengeStreams: 1 },
    remoteStreams: 1,
    timeoutMs: 2000,
  });
  const primary = h.capability();
  const secondary = h.capability();
  const pushType = saturated === "alert" ? "alert" : "background";
  h.fake.script(({ headers }) => (headers["apns-push-type"] === pushType ? { kind: "hang" } : { kind: "reply", status: 200 }));
  if (saturated === "alert") {
    expect(h.send(primary).result.status).toBe("accepted");
    expect(h.send(secondary).result.status).toBe("rate_limited");
    await h.until(() => h.fake.requests.length === 1);
    expect(h.challenge(secondary).result.status).toBe("queued");
  } else {
    expect(h.challenge(primary).result.status).toBe("queued");
    expect(h.challenge(secondary).result.status).toBe("rate_limited");
    await h.until(() => h.fake.requests.length === 1);
    expect(h.send(secondary).result.status).toBe("accepted");
  }
  await h.until(() => count(h, "delivered") === 1);
  expect(h.fake.requests).toHaveLength(2);
  expect(h.fake.requests[0].session).not.toBe(h.fake.requests[1].session);
  const challenge = h.fake.requests.find(({ headers }) => headers["apns-push-type"] === "background")!;
  expect(challenge.headers).toMatchObject({ "apns-priority": "5", "apns-expiration": "0" });
  expect(challenge.headers["apns-collapse-id"]).toBeUndefined();
  expect(JSON.parse(challenge.body).aps).toEqual({ "content-available": 1 });
});

it("coalesces enrolment retries and enforces the rolling challenge budget across instances", async () => {
  const h = await harness();
  const token = opaque(32);
  const cap = h.capability(h.instance, { token });
  const first = h.challenge(cap);
  expect(first.result.status).toBe("queued");
  expect(h.delivery.enqueueChallenge(first.attempt, cap.instanceHandle).status).toBe("coalesced");
  expect(h.challenge(h.capability(instanceKey(), { token })).result.status).toBe("queued");
  expect(h.challenge(h.capability(h.instance, { token })).result.status).toBe("queued");
  expect(h.challenge(h.capability(h.instance, { token })).result).toMatchObject({ status: "rate_limited", retryAfterSeconds: 3600 });
  await h.until(() => count(h, "delivered") === 3);
  h.advance(3_600_000);
  expect(h.challenge(cap).result.status).toBe("queued");
});

it(
  "opens the circuit during an outage, expires old work and drains live work by deadline within transport and token budgets",
  { timeout: 15_000 },
  async () => {
    const h = await harness({ remoteStreams: 2, circuit: { failures: 3, initialMs: 70_000, maximumMs: 900_000 } });
    h.fake.script(() => ({ kind: "reply", status: 503, reason: "ServiceUnavailable", delayMs: 10 }));
    const start = h.seconds();
    for (const ttl of [10, 20, 30]) expect(h.send(h.capability(), { expiresAt: start + ttl }).result.status).toBe("accepted");
    await h.until(() => h.delivery.health().routes[0].circuits.alert === "open");
    expect(h.fake.requests).toHaveLength(3);

    const cap = h.capability();
    const backlog = new Map<string, number>();
    const enqueue = (capability = cap, ttl = 180, skew = 0) => {
      const { result, body } = h.send(capability, { expiresAt: start + ttl + skew });
      if (result.status !== "accepted") throw new Error("Expected admission");
      backlog.set(result.eventHandle, body.expiresAt);
    };
    for (let n = 5; n >= 0; n--) enqueue(cap, 180, n);
    h.advance(60_000);
    for (let n = 5; n >= 0; n--) enqueue(cap, 220, n);
    for (let n = 3; n >= 0; n--) enqueue(h.capability(), 160, n);
    await h.spin();
    expect(count(h, "expired")).toBe(3);
    expect(h.delivery.health().routes[0].alert.expiredByStatus["503"]).toBe(3);
    expect(h.fake.requests).toHaveLength(3);

    h.fake.script(() => ({ kind: "reply", status: 200, delayMs: 12 }));
    h.advance(10_000);
    await h.until(() => count(h, "delivered") === 10, 5000);
    expect(h.delivery.health().routes[0].circuits.alert).toBe("closed");
    h.advance(59_999);
    await h.spin();
    expect(h.fake.requests).toHaveLength(13);
    h.advance(1);
    await h.until(() => count(h, "delivered") === backlog.size, 5000);
    const drained = h.fake.requests.slice(3).map((request) => backlog.get(JSON.parse(request.body).eventHandle));
    expect(drained).toEqual([...backlog.values()].sort((a, b) => a - b));
    expect(h.fake.peak).toBeLessThanOrEqual(2);
  },
);

it("opens a circuit on connect failures, then probes with increasing delays", async () => {
  let tries = 0;
  const h = await harness({
    connect() {
      tries++;
      throw new Error("offline");
    },
    circuit: { failures: 3, initialMs: 100, maximumMs: 400 },
  });
  h.send(h.capability());
  for (let failure = 0; failure < 3; failure++) h.delivery.tick();
  expect(tries).toBe(3);
  expect(h.delivery.health().routes[0].circuits.alert).toBe("open");
  for (const [wait, priorTries] of [
    [100, 3],
    [200, 4],
    [400, 5],
    [400, 6],
  ]) {
    h.advance(wait - 1);
    h.delivery.tick();
    expect(tries).toBe(priorTries);
    h.advance(1);
    h.delivery.tick();
    expect(tries).toBe(priorTries + 1);
  }
  expect(h.fake.requests).toHaveLength(0);
});

it("keeps all token, key, handle and payload bytes out of full-run logs and health", async () => {
  const h = await harness();
  const cap = h.capability();
  const queued = h.send(cap);
  const { attempt } = h.challenge(cap);
  h.fake.script((request) =>
    request.headers["apns-push-type"] === "alert" ? { kind: "reply", status: 400, reason: request.body } : { kind: "reply", status: 200 },
  );
  await h.until(() => count(h, "delivered") === 1 && count(h, "dropped") === 1);
  const output = Buffer.from([...h.logs.map((log) => JSON.stringify(log)), JSON.stringify(h.delivery.health())].join("\n"));
  expect(output.toString()).toContain('"outcome":"accepted"');
  expect(output.toString()).toContain('"apnsStatus":400');
  const rawToken = Buffer.from(cap.target!.deviceToken, "base64url");
  for (const forbidden of [
    cap.target!.deviceToken,
    rawToken,
    rawToken.toString("hex"),
    cap.installationId,
    cap.instanceHandle,
    cap.capabilityId,
    attempt.secret,
    attempt.start.nonce,
    queued.body.idempotencyKey,
    queued.proof.signature,
    ...h.fake.requests.flatMap(({ body, headers }) => [body, headers.authorization!, headers["apns-id"] as string]),
  ])
    expect(output.includes(forbidden)).toBe(false);
  if (queued.result.status !== "accepted") throw new Error("Expected admission");
  expect(output.includes(queued.result.eventHandle)).toBe(false);
});

it("preserves submission fences, scoped idempotency, and capacity under seeded mixed traffic", { timeout: 30_000 }, async () => {
  const h = await harness({
    limits: {
      pendingAlert: 16,
      acceptedAlert: 24,
      challengeRecords: 5,
      alertRateRows: 400,
      challengeRateRows: 24,
      cooldownTargets: 20,
      alertStreams: 3,
      challengeStreams: 1,
    },
    remoteStreams: 3,
  });
  let seed = 0x81012e01;
  let providerSeed = 0x441ccd17;
  const random = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  const responses: FakeAction[] = [
    { kind: "reply", status: 200 },
    { kind: "reply", status: 200, delayMs: 5 },
    { kind: "reply", status: 429, reason: "TooManyRequests", retryAfter: "1" },
    // Drop one answer without also dropping acknowledgements for neighboring streams.
    { kind: "reset_stream" },
    { kind: "reply", status: 500, reason: "InternalServerError" },
  ];
  h.fake.script(() => {
    providerSeed = (Math.imul(providerSeed, 1664525) + 1013904223) >>> 0;
    return responses[providerSeed % responses.length];
  });
  const capabilities = Array.from({ length: 10 }, () => h.capability());
  const revokedAt = new Map<string, number>();
  const accepted = new Map<string, { capability: string; scope: string; deadline: number }>();
  const inWindow = new Map<string, { deadline: number; handle: string }>();
  let repeatSeen = 0;

  for (let iteration = 0; iteration < 140; iteration++) {
    await h.spin(12);
    h.advance(301);
    const index = random(capabilities.length);
    const cap = capabilities[index];
    if (random(7) === 0) {
      h.revoke(cap);
      revokedAt.set(cap.capabilityId, h.now());
      capabilities[index] = h.capability(h.instance, { installation: cap.installationId });
    }
    const shared = opaque(16);
    for (let burst = 0; burst < 3; burst++) {
      const current = capabilities[(index + burst) % capabilities.length];
      const { result, body, proof } = h.send(current, { idempotencyKey: shared, expiresAt: h.seconds() + 1 + random(5) });
      if (result.status !== "accepted") {
        expect(result.status).toBe("rate_limited");
        continue;
      }
      const scope = [current.instanceHandle, current.installationId, body.idempotencyKey].join("/");
      expect(inWindow.get(scope)?.deadline ?? 0).toBeLessThanOrEqual(h.seconds());
      inWindow.set(scope, { deadline: body.expiresAt, handle: result.eventHandle });
      accepted.set(result.eventHandle, { capability: current.capabilityId, scope, deadline: body.expiresAt });
      expect(h.delivery.submitSend(body, proof)).toEqual({ status: "deduplicated", eventHandle: inWindow.get(scope)!.handle });
      repeatSeen++;
    }
    expect(h.store.sizes("alert").records).toBeLessThanOrEqual(24);
    expect(h.store.sizes("alert").pending).toBeLessThanOrEqual(16);
    expect(h.store.db.prepare("SELECT MAX(total) AS peak FROM delivery_usage_count").get()?.peak).toBeLessThanOrEqual(400);
    expect(h.store.db.prepare("SELECT COUNT(*) AS count FROM delivery_cooldown").get()?.count).toBeLessThanOrEqual(20);
  }
  h.advance(10_000);
  await h.spin();
  expect(h.store.sizes("alert")).toEqual({ records: 0, pending: 0 });
  expect(repeatSeen).toBeGreaterThan(20);
  expect(revokedAt.size).toBeGreaterThan(5);
  expect(count(h, "retried")).toBeGreaterThan(0);
  expect(count(h, "expired")).toBeGreaterThan(0);

  for (const submission of h.submissions) {
    const info = accepted.get(JSON.parse(submission.body).eventHandle)!;
    expect(submission.at).toBeLessThan(info.deadline * 1000);
    expect(submission.at).toBeLessThan(revokedAt.get(info.capability) ?? Infinity);
  }
  const history = new Map<string, FakeRequest>();
  for (const request of h.fake.requests) {
    const info = accepted.get(JSON.parse(request.body).eventHandle)!;
    const previous = history.get(info.scope);
    if (previous) {
      expect(previous.acknowledged).toBe(false);
      expect(request.headers["apns-id"]).toBe(previous.headers["apns-id"]);
      expect(request.headers["apns-collapse-id"]).toBe(previous.headers["apns-collapse-id"]);
    }
    history.set(info.scope, request);
  }
  expect(h.fake.requests.length).toBeGreaterThan(10);
});
