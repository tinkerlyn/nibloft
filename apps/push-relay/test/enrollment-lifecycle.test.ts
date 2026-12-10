import { afterEach, expect, it } from "vitest";
import {
  CAPABILITY_TTL_SECONDS,
  TERMINAL_STATE_TTL_SECONDS,
  acceptsRegistrationCommit,
  acceptsRegistrationPrepare,
  buildRegistrationIntent,
  capabilityReceiptSchema,
  enrollmentErrorSchema,
} from "@nibloft/mobile-push-contract";
import { nodePushCrypto } from "../src/delivery/crypto.js";
import { clientHeader, relayRequest, setupEnrolled, signatureHeader, source, type EnrollmentHarness } from "./enrollment-support.js";
import { instanceKey, opaque, signFor, testRoute } from "./support.js";

let h: EnrollmentHarness | undefined;
afterEach(async () => {
  await h?.close();
});

it("accepts enrolment, coalesces exact starts, verifies the APNs receipt and keeps proof retries idempotent", async () => {
  const relay = (h = await setupEnrolled());
  const server = instanceKey();
  const app = instanceKey();
  const start = await relay.startBody(server, app);
  expect((await relay.start({ ...start, nonce: opaque(32) }, app)).data.status).toBe("nonce_invalid");
  expect((await relay.start({ ...start, target: { ...start.target, topic: "other.bundle" } }, app)).data.status).toBe("route_unavailable");
  expect((await relay.start(start, instanceKey())).data.status).toBe("enrollment_rejected");
  const started = await relay.start(start, app);
  expect(started).toMatchObject({ code: 202, data: { nonce: start.nonce, expiresAt: relay.seconds() + 120 } });
  expect(await relay.start(start, app)).toMatchObject({ code: 202, data: started.data });
  expect((await relay.start({ ...start, replaces: opaque(24) }, app)).data.status).toBe("attempt_spent");
  const forgedProof = { instanceHandle: start.instanceHandle, installationId: start.installationId, nonce: start.nonce, receipt: opaque(32) };
  expect((await relay.signed(relay.relay.origin, "/v1/enrollment/proof", app, { action: "enrollment-proof", body: forgedProof })).data.status).toBe(
    "enrollment_rejected",
  );

  // A proof near the challenge deadline keeps its independent two-minute grant lifetime.
  relay.advance(110);
  const proof = await relay.prove(start, app);
  const row = relay.relay.store.db.prepare("SELECT secret FROM enrollment_attempt").get();
  expect(row?.secret).toBeNull();
  expect((await relay.start(start, app)).data.status).toBe("attempt_spent");
  relay.advance(12);
  expect((await relay.signed(relay.relay.origin, "/v1/enrollment/proof", app, { action: "enrollment-proof", body: proof.body })).data.grant).toBe(proof.grant);
  const redeem = { installationId: app.instanceHandle, grant: proof.grant, expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS };
  expect((await relay.redeem(server, { ...redeem, expiresAt: relay.seconds() + 30 })).data.status).toBe("time_out_of_window");
  expect((await relay.redeem(server, { ...redeem, installationId: instanceKey().instanceHandle })).data.status).toBe("enrollment_rejected");
  const foreign = await relay.redeem(instanceKey(), redeem);
  expect(foreign.data).toEqual((await relay.redeem(server, { ...redeem, grant: opaque(32) })).data);
  const issued = await relay.redeem(server, redeem);
  expect(issued.code).toBe(200);
  expect((await relay.redeem(server, redeem)).data.status).toBe("enrollment_rejected");
  const cap = capabilityReceiptSchema.parse(issued.data);
  expect(cap).toMatchObject({ installationId: app.instanceHandle, instanceHandle: server.instanceHandle, expiresAt: redeem.expiresAt });
  expect(relay.fake.requests).toHaveLength(1);
});

