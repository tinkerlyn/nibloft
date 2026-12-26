// Regression tests from the independent security review of the push contract. Each states a property the
// contract claims and attacks it. Where the design changed, the test checks the stricter replacement property.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  apnsAlertPayloadSchema,
  buildApnsAlert,
  capabilityIdSchema,
  computeEnrollmentReceipt,
  decideEnrollmentProof,
  decideEnrollmentRedeem,
  decideEnrollmentStart,
  decideInstallationRevoke,
  decidePushFeedback,
  decidePushSend,
  deriveCollapseId,
  enrollmentErrorSchema,
  enrollmentStartSchema,
  installationIdSchema,
  instanceHandleSchema,
  parsePushBody,
  pushSigningBytes,
  pushTapTarget,
  registrationCommitSchema,
  relayNonceFor,
  relayRejection,
  sendRequestSchema,
  verifyPushAction,
  verifyPushSignature,
  verifyRelayNonce,
  type CapabilityState,
  type LocalPushBinding,
  type SignedInProfile,
} from "../src/index.js";
import ed25519 from "./fixtures/ed25519.json";
import fixtures from "./fixtures/messages.json";
import { b64u, nodeCrypto, signWith } from "./support.js";

const { now, messages } = fixtures;
const crypto = nodeCrypto;
const { instanceHandle, installationId } = messages.capability;

// Small-order Ed25519 points. With A = identity and R = identity, S = 0 satisfies [S]B = R + [k]A for every message.
const identityPoint = Buffer.alloc(32);
identityPoint[0] = 1;
const weakKey = b64u(identityPoint);
const universalSignature = b64u(Buffer.concat([identityPoint, Buffer.alloc(32)]));

describe("1. server-chosen bytes never reach Apple or the device", () => {
  const minted = { eventHandle: fixtures.sendResponses[0].eventHandle!, collapseId: ed25519.collapseId.collapseId, acceptedAt: now };
  const target = { environment: "production" as const, topic: "dev.nibloft.ipad", installationId };

  it("rejects a send that carries chosen text followed by one non-printable byte as an event handle", () => {
    const handle = b64u(Buffer.concat([Buffer.from("Mtg w/ Bob @ 3pm, rm 4B", "ascii"), Buffer.from([0])]));
    expect(sendRequestSchema.safeParse({ ...messages.send, eventHandle: handle }).success).toBe(false);
  });

  it("rejects a send that carries a resource UUID as an event handle, and the payload holds only the relay-minted handle", () => {
    const handle = b64u(Buffer.concat([Buffer.from("f840e641efcc4ab29ed81aae65134802", "hex"), Buffer.alloc(8)]));
    expect(sendRequestSchema.safeParse({ ...messages.send, eventHandle: handle }).success).toBe(false);
    expect(buildApnsAlert("mention", minted, target).payload.eventHandle).toBe(minted.eventHandle);
  });

  it("keeps the idempotency key out of the collapse ID and every other APNs field", () => {
    const idempotencyKey = b64u(Buffer.concat([Buffer.from("alice@corp.io!", "ascii"), Buffer.from([1, 2])]));
    const relayKey = randomBytes(32);
    const collapseId = deriveCollapseId(crypto, relayKey, { instanceHandle, installationId, idempotencyKey });
    const request = JSON.stringify(buildApnsAlert("mention", { ...minted, collapseId }, target));
    expect(request).not.toContain(idempotencyKey);
    expect(request).not.toContain(Buffer.from(idempotencyKey, "base64url").toString("hex"));
    expect(deriveCollapseId(crypto, randomBytes(32), { instanceHandle, installationId, idempotencyKey })).not.toBe(collapseId);
  });

  it("leaves a server only the alert kind and timing in what Apple and the device receive", () => {
    // Whatever the server sends, the APNs request depends only on kind, relay values and the installation.
    const base = buildApnsAlert("reminder_due", minted, target);
    for (const variant of [
      { ...messages.send, idempotencyKey: b64u(randomBytes(16)) },
      { ...messages.send, expiresAt: now + 1 },
      { ...messages.send, capabilityId: b64u(randomBytes(24)) },
    ]) {
      expect(buildApnsAlert(sendRequestSchema.parse(variant).kind, minted, target)).toEqual(base);
    }
  });
});

