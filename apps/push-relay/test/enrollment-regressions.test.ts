import { CAPABILITY_TTL_SECONDS, capabilityReceiptSchema, type EnrollmentStart } from "@nibloft/mobile-push-contract";
import { afterEach, expect, it, vi } from "vitest";
import { clientHeader, relayRequest, setupEnrolled, type EnrollmentHarness } from "./enrollment-support.js";
import { instanceKey, opaque, testRoute } from "./support.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let h: EnrollmentHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function batch<T>(count: number, work: (i: number) => Promise<T>, width = 30) {
  const out: T[] = [];
  for (let i = 0; i < count; i += width) out.push(...(await Promise.all(Array.from({ length: Math.min(width, count - i) }, (_, j) => work(i + j)))));
  return out;
}

it("invalid signatures across 20 sources cannot spend the verified start or renewal budgets", async () => {
  const relay = (h = await setupEnrolled());
  const victim = await relay.enroll();
  relay.advance(3600);
  const nonce = await relay.nonce("203.0.113.250");
  const forger = instanceKey();
  // Garbage: random installation key, signature from an unrelated key. Never passes the signature check.
  const junk = (): EnrollmentStart => ({
    instanceHandle: victim.server.instanceHandle,
    installationId: instanceKey().instanceHandle,
    nonce,
    target: { ...testRoute, deviceToken: opaque(32) },
    replaces: null,
  });
  const statuses = await batch(600, (i) => relay.start(junk(), forger, `203.0.113.${Math.floor(i / 30) + 1}`).then((r) => r.data.status));
  expect(statuses.every((s) => s === "enrollment_rejected")).toBe(true);

  const renewed = await relay.enroll(victim.server, victim.app, victim.body.target, victim.capability.capabilityId, "198.51.100.99");
  expect(renewed.capability.capabilityId).not.toBe(victim.capability.capabilityId);
  const fresh = await relay.enroll(victim.server, instanceKey(), undefined, null, "198.51.100.98");
  expect(fresh.capability.instanceHandle).toBe(victim.server.instanceHandle);
}, 120_000);

it("nonce issuance across 60 IPv6 sources cannot prevent nonce issuance or either form of revoke at other sources", async () => {
  const relay = (h = await setupEnrolled());
  const a = await relay.enroll();
  const b = await relay.enroll();
  relay.advance(60);
  const codes = await batch(3600, (i) =>
    relayRequest(relay.relay.origin, "/v1/nonce", "GET", undefined, {
      [clientHeader]: `2001:db8:0:${(i % 60).toString(16)}::1`,
    }).then((r) => r.code),
  );
  expect(codes.filter((c) => c === 200)).toHaveLength(3600);
  const answer = await relayRequest(relay.relay.origin, "/v1/nonce", "GET", undefined, { [clientHeader]: "198.51.100.200" });
  expect(answer.code).toBe(200);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  expect(answer.headers.get("x-accel-expires")).toBe(`@${relay.seconds() + 29}`);
  const appAddress = "198.51.100.201";
  const senderAddress = "198.51.100.202";
  const appRevoke = { instanceHandle: a.capability.instanceHandle, installationId: a.capability.installationId, nonce: await relay.nonce(appAddress) };
  const senderRevoke = { instanceHandle: b.capability.instanceHandle, installationId: b.capability.installationId, nonce: await relay.nonce(senderAddress) };
  expect(
    (await relay.signed(relay.relay.origin, "/v1/installation/revoke/app", a.app, { action: "app-revoke", body: appRevoke }, appAddress)).data.status,
  ).toBe("revoked");
  expect(
    (await relay.signed(relay.relay.origin, "/v1/installation/revoke/sender", b.server, { action: "sender-revoke", body: senderRevoke }, senderAddress)).data
      .status,
  ).toBe("revoked");
  relay.advance(30);
  const next = await relayRequest(relay.relay.origin, "/v1/nonce", "GET", undefined, { [clientHeader]: "198.51.100.200" });
  expect(next.data.nonce).not.toBe(answer.data.nonce);
  expect(next.headers.get("x-accel-expires")).toBe(`@${relay.seconds() + 29}`);
}, 240_000);