it("scopes sends, feedback, grants, revokes and installation keys to their owners", async () => {
  const relay = (h = await setupEnrolled());
  const a = await relay.enroll();
  const b = await relay.enroll();
  const otherA = await relay.enroll(a.server);
  const rejected = await relay.send(b.server, a.capability);
  expect(rejected).toMatchObject({ code: 404, data: { status: "capability_unknown" } });
  expect((await relay.feedback(b.server, a.capability)).data).toEqual((await relay.feedback(b.server, { ...a.capability, capabilityId: opaque(24) })).data);
  expect((await relay.revoke(b.server, a.app, "sender-revoke", a.server.instanceHandle)).data.status).toBe("enrollment_rejected");
  expect((await relay.revoke(b.server, a.app, "sender-revoke")).data.status).toBe("revoked");
  relay.advance(30);
  const wrongServer = await relay.startBody(b.server, a.app, a.body.target, a.capability.capabilityId);
  expect((await relay.start(wrongServer, a.app)).data.status).toBe("enrollment_rejected");
  const wrongInstallation = await relay.startBody(a.server, a.app, a.body.target, otherA.capability.capabilityId);
  expect((await relay.start(wrongInstallation, a.app)).data.status).toBe("capability_mismatch");
  const sameKey = opaque(16);
  const first = relay.sendBody(a.capability, { idempotencyKey: sameKey });
  const result = await relay.send(a.server, a.capability, first);
  expect(result).toMatchObject({ code: 202, data: { status: "accepted" } });
  expect(await relay.send(a.server, a.capability, first)).toMatchObject({ code: 200, data: { status: "deduplicated", eventHandle: result.data.eventHandle } });
  expect((await relay.send(a.server, a.capability, { ...first, kind: "reminder_due" })).data.status).toBe("idempotency_conflict");
  expect((await relay.send(a.server, otherA.capability, relay.sendBody(otherA.capability, { idempotencyKey: sameKey }))).data.status).toBe("accepted");
  expect((await relay.send(b.server, b.capability)).data.status).toBe("accepted");
  expect((await relay.send(a.server, a.capability, { ...first, expiresAt: relay.seconds() })).data.status).toBe("time_out_of_window");
  expect((await relay.feedback(a.server, a.capability, relay.seconds())).data.status).toBe("time_out_of_window");
  expect((await relay.feedback(a.server, a.capability)).data.status).toBe("active");
  await relay.until(() => relay.fake.requests.filter((r) => r.headers["apns-push-type"] === "alert").length === 3);
  const sent = relay.fake.requests.filter((r) => r.headers["apns-push-type"] === "alert");
  for (const enrolled of [a, b, otherA]) {
    const request = sent.find((r) => JSON.parse(r.body).installationId === enrolled.body.installationId);
    expect(request?.headers[":path"]).toBe(`/3/device/${Buffer.from(enrolled.body.target.deviceToken, "base64url").toString("hex")}`);
  }
});

it("renews and rotates before lapse, fences expiry across clock correction and enrols after lapse", async () => {
  const relay = (h = await setupEnrolled());
  const first = await relay.enroll();
  relay.advance(4 * 86400);
  const oldSend = await relay.send(first.server, first.capability);
  expect(oldSend.code).toBe(202);
  relay.relay.store.db.prepare("UPDATE delivery SET readyAt = ? WHERE id = ?").run(relay.now() + 2000, oldSend.data.eventHandle);
  const renewed = await relay.enroll(first.server, first.app, first.body.target, first.capability.capabilityId);
  expect(renewed.capability.capabilityId).not.toBe(first.capability.capabilityId);
  expect((await relay.feedback(first.server, first.capability)).data.status).toBe("capability_revoked");
  expect(relay.relay.store.sizes("alert").pending).toBe(0);
  relay.advance(3);
  await relay.spin();
  expect(relay.fake.requests.some((r) => JSON.parse(r.body).eventHandle === oldSend.data.eventHandle)).toBe(false);

  relay.advance(renewed.capability.expiresAt - relay.seconds() - 2);
  const nearDeadline = await relay.send(first.server, renewed.capability);
  expect(nearDeadline.code).toBe(202);
  relay.advance(-60);
  expect((await relay.feedback(first.server, renewed.capability)).data.status).toBe("active");
  relay.advance(62);
  expect((await relay.send(first.server, renewed.capability)).data.status).toBe("capability_expired");
  relay.advance(-1);
  expect((await relay.feedback(first.server, renewed.capability)).data.status).toBe("capability_expired");
  await relay.spin();
  expect(relay.fake.requests.some((r) => JSON.parse(r.body).eventHandle === nearDeadline.data.eventHandle)).toBe(false);
  relay.advance(31);
  const afterLapse = await relay.enroll(first.server, first.app, first.body.target, opaque(24));
  expect((await relay.feedback(first.server, afterLapse.capability)).data.status).toBe("active");
});