describe("2. weak (small-order) Ed25519 keys", () => {
  it("the contract rule rejects the identity key's one signature for every message, whatever the platform verifier says", () => {
    // Node accepted this signature until 24.19 and 26.5, which refuse small-order points themselves. The rule must not
    // depend on that, so it is also checked with a verifier that accepts everything.
    const acceptsAll = { ...crypto, ed25519Verify: () => true };
    for (const message of ["anything", "something else"]) {
      expect(verifyPushSignature(crypto, weakKey, Buffer.from(message), universalSignature)).toBe(false);
      expect(verifyPushSignature(acceptsAll, weakKey, Buffer.from(message), universalSignature)).toBe(false);
    }
  });

  it("schemas reject a small-order installation or instance key", () => {
    expect(installationIdSchema.safeParse(weakKey).success).toBe(false);
    expect(instanceHandleSchema.safeParse(weakKey).success).toBe(false);
  });

  it("an enrollment proof cannot be produced without the APNs-delivered secret", () => {
    // A weak key cannot even start.
    expect(enrollmentStartSchema.safeParse({ ...messages.start, installationId: weakKey }).success).toBe(false);
    // An attacker with a stolen token and an honest key of their own starts, but never sees the secret.
    const start = enrollmentStartSchema.parse({ ...messages.start, installationId: ed25519.publicKeys.otherServer });
    const signature = signWith("otherServer", { action: "enrollment-start", body: start });
    expect(
      decideEnrollmentStart({
        body: start,
        signature,
        nonce: { expiresAt: now + 120 },
        pending: undefined,
        addressRetryAfter: null,
        routes: [start.target],
        current: undefined,
        tombstone: undefined,
        now,
        crypto,
      }).status,
    ).toBe("challenge");
    const secretTheAttackerNeverSaw = b64u(randomBytes(32));
    const pending = { start, secret: secretTheAttackerNeverSaw, expiresAt: now + 120, consumed: false };
    for (const guess of [b64u(randomBytes(32)), computeEnrollmentReceipt(crypto, b64u(randomBytes(32)), start)]) {
      const proof = { instanceHandle: start.instanceHandle, installationId: start.installationId, nonce: start.nonce, receipt: guess };
      const proofSignature = signWith("otherServer", { action: "enrollment-proof", body: proof });
      expect(decideEnrollmentProof({ body: proof, signature: proofSignature, pending, now, crypto }).status).toBe("enrollment_rejected");
    }
    // Even fed unparsed, the weak-key universal signature fails.
    const weakPending = { ...pending, start: { ...start, installationId: weakKey } };
    expect(() => computeEnrollmentReceipt(crypto, pending.secret, weakPending.start)).toThrow();
    const weakProof = { instanceHandle: start.instanceHandle, installationId: weakKey, nonce: start.nonce, receipt: b64u(randomBytes(32)) };
    expect(decideEnrollmentProof({ body: weakProof, signature: universalSignature, pending: weakPending, now, crypto }).status).toBe("enrollment_rejected");
  });

  it("a registration commit for a weak installation key needs the key holder", () => {
    expect(registrationCommitSchema.safeParse({ ...messages.commit, installationId: weakKey }).success).toBe(false);
    expect(verifyPushAction(crypto, { action: "registration-commit", body: { ...messages.commit, installationId: weakKey } }, universalSignature)).toBe(false);
  });

  it("only the instance can send or read feedback under its scope, also when the instance key is weak", () => {
    const capability: CapabilityState = { ...messages.capability, instanceHandle: weakKey, state: "active" };
    const send = sendRequestSchema.parse(messages.send);
    const readCapability = (scope: string, id: string) => (scope === weakKey && id === capability.capabilityId ? capability : undefined);
    const proof = { instanceHandle: weakKey, signature: universalSignature };
    expect(decidePushSend({ body: send, proof, readCapability, readAccepted: () => undefined, now, crypto }).status).toBe("capability_unknown");
    const feedback = { capabilityId: capability.capabilityId, validUntil: now + 60 };
    expect(decidePushFeedback({ body: feedback, proof, readCapability, now, crypto })).toBe("capability_unknown");
  });

  it("redeem and revoke under a weak instance key need the instance private key", () => {
    const grant = { instanceHandle: weakKey, installationId: messages.redeem.installationId, expiresAt: now + 120, replaces: null, consumed: false };
    const proof = { instanceHandle: weakKey, signature: universalSignature };
    expect(
      decideEnrollmentRedeem({ body: messages.redeem, proof, readGrant: () => grant, current: undefined, activeForToken: 0, tombstone: undefined, now, crypto })
        .status,
    ).toBe("enrollment_rejected");
    const body = { ...messages.revoke, instanceHandle: weakKey };
    expect(
      decideInstallationRevoke({ action: "sender-revoke", body, proof, nonce: { expiresAt: now + 120 }, pairKnown: true, addressRetryAfter: null, now, crypto })
        .status,
    ).toBe("enrollment_rejected");
  });
});