it("token changes can fill general slots but cannot take another server's renewal reserve", async () => {
  // Scaled down: 10 records, 4 reserved for renewals, per-server renewal share 3.
  const relay = (h = await setupEnrolled({ limits: { challengeRecords: 10 }, challengeRenewalReserve: 4 }));
  const attackerA = await relay.enroll();
  const attackerB = await relay.enroll();
  const victim = await relay.enroll();
  relay.advance(3600);
  let address = 1;
  const renewWithMadeUpToken = async (who: typeof attackerA) => {
    const addr = `203.0.113.${address++}`;
    const body = await relay.startBody(who.server, who.app, { ...testRoute, deviceToken: opaque(32) }, who.capability.capabilityId, addr);
    return (await relay.start(body, who.app, addr)).code;
  };
  // One renewal start per installation key per 30-second nonce window; each record lives about 120 seconds.
  expect(await renewWithMadeUpToken(attackerA)).toBe(202);
  expect(await renewWithMadeUpToken(attackerB)).toBe(202);
  relay.advance(30);
  expect(await renewWithMadeUpToken(attackerA)).toBe(202);
  expect(await renewWithMadeUpToken(attackerB)).toBe(202);
  expect(await renewWithMadeUpToken(attackerA)).toBe(409); // An exact nonce cannot be reused with a different token.
  relay.advance(30);
  expect(await renewWithMadeUpToken(attackerA)).toBe(202);
  expect(await renewWithMadeUpToken(attackerB)).toBe(202);
  await relay.spin();
  const db = relay.relay.store.db;
  expect(db.prepare("SELECT COUNT(*) AS n FROM delivery WHERE lane = 'challenge' AND challengeRenewal = 0").get()!.n).toBe(6);
  expect(db.prepare("SELECT COUNT(*) AS n FROM delivery WHERE lane = 'challenge' AND challengeRenewal = 1").get()!.n).toBe(0);
  const fresh = instanceKey();
  expect((await relay.start(await relay.startBody(instanceKey(), fresh, undefined, null, "198.51.100.78"), fresh, "198.51.100.78")).code).toBe(429);
  const genuine = await relay.enroll(victim.server, victim.app, victim.body.target, victim.capability.capabilityId, "198.51.100.77");
  expect(genuine.capability.capabilityId).not.toBe(victim.capability.capabilityId);
  expect(db.prepare("SELECT COUNT(*) AS n FROM delivery WHERE lane = 'challenge' AND challengeRenewal = 1").get()!.n).toBe(1);
});

it("invalid-token feedback retires only the reporting server's generation when two servers share a token", async () => {
  const relay = (h = await setupEnrolled());
  const target = { ...testRoute, deviceToken: opaque(32) };
  const a = await relay.enroll(instanceKey(), instanceKey(), target);
  const b = await relay.enroll(instanceKey(), instanceKey(), target);
  relay.fake.script(() => ({ kind: "reply", status: 410, reason: "Unregistered", timestamp: relay.now() }));
  await relay.send(a.server, a.capability);
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("token_invalid");
  expect((await relay.feedback(b.server, b.capability)).data.status).toBe("active");
});

it("retention - after rotation, lapse and grant expiry the database holds no device token", async () => {
  const relay = (h = await setupEnrolled());
  const first = await relay.enroll();
  relay.advance(3600);
  const renewed = await relay.enroll(first.server, first.app, first.body.target, first.capability.capabilityId);
  // An unredeemed grant for a second key.
  const other = instanceKey();
  const start = await relay.startBody(first.server, other);
  await relay.start(start, other);
  await relay.prove(start, other);
  const db = relay.relay.store.db;
  const tokens = () =>
    (db.prepare("SELECT COUNT(*) AS n FROM enrollment_capability WHERE deviceToken IS NOT NULL").get()!.n as number) +
    (db.prepare("SELECT COUNT(*) AS n FROM enrollment_attempt WHERE deviceToken IS NOT NULL").get()!.n as number);
  expect(tokens()).toBe(2); // the live renewed capability + the outstanding grant
  relay.advance(121);
  relay.relay.service.cleanup();
  expect(tokens()).toBe(1);
  relay.advance(renewed.capability.expiresAt - relay.seconds());
  relay.relay.service.cleanup();
  expect(tokens()).toBe(0);
  const tombstone = db.prepare("SELECT * FROM enrollment_tombstone").all();
  expect(tombstone).toHaveLength(0);
});

it("renewal redeem racing a send under the old generation leaves no deliverable alert for the old generation", async () => {
  const relay = (h = await setupEnrolled());
  for (let round = 0; round < 8; round++) {
    const first = await relay.enroll();
    relay.advance(3600);
    const body = await relay.startBody(first.server, first.app, first.body.target, first.capability.capabilityId);
    await relay.start(body, first.app);
    const { grant } = await relay.prove(body, first.app);
    const [sent, issued] = await Promise.all([
      relay.send(first.server, first.capability),
      relay.redeem(first.server, { installationId: first.app.instanceHandle, grant, expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS }),
    ]);
    expect(issued.code).toBe(200);
    capabilityReceiptSchema.parse(issued.data);
    expect([202, 410]).toContain(sent.code);
    const live = relay.relay.store.db
      .prepare("SELECT COUNT(*) AS n FROM delivery WHERE lane = 'alert' AND pending = 1 AND reference = ?")
      .get(first.capability.capabilityId)!.n;
    expect(live).toBe(0);
  }
}, 120_000);

it("a grant cannot be redeemed again after its capability turns token_invalid inside the grant's lifetime", async () => {
  const relay = (h = await setupEnrolled());
  const first = await relay.enroll();
  relay.fake.script(() => ({ kind: "reply", status: 410, reason: "Unregistered", timestamp: relay.now() }));
  await relay.send(first.server, first.capability);
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  expect((await relay.feedback(first.server, first.capability)).data.status).toBe("token_invalid");
  const again = await relay.redeem(first.server, {
    installationId: first.app.instanceHandle,
    grant: first.proof.grant,
    expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS,
  });
  expect(again.data.status).toBe("enrollment_rejected");
});