it("retains pair tombstones for 24 hours and recovers with a fresh installation key", async () => {
  const relay = (h = await setupEnrolled());
  const first = await relay.enroll();
  relay.advance(31);
  const send = await relay.send(first.server, first.capability);
  const pending = await relay.startBody(first.server, first.app, first.body.target, first.capability.capabilityId);
  expect((await relay.start(pending, first.app)).code).toBe(202);
  expect((await relay.revoke(first.server, first.app, "app-revoke")).data.status).toBe("revoked");
  expect((await relay.revoke(first.server, first.app, "sender-revoke")).data.status).toBe("revoked");
  expect((await relay.start(pending, first.app)).data.status).toBe("enrollment_rejected");
  expect((await relay.feedback(first.server, first.capability)).data.status).toBe("capability_revoked");
  expect(relay.relay.store.sizes("alert").pending).toBe(0);
  expect(relay.relay.store.sizes("challenge").pending).toBe(0);
  await relay.spin();
  expect(relay.fake.requests.some((r) => JSON.parse(r.body).eventHandle === send.data.eventHandle)).toBe(false);
  const fresh = await relay.enroll(first.server, instanceKey(), first.body.target);
  expect(fresh.capability.installationId).not.toBe(first.capability.installationId);
  const unknownApp = instanceKey();
  expect((await relay.revoke(first.server, unknownApp, "sender-revoke")).data.status).toBe("revoked");
  expect((await relay.start(await relay.startBody(first.server, unknownApp), unknownApp)).data.status).toBe("enrollment_rejected");
  relay.advance(TERMINAL_STATE_TTL_SECONDS);
  expect((await relay.feedback(first.server, first.capability)).data.status).toBe("capability_unknown");
  expect((await relay.start(await relay.startBody(first.server, unknownApp), unknownApp)).code).toBe(202);
});

it("applies APNs invalidation only to the exact generation and honors its registration timestamp", async () => {
  const relay = (h = await setupEnrolled());
  const original = await relay.enroll();
  relay.advance(31);
  const target = { ...original.body.target, deviceToken: opaque(32) };
  const newer = await relay.enroll(original.server, original.app, target, original.capability.capabilityId);
  expect(
    relay.relay.store.transaction(() =>
      relay.relay.enrollment.retireInvalidToken({
        instanceHandle: original.server.instanceHandle,
        capabilityId: original.capability.capabilityId,
        observedAt: relay.seconds(),
      }),
    ),
  ).toBe(false);
  expect((await relay.feedback(newer.server, newer.capability)).data.status).toBe("active");
  relay.fake.script(() => ({ kind: "reply", status: 410, reason: "Unregistered", timestamp: (relay.seconds() - 1) * 1000 }));
  await relay.send(newer.server, newer.capability);
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  expect((await relay.feedback(newer.server, newer.capability)).data.status).toBe("active");
  relay.fake.script(() => ({ kind: "reply", status: 410, reason: "Unregistered", timestamp: relay.now() }));
  const invalid = await relay.send(newer.server, newer.capability);
  const held = await relay.send(newer.server, newer.capability);
  relay.relay.store.db.prepare("UPDATE delivery SET readyAt = ? WHERE id = ?").run(relay.now() + 2000, held.data.eventHandle);
  await relay.until(() => relay.relay.store.sizes("alert").pending === 0);
  expect((await relay.feedback(newer.server, newer.capability)).data.status).toBe("token_invalid");
  expect((await relay.send(newer.server, newer.capability)).data.status).toBe("token_invalid");
  expect(relay.fake.requests.some((r) => JSON.parse(r.body).eventHandle === invalid.data.eventHandle)).toBe(true);
  expect(relay.fake.requests.some((r) => JSON.parse(r.body).eventHandle === held.data.eventHandle)).toBe(false);
});