describe("3. app receipt and tap", () => {
  const payload = apnsAlertPayloadSchema.parse(messages.alert);
  const binding: LocalPushBinding = {
    installationId,
    instanceHandle,
    instanceId: messages.intent.instanceId,
    userId: "a",
    sessionId: "s",
    leaseExpiresAt: messages.capability.expiresAt,
    enabled: true,
  };
  const profileA: SignedInProfile = { profileId: "A", instanceHandle, instanceId: binding.instanceId, userId: "a", sessionId: "s" };

  it("a tap on a delivered banner still opens the event after the five-minute delivery window", () => {
    expect(pushTapTarget(payload, [binding], [profileA])).toEqual({ profileId: "A", eventHandle: payload.eventHandle });
  });

  it("a push for a second signed-in profile goes to that profile and never to the one on screen", () => {
    const otherInstall = ed25519.publicKeys.otherServer;
    const bindingB = { ...binding, installationId: otherInstall, instanceHandle: ed25519.publicKeys.server, userId: "b", sessionId: "t" };
    const profileB = { ...profileA, profileId: "B", userId: "b", sessionId: "t" };
    const pushForB = { ...payload, installationId: otherInstall, aps: { ...payload.aps, "thread-id": otherInstall } };
    expect(pushTapTarget(pushForB, [binding, bindingB], [profileA, profileB])?.profileId).toBe("B");
    expect(pushTapTarget(pushForB, [binding], [profileA])).toBeUndefined();
  });
});

describe("4. canonical signing bytes", () => {
  it("cannot produce bytes for unparsed inputs with a line feed (and different inputs never collide)", () => {
    const base = { ...sendRequestSchema.parse(messages.send), instanceHandle };
    expect(() => pushSigningBytes({ action: "send", body: { ...base, capabilityId: "C\nE" } })).toThrow();
    expect(() => pushSigningBytes({ action: "send", body: { ...base, idempotencyKey: "E\nK" } })).toThrow();
  });

  it("throws instead of silently truncating non-ASCII characters", () => {
    const body = enrollmentStartSchema.parse(messages.start);
    expect(() => pushSigningBytes({ action: "enrollment-start", body: { ...body, target: { ...body.target, topic: "dev.nibloft.ipadĀ" } } })).toThrow();
    expect(() => pushSigningBytes({ action: "enrollment-start", body: { ...body, target: { ...body.target, topic: "dev.nibloft.ipad\u0000" } } })).toThrow();
  });
});

describe("5. schema strictness", () => {
  const send = messages.send;
  it.each([
    ["__proto__ member", `{"__proto__":{"x":1},${JSON.stringify(send).slice(1)}`],
    ["constructor member", `{"constructor":"x",${JSON.stringify(send).slice(1)}`],
    ["array body", `[${JSON.stringify(send)}]`],
    ["string number", JSON.stringify({ ...send, expiresAt: "1800000300" })],
    ["float time", JSON.stringify({ ...send, expiresAt: 1800000300.5 })],
    ["huge time", JSON.stringify({ ...send, expiresAt: 1e300 })],
    ["fullwidth kind", JSON.stringify({ ...send, kind: "ｍention" })],
    ["padded key", JSON.stringify({ ...send, idempotencyKey: send.idempotencyKey + "==" })],
    ["base64 alphabet", JSON.stringify({ ...send, capabilityId: send.capabilityId.replace(/_/g, "/").replace(/-/g, "+") })],
  ])("rejects %s", (_name, text) => {
    expect(parsePushBody(sendRequestSchema, text).success).toBe(false);
  });

  it("rejects a duplicate member with the shared body parser", () => {
    expect(parsePushBody(sendRequestSchema, `{"kind":"mention",${JSON.stringify(send).slice(1)}`)).toEqual({ success: false, failure: "duplicate_member" });
  });

  it("rejects a capability ID with trailing-bit aliasing", () => {
    const id = messages.capability.capabilityId;
    expect(capabilityIdSchema.safeParse(id).success).toBe(true);
    expect(capabilityIdSchema.safeParse(id.slice(0, -1)).success).toBe(false);
  });
});

describe("6. APNs request", () => {
  it("collapse ID stays within 64 bytes and the payload far below 4 KB", () => {
    const built = buildApnsAlert(
      "comment_reply",
      { eventHandle: fixtures.sendResponses[0].eventHandle!, collapseId: ed25519.collapseId.collapseId, acceptedAt: now },
      { installationId, topic: "a".repeat(60) + "." + "b".repeat(67), environment: "production" },
    );
    expect(Buffer.byteLength(built.headers["apns-collapse-id"])).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(JSON.stringify(built.payload))).toBeLessThan(4096);
  });
});

describe("7. clock skew", () => {
  it("enrols and revokes from an iPad whose clock is far off, because only the relay clock is used", () => {
    // The app signs a relay nonce, not a time. Its own clock never enters a signed message.
    const relayKey = Buffer.from(ed25519.nonce.relayKey, "hex");
    const issued = relayNonceFor(crypto, relayKey, now);
    const start = enrollmentStartSchema.parse(messages.start);
    expect(issued.nonce).toBe(start.nonce);
    const nonce = verifyRelayNonce(crypto, relayKey, start.nonce, now);
    const decision = decideEnrollmentStart({
      body: start,
      signature: ed25519.vectors["enrollment-start"].signature,
      nonce,
      pending: undefined,
      addressRetryAfter: null,
      routes: [start.target],
      current: undefined,
      tombstone: undefined,
      now,
      crypto,
    });
    expect(decision.status).toBe("challenge");
    const revokeNonce = verifyRelayNonce(crypto, relayKey, messages.revoke.nonce, now);
    expect(
      decideInstallationRevoke({
        action: "app-revoke",
        body: messages.revoke,
        signature: ed25519.vectors["app-revoke"].signature,
        nonce: revokeNonce,
        pairKnown: true,
        addressRetryAfter: null,
        now,
        crypto,
      }).status,
    ).toBe("revoked");
  });

  it("tells a caller the relay time in every rejection", () => {
    expect(enrollmentErrorSchema.parse(relayRejection("nonce_invalid", now))).toEqual({ status: "nonce_invalid", relayTime: now });
    expect(enrollmentErrorSchema.safeParse({ status: "nonce_invalid" }).success).toBe(false);
  });
});