it("rolls back both sides if persistence fails between delivery and enrolment writes", async () => {
  const relay = (h = await setupEnrolled());
  const server = instanceKey();
  const app = instanceKey();
  const start = await relay.startBody(server, app);
  const { db } = relay.relay.store;
  db.exec("CREATE TRIGGER fail_attempt BEFORE INSERT ON enrollment_attempt BEGIN SELECT RAISE(ABORT, 'injected'); END");
  expect((await relay.start(start, app)).code).toBe(503);
  expect(relay.relay.store.sizes("challenge").records).toBe(0);
  expect(relay.relay.enrollment.attempt(start.installationId, start.nonce)).toBeUndefined();
  db.exec("DROP TRIGGER fail_attempt");
  expect((await relay.start(start, app)).code).toBe(202);
  const { grant } = await relay.prove(start, app);
  const issued = await relay.redeem(server, { installationId: start.installationId, grant, expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS });
  const cap = capabilityReceiptSchema.parse(issued.data);
  await relay.send(server, cap);
  db.exec("CREATE TRIGGER fail_cancel BEFORE UPDATE OF pending ON delivery WHEN old.lane = 'alert' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  expect((await relay.revoke(server, app, "app-revoke")).code).toBe(503);
  expect(relay.relay.store.sizes("alert").pending).toBe(1);
  expect(relay.relay.enrollment.tombstone(start.instanceHandle, start.installationId)).toBeUndefined();
  expect((await relay.feedback(server, cap)).data.status).toBe("active");
  db.exec("DROP TRIGGER fail_cancel");
  expect((await relay.revoke(server, app, "app-revoke")).data.status).toBe("revoked");
  expect(relay.relay.store.sizes("alert").pending).toBe(0);
});

it("a fresh relay database reports capability_unknown and permits the same installation to enrol", async () => {
  const relay = (h = await setupEnrolled());
  const first = await relay.enroll();
  const principal = { sessionId: opaque(16), userId: opaque(16) };
  await relay.freshDatabase();
  expect((await relay.send(first.server, first.capability)).data.status).toBe("capability_unknown");
  expect((await relay.feedback(first.server, first.capability)).data.status).toBe("capability_unknown");
  expect(acceptsRegistrationPrepare(principal, principal)).toBe(true);
  const renewed = await relay.startBody(first.server, first.app, first.body.target, first.capability.capabilityId);
  expect((await relay.start(renewed, first.app)).code).toBe(202);
  const { grant } = await relay.prove(renewed, first.app);
  const intent = buildRegistrationIntent(
    {
      instanceHandle: first.server.instanceHandle,
      installationId: first.app.instanceHandle,
      instanceId: Buffer.alloc(16, 5).toString("hex"),
      intentId: opaque(24),
    },
    relay.seconds(),
  );
  const body = { ...intent, grant };
  Reflect.deleteProperty(body, "expiresAt");
  const { signature } = signFor(first.app, { action: "registration-commit", body });
  expect(
    acceptsRegistrationCommit({ body, signature, principal, stored: { ...principal, intent, consumed: false }, now: relay.seconds(), crypto: nodePushCrypto }),
  ).toBe(true);
  const second = await relay.redeem(first.server, { installationId: first.app.instanceHandle, grant, expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS });
  expect(second.code).toBe(200);
  expect(second.data.capabilityId).not.toBe(first.capability.capabilityId);
  expect((await relay.send(first.server, capabilityReceiptSchema.parse(second.data))).data.status).toBe("accepted");
});

it("enforces the target's three challenges per hour and eight live installations across instances", async () => {
  const relay = (h = await setupEnrolled());
  const target = { ...testRoute, deviceToken: opaque(32) };
  for (let burst = 0; burst < 2; burst++) {
    for (let i = 0; i < 3; i++) await relay.enroll(instanceKey(), instanceKey(), target);
    const next = instanceKey();
    const app = instanceKey();
    const blocked = await relay.start(await relay.startBody(next, app, target), app);
    expect(blocked.code).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("3600");
    relay.advance(3600);
  }
  for (let i = 0; i < 2; i++) await relay.enroll(instanceKey(), instanceKey(), target);
  const server = instanceKey();
  const app = instanceKey();
  const start = await relay.startBody(server, app, target);
  expect((await relay.start(start, app)).code).toBe(202);
  const { grant } = await relay.prove(start, app);
  const full = await relay.redeem(server, { installationId: app.instanceHandle, grant, expiresAt: relay.seconds() + CAPABILITY_TTL_SECONDS });
  expect(full.code).toBe(409);
  expect(enrollmentErrorSchema.parse(full.data).status).toBe("installation_limit");
});

it("rejects malformed or repeated input before state changes", async () => {
  const relay = (h = await setupEnrolled());
  const server = instanceKey();
  const app = instanceKey();
  const body = await relay.startBody(server, app);
  const url = relay.relay.origin + "/v1/enrollment/start";
  const request = (raw: string, signature?: string) =>
    fetch(url, {
      method: "POST",
      body: raw,
      headers: { [clientHeader]: source, ...(signature ? { [signatureHeader]: signature } : {}) },
    });
  const nested = JSON.stringify(body).replace('"topic":', '"topic":"other.bundle","top\\u0069c":');
  for (const payload of [nested, "{", JSON.stringify({ ...body, target: { ...body.target, other: "foo" } }), " ".repeat(2049)]) {
    const result = await request(payload);
    expect(result.status).toBe(400);
    expect((await result.json()).status).toBe("payload_rejected");
  }
  const signature = signFor(app, { action: "enrollment-start", body }).signature;
  expect((await request(JSON.stringify(body), `${signature}, ${signature}`)).status).toBe(409);
  expect(relay.relay.store.sizes("challenge").records).toBe(0);
  expect((await relayRequest(relay.relay.origin, "/discovery", "GET")).headers.get("cache-control")).toBe("no-store");
});
