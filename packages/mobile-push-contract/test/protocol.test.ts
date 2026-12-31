import { createHash, createPublicKey, randomBytes, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  acceptsPushOnReceipt,
  acceptsRegistrationCommit,
  acceptsRegistrationPrepare,
  apnsAlertPayloadSchema,
  apnsEnrollmentPayloadSchema,
  buildApnsAlert,
  buildApnsEnrollmentChallenge,
  buildRegistrationIntent,
  capabilityReceiptSchema,
  CAPABILITY_TTL_SECONDS,
  classifyEd25519Point,
  collapseIdBytes,
  computeEnrollmentReceipt,
  decideEnrollmentProof,
  decideEnrollmentRedeem,
  decideEnrollmentStart,
  decideInstallationRevoke,
  decidePushFeedback,
  decidePushSend,
  deriveCollapseId,
  DELIVERY_TTL_SECONDS,
  ENROLLMENT_CHALLENGE_TTL_SECONDS,
  ENROLLMENT_GRANT_TTL_SECONDS,
  enrollmentErrorSchema,
  enrollmentGrantSchema,
  enrollmentProofFor,
  enrollmentProofSchema,
  enrollmentReceiptBytes,
  enrollmentRedeemSchema,
  enrollmentStartedSchema,
  enrollmentStartSchema,
  feedbackRequestSchema,
  feedbackResponseSchema,
  installationRevokedSchema,
  installationRevokeSchema,
  installationIdSchema,
  instanceHandleSchema,
  isTombstoned,
  MAX_ACTIVE_INSTALLATIONS_PER_TOKEN,
  MAX_APNS_TOKEN_BYTES,
  MAX_APNS_TOPIC_BYTES,
  MAX_PUSH_BODY_BYTES,
  negotiatePushContract,
  nonceIssuedSchema,
  NONCE_TTL_SECONDS,
  NONCE_WINDOW_SECONDS,
  parsePushBody,
  pickPendingNotification,
  PUSH_RATE_LIMITS,
  pushAlertKindSchema,
  pushKindsOf,
  pushRetryAfter,
  rateRetryAfter,
  pushSigningBytes,
  pushTapTarget,
  pushVersionRangeSchema,
  rateLimitedResponse,
  readInstallationSignature,
  readSenderProof,
  registrationCommitSchema,
  registrationIntentSchema,
  registrationPrepareSchema,
  REGISTRATION_INTENT_TTL_SECONDS,
  relayNonceFor,
  relayRejection,
  sendRequestSchema,
  sendResponseSchema,
  sendRetryAfter,
  SIGNED_CONTROL_TTL_SECONDS,
  TERMINAL_STATE_TTL_SECONDS,
  verifyPushSignature,
  verifyRelayNonce,
  liveInstallation,
  type NonceCheck,
  type AcceptedSend,
  type CapabilityState,
  type InstallationState,
  type LocalPushBinding,
  type PendingEnrollment,
  type PendingGrant,
  type PushSigningInput,
  type SignedInProfile,
} from "../src/index.js";
import ed25519 from "./fixtures/ed25519.json";
import fixtures from "./fixtures/messages.json";
import rejected from "./fixtures/rejected.json";
import { nodeCrypto, privateKey, rawNodeVerify, signWith } from "./support.js";

const { now, messages } = fixtures;
const schemas = {
  discovery: pushVersionRangeSchema,
  nonceIssued: nonceIssuedSchema,
  prepare: registrationPrepareSchema,
  intent: registrationIntentSchema,
  start: enrollmentStartSchema,
  started: enrollmentStartedSchema,
  challenge: apnsEnrollmentPayloadSchema,
  proof: enrollmentProofSchema,
  grant: enrollmentGrantSchema,
  commit: registrationCommitSchema,
  redeem: enrollmentRedeemSchema,
  capability: capabilityReceiptSchema,
  revoke: installationRevokeSchema,
  revoked: installationRevokedSchema,
  send: sendRequestSchema,
  feedback: feedbackRequestSchema,
  alert: apnsAlertPayloadSchema,
} as const;

const start = schemas.start.parse(messages.start);
const proof = schemas.proof.parse(messages.proof);
const redeem = schemas.redeem.parse(messages.redeem);
const revoke = schemas.revoke.parse(messages.revoke);
const send = schemas.send.parse(messages.send);
const feedback = schemas.feedback.parse(messages.feedback);
const challenge = schemas.challenge.parse(messages.challenge);
const commit = schemas.commit.parse(messages.commit);
const capability: CapabilityState = { ...schemas.capability.parse(messages.capability), state: "active" };
const { instanceHandle, installationId } = capability;
const otherKey = ed25519.publicKeys.otherServer;
const route = { environment: start.target.environment, topic: start.target.topic };
const crypto = nodeCrypto;

const nonceKey = Buffer.from(ed25519.nonce.relayKey, "hex");
const nonceCheck = (at = now): NonceCheck => ({ expiresAt: at - (at % NONCE_WINDOW_SECONDS) + NONCE_TTL_SECONDS });
const pending: PendingEnrollment = { start, secret: challenge.secret, expiresAt: messages.started.expiresAt, consumed: false };
const grant: PendingGrant = { instanceHandle, installationId, expiresAt: messages.grant.expiresAt, replaces: null, consumed: false };
const readGrant = (scope: string, value: string) => (scope === instanceHandle && value === messages.grant.grant ? grant : undefined);
const readCapability = (scope: string, id: string) => (scope === instanceHandle && id === capability.capabilityId ? capability : undefined);
const senderProof = { instanceHandle, signature: ed25519.vectors.send.signature };
const redeemProof = { instanceHandle, signature: ed25519.vectors["enrollment-redeem"].signature };
const current: InstallationState = { ...route, instanceHandle, capabilityId: capability.capabilityId, expiresAt: capability.expiresAt, state: "active" };

const startInput = {
  body: start,
  signature: ed25519.vectors["enrollment-start"].signature,
  nonce: nonceCheck(),
  pending: undefined,
  addressRetryAfter: null,
  routes: [route],
  current: undefined,
  tombstone: undefined,
  now,
  crypto,
};

describe("wire formats", () => {
  it.each(Object.keys(schemas) as (keyof typeof schemas)[])("accepts %s and rejects an unknown field", (name) => {
    expect(schemas[name].parse(messages[name])).toEqual(messages[name]);
    expect(schemas[name].safeParse({ ...messages[name], unexpected: "text" }).success).toBe(false);
  });

  it.each(rejected)("rejects $reason", ({ message, value }) => {
    expect(schemas[message as keyof typeof schemas].safeParse(value).success).toBe(false);
  });

  it("accepts each response, requires relay time on rejections and bounds retry hints", () => {
    for (const [schema, rows] of [
      [sendResponseSchema, fixtures.sendResponses],
      [feedbackResponseSchema, fixtures.feedbackResponses],
      [enrollmentErrorSchema, fixtures.enrollmentErrors],
    ] as const) {
      for (const row of rows) {
        expect(schema.parse(row)).toEqual(row);
        if ("relayTime" in row) expect(schema.safeParse({ ...row, relayTime: undefined }).success).toBe(false);
      }
      expect(schema.safeParse(rateLimitedResponse(3_601, now)).success).toBe(false);
      expect(schema.safeParse({ ...rateLimitedResponse(1, now), reason: "custom" }).success).toBe(false);
      expect(schema.parse(rateLimitedResponse(30, now))).toEqual(rateLimitedResponse(30, now));
    }
    expect(sendResponseSchema.parse(relayRejection("time_out_of_window", now))).toEqual({ status: "time_out_of_window", relayTime: now });
    expect(sendResponseSchema.safeParse({ status: "accepted" }).success).toBe(false);
  });

  it("accepts an APNs token up to 256 bytes and a topic up to 128 bytes, and no more", () => {
    const withTarget = (target: Partial<typeof start.target>) => ({ ...messages.start, target: { ...messages.start.target, ...target } });
    const token = (bytes: number) => Buffer.alloc(bytes, 1).toString("base64url");
    expect(MAX_APNS_TOKEN_BYTES).toBe(256);
    expect(MAX_APNS_TOPIC_BYTES).toBe(128);
    expect(enrollmentStartSchema.safeParse(withTarget({ deviceToken: token(1) })).success).toBe(true);
    expect(enrollmentStartSchema.safeParse(withTarget({ deviceToken: token(MAX_APNS_TOKEN_BYTES) })).success).toBe(true);
    expect(enrollmentStartSchema.safeParse(withTarget({ deviceToken: token(MAX_APNS_TOKEN_BYTES + 1) })).success).toBe(false);
    const topic = (bytes: number) => "a".repeat(bytes - 2) + ".b";
    expect(enrollmentStartSchema.safeParse(withTarget({ topic: topic(MAX_APNS_TOPIC_BYTES) })).success).toBe(true);
    expect(enrollmentStartSchema.safeParse(withTarget({ topic: topic(MAX_APNS_TOPIC_BYTES + 1) })).success).toBe(false);
  });

  it("selects the highest common version and detects incompatible peers", () => {
    expect(negotiatePushContract(messages.discovery)).toEqual({ state: "compatible", version: 2 });
    // A relay from before version 2, and a server from before it: both go on with version 1.
    const first = { contractVersion: 1, minContractVersion: 1 };
    expect(negotiatePushContract(first)).toEqual({ state: "compatible", version: 1 });
    expect(negotiatePushContract(messages.discovery, first)).toEqual({ state: "compatible", version: 1 });
    expect(negotiatePushContract({ contractVersion: 4, minContractVersion: 2 }, { contractVersion: 3, minContractVersion: 1 })).toEqual({
      state: "compatible",
      version: 3,
    });
    expect(negotiatePushContract({ contractVersion: 4, minContractVersion: 3 })).toEqual({ state: "update_caller" });
    expect(negotiatePushContract(messages.discovery, { contractVersion: 4, minContractVersion: 3 })).toEqual({ state: "update_peer" });
    expect(negotiatePushContract({ contractVersion: 1, minContractVersion: 2 })).toEqual({ state: "malformed" });
  });
});

describe("fixtures", () => {
  // Every encoded field has one exact length. Anything new must be added here or the lint fails.
  const hexLengths: Record<string, number> = { encoding: 64, relayKey: 64, instanceId: 32, server: 64, app: 64, otherServer: 64 };
  const base64Bytes: Record<string, number> = {
    publicKey: 32,
    instanceHandle: 32,
    installationId: 32,
    "thread-id": 32,
    signature: 64,
    nonce: 32,
    secret: 32,
    receipt: 32,
    grant: 32,
    collapseId: 32,
    capabilityId: 24,
    eventHandle: 24,
    intentId: 24,
    replaces: 24,
    idempotencyKey: 16,
    deviceToken: 32,
  };
  const text = new Set(["status", "kind", "topic", "environment", "name", "verdict", "reason", "loc-key", "signer", "sound", "note"]);

  function lint(value: unknown, path: string[], problems: string[]) {
    if (Array.isArray(value)) return value.forEach((item, index) => lint(item, [...path, String(index)], problems));
    if (value && typeof value === "object") return Object.entries(value).forEach(([key, item]) => lint(item, [...path, key], problems));
    if (typeof value !== "string") return;
    const key = path[path.length - 1];
    const parent = path[path.length - 2];
    const where = path.join(".");
    // Inside the publicKeys map the key names are party names; the values are keys.
    const field = parent === "publicKeys" ? "publicKey" : key;
    if (parent === "seeds" || field in hexLengths) {
      if (!/^[0-9a-f]+$/.test(value) || value.length !== hexLengths[field]) problems.push(`${where}: ${value.length} hex digits`);
    } else if (field in base64Bytes) {
      const bytes = Buffer.from(value, "base64url");
      if (!/^[A-Za-z0-9_-]+$/.test(value) || bytes.length !== base64Bytes[field] || bytes.toString("base64url") !== value) {
        problems.push(`${where}: not ${base64Bytes[field]} canonical base64url bytes`);
      }
    } else if (field === "canonical" || (field === "message" && path[0] === "signatures")) {
      if (!/^([0-9a-f]{2})*$/.test(value)) problems.push(`${where}: not whole hex bytes`);
    } else if (!text.has(field) && !/^\d+$/.test(key)) {
      problems.push(`${where}: unknown fixture field`);
    }
  }

  it.each([
    ["ed25519.json", ed25519],
    ["messages.json", fixtures],
  ])("%s has exact lengths for every encoded field", (_name, data) => {
    const problems: string[] = [];
    lint(data, [], problems);
    expect(problems).toEqual([]);
  });

  it("derives every listed public key from its 32-byte seed", () => {
    for (const [name, seed] of Object.entries(ed25519.seeds)) {
      expect(Buffer.from(seed, "hex")).toHaveLength(32);
      const derived = createPublicKey(privateKey(seed)).export({ format: "jwk" }).x;
      expect(derived).toBe(ed25519.publicKeys[name as keyof typeof ed25519.seeds]);
    }
  });
});

describe("canonical encoding", () => {
  const inputs = Object.entries(ed25519.vectors).map(([action, vector]) => ({ action, body: vector.body }) as PushSigningInput);

  it.each(inputs)("matches the $action vector, its signature and a fresh Node signature", (input) => {
    const vector = ed25519.vectors[input.action];
    const bytes = pushSigningBytes(input);
    expect(Buffer.from(bytes).toString("hex")).toBe(vector.canonical);
    expect(verifyPushSignature(crypto, vector.publicKey, bytes, vector.signature)).toBe(true);
    expect(sign(null, bytes, privateKey(ed25519.seeds[vector.signer as keyof typeof ed25519.seeds])).toString("base64url")).toBe(vector.signature);
    expect(verifyPushSignature(crypto, vector.publicKey, bytes.subarray(0, -1), vector.signature)).toBe(false);
    expect(verifyPushSignature(crypto, vector.publicKey, Buffer.from(JSON.stringify(input)), vector.signature)).toBe(false);
  });

  it("starts with a domain for the action and contract version, so no signature is valid for another action", () => {
    const appRevoke = pushSigningBytes({ action: "app-revoke", body: revoke });
    const senderRevoke = pushSigningBytes({ action: "sender-revoke", body: revoke });
    expect(Buffer.from(appRevoke.subarray(2, 2 + 25)).toString()).toBe("nibloft-push/1/app-revoke");
    expect(Buffer.from(appRevoke).equals(Buffer.from(senderRevoke))).toBe(false);
  });

  it("reproduces the receipt and collapse-ID vectors", () => {
    const { collapseId } = ed25519;
    const receipt = { ...ed25519.receipt, start: enrollmentStartSchema.parse(ed25519.receipt.start) };
    expect(Buffer.from(enrollmentReceiptBytes(receipt.start)).toString("hex")).toBe(receipt.canonical);
    expect(computeEnrollmentReceipt(crypto, receipt.secret, receipt.start)).toBe(receipt.receipt);
    expect(Buffer.from(collapseIdBytes(collapseId.input)).toString("hex")).toBe(collapseId.canonical);
    expect(deriveCollapseId(crypto, Buffer.from(collapseId.relayKey, "hex"), collapseId.input)).toBe(collapseId.collapseId);
    expect(() => deriveCollapseId(crypto, new Uint8Array(31), collapseId.input)).toThrow();
  });
});

describe("key and signature rules", () => {
  it.each(ed25519.points)("classifies $name as $verdict", ({ encoding, verdict }) => {
    const bytes = Buffer.from(encoding, "hex");
    expect(classifyEd25519Point(bytes)).toBe(verdict);
    const valid = verdict === "valid";
    expect(installationIdSchema.safeParse(bytes.toString("base64url")).success).toBe(valid);
    expect(instanceHandleSchema.safeParse(bytes.toString("base64url")).success).toBe(valid);
  });

  it.each(ed25519.signatures)("$name: $verdict", ({ publicKey, message, signature, verdict }) => {
    expect(verifyPushSignature(crypto, publicKey, Buffer.from(message, "hex"), signature)).toBe(verdict === "valid");
  });

  it("documents which edge cases raw Node verification accepts without the rule", () => {
    const rawAccepts = ed25519.signatures.filter((v) => rawNodeVerify(v.publicKey, Buffer.from(v.message, "hex"), v.signature)).map((v) => v.name);
    // Node refuses small-order keys and R values itself since 24.19 and 26.5; earlier versions and Node 22 accept these.
    const dependsOnNodeVersion = [
      "identity key, identity R, S = 0 (verifies for any message without the check)",
      "order-8 key, order-2 R, S = 0",
      "honest key, identity R, S = k·a",
    ];
    expect(ed25519.signatures.map((v) => v.name)).toEqual(expect.arrayContaining(dependsOnNodeVersion));
    // Every version still accepts the mixed-order key, so the contract's own rule stays necessary.
    expect(rawAccepts.filter((name) => !dependsOnNodeVersion.includes(name))).toEqual(["valid signature", "mixed-order key, k mod 8 = 0"]);
  });

  it("never calls the platform verifier for a rejected key or signature", () => {
    const spy = vi.fn(() => true);
    const fake = { ...crypto, ed25519Verify: spy };
    for (const vector of ed25519.signatures.filter((v) => v.reason !== "equation")) {
      expect(verifyPushSignature(fake, vector.publicKey, Buffer.from(vector.message, "hex"), vector.signature)).toBe(false);
    }
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("nonces and enrolment", () => {
  it("issues one stateless nonce per 30-second window that lives two minutes from the window start", () => {
    expect(nonceIssuedSchema.parse(relayNonceFor(crypto, nonceKey, now))).toEqual({ nonce: start.nonce, expiresAt: now + NONCE_TTL_SECONDS, relayTime: now });
    // Every caller in the window gets the same nonce; only relayTime differs.
    const later = relayNonceFor(crypto, nonceKey, now + NONCE_WINDOW_SECONDS - 1);
    expect(later).toEqual({ nonce: start.nonce, expiresAt: now + NONCE_TTL_SECONDS, relayTime: now + NONCE_WINDOW_SECONDS - 1 });
    const next = relayNonceFor(crypto, nonceKey, now + NONCE_WINDOW_SECONDS);
    expect(next.nonce).not.toBe(start.nonce);
    expect(next.expiresAt).toBe(now + NONCE_WINDOW_SECONDS + NONCE_TTL_SECONDS);
    // The window start leads the nonce, big-endian.
    expect(Buffer.from(start.nonce, "base64url").readBigUInt64BE(0)).toBe(BigInt(ed25519.nonce.windowStart));
  });

  it("accepts only its own nonce, from a window on the 30-second grid, until two minutes after the window start", () => {
    expect(verifyRelayNonce(crypto, nonceKey, start.nonce, now)).toEqual({ expiresAt: now + NONCE_TTL_SECONDS });
    expect(verifyRelayNonce(crypto, nonceKey, start.nonce, now + NONCE_TTL_SECONDS - 1)).toEqual({ expiresAt: now + NONCE_TTL_SECONDS });
    expect(verifyRelayNonce(crypto, nonceKey, start.nonce, now + NONCE_TTL_SECONDS)).toBeUndefined();
    // A nonce from a window that has not started yet on the relay's clock.
    expect(verifyRelayNonce(crypto, nonceKey, start.nonce, now - 1)).toBeUndefined();
    // Another relay key, a flipped MAC bit, and a window start off the grid.
    expect(verifyRelayNonce(crypto, Buffer.alloc(32, 1), start.nonce, now)).toBeUndefined();
    const bytes = Buffer.from(start.nonce, "base64url");
    const flipped = Buffer.from(bytes);
    flipped[31] = (flipped[31] ?? 0) ^ 1;
    expect(verifyRelayNonce(crypto, nonceKey, flipped.toString("base64url"), now)).toBeUndefined();
    // A window start off the 30-second grid is refused even with a correct MAC for it.
    const macFor = (windowStart: number) => {
      const domain = Buffer.from("nibloft-push/1/nonce");
      const start = Buffer.alloc(8);
      start.writeBigUInt64BE(BigInt(windowStart));
      const encoded = Buffer.concat([Buffer.from([0, domain.length]), domain, Buffer.from([0, 8]), start]);
      return Buffer.concat([start, Buffer.from(crypto.hmacSha256(nonceKey, encoded)).subarray(0, 24)]).toString("base64url");
    };
    expect(macFor(now)).toBe(start.nonce);
    expect(verifyRelayNonce(crypto, nonceKey, macFor(now + 1), now + 2)).toBeUndefined();
    expect(verifyRelayNonce(crypto, nonceKey, macFor(now + NONCE_WINDOW_SECONDS), now + NONCE_WINDOW_SECONDS + 1)).toBeDefined();
    expect(verifyRelayNonce(crypto, nonceKey, "AAAA", now)).toBeUndefined();
  });

  it("challenges a signed start that uses a fresh nonce and an allowlisted route", () => {
    expect(decideEnrollmentStart(startInput)).toEqual({ status: "challenge", expiresAt: now + ENROLLMENT_CHALLENGE_TTL_SECONDS, verified: true });
    expect(decideEnrollmentStart({ ...startInput, nonce: undefined })).toEqual({ status: "nonce_invalid", verified: false });
    expect(decideEnrollmentStart({ ...startInput, nonce: verifyRelayNonce(crypto, Buffer.alloc(32, 1), start.nonce, now) })).toEqual({
      status: "nonce_invalid",
      verified: false,
    });
    expect(decideEnrollmentStart({ ...startInput, now: startInput.nonce.expiresAt })).toEqual({ status: "nonce_invalid", verified: false });
    expect(decideEnrollmentStart({ ...startInput, signature: ed25519.vectors["enrollment-proof"].signature })).toEqual({
      status: "enrollment_rejected",
      verified: false,
    });
    for (const target of [
      { ...start.target, environment: "sandbox" as const },
      { ...start.target, topic: "dev.other.ipad" },
    ]) {
      const body = { ...start, target };
      const signature = signWith("app", { action: "enrollment-start", body });
      expect(decideEnrollmentStart({ ...startInput, body, signature })).toEqual({ status: "route_unavailable", verified: true });
      expect(decideEnrollmentStart({ ...startInput, body, signature, routes: [route, target] }).status).toBe("challenge");
    }
  });

  it("coalesces an exact retry without a second challenge and rejects a changed start under a spent nonce", () => {
    expect(decideEnrollmentStart({ ...startInput, pending })).toEqual({ status: "coalesced", expiresAt: pending.expiresAt, verified: true });
    const changed = { ...start, target: { ...start.target, deviceToken: Buffer.alloc(32, 7).toString("base64url") } };
    const signature = signWith("app", { action: "enrollment-start", body: changed });
    expect(decideEnrollmentStart({ ...startInput, body: changed, signature, pending })).toEqual({ status: "attempt_spent", verified: true });
    expect(decideEnrollmentStart({ ...startInput, pending: { ...pending, consumed: true } })).toEqual({ status: "attempt_spent", verified: true });
  });

  it("rotates only the live capability on its own route and instance", () => {
    const rotated = { ...start, replaces: capability.capabilityId };
    const signature = signWith("app", { action: "enrollment-start", body: rotated });
    expect(decideEnrollmentStart({ ...startInput, body: rotated, signature, current }).status).toBe("challenge");
    expect(decideEnrollmentStart({ ...startInput, body: rotated, signature, current: { ...current, environment: "sandbox" } }).status).toBe(
      "enrollment_rejected",
    );
    // The same installation key under a second instance is refused while the first holds it.
    expect(decideEnrollmentStart({ ...startInput, body: rotated, signature, current: { ...current, instanceHandle: otherKey } }).status).toBe(
      "enrollment_rejected",
    );
  });

  it("grants only for a receipt computed from the delivered secret", () => {
    const input = { body: proof, signature: ed25519.vectors["enrollment-proof"].signature, pending, now, crypto };
    expect(decideEnrollmentProof(input)).toEqual({ status: "grant", expiresAt: now + ENROLLMENT_GRANT_TTL_SECONDS, verified: true });
    // A consumed attempt answers an exact retry with the grant it already returned, while that grant lives.
    const granted = { ...pending, secret: "", consumed: true, grant: { grant: messages.grant.grant, expiresAt: now + 60, receipt: proof.receipt } };
    expect(decideEnrollmentProof({ ...input, pending: granted })).toEqual({
      status: "grant",
      expiresAt: now + 60,
      existing: messages.grant.grant,
      verified: true,
    });
    expect(decideEnrollmentProof({ ...input, pending: granted, now: now + 60 })).toEqual({ status: "attempt_spent", verified: true });
    expect(decideEnrollmentProof({ ...input, pending: { ...pending, consumed: true } })).toEqual({ status: "enrollment_rejected", verified: false });
    // The retry still needs the same receipt and the signature.
    const otherReceipt = { ...granted, grant: { ...granted.grant, receipt: messages.grant.grant } };
    expect(decideEnrollmentProof({ ...input, pending: otherReceipt })).toEqual({ status: "enrollment_rejected", verified: false });
    expect(decideEnrollmentProof({ ...input, pending: granted, signature: signWith("otherServer", { action: "enrollment-proof", body: proof }) })).toEqual({
      status: "enrollment_rejected",
      verified: false,
    });
    expect(decideEnrollmentProof({ ...input, now: pending.expiresAt }).status).toBe("enrollment_rejected");
    expect(decideEnrollmentProof({ ...input, pending: { ...pending, secret: messages.grant.grant } }).status).toBe("enrollment_rejected");
    expect(decideEnrollmentProof({ ...input, pending: undefined }).status).toBe("enrollment_rejected");
    // A correct receipt with someone else's signature still fails.
    const foreign = signWith("otherServer", { action: "enrollment-proof", body: proof });
    expect(decideEnrollmentProof({ ...input, signature: foreign }).status).toBe("enrollment_rejected");
  });

  it("treats a start after the lease lapsed, or after a revoke or purge, as a fresh enrolment", () => {
    const stale = { ...start, replaces: capability.capabilityId };
    const staleSignature = signWith("app", { action: "enrollment-start", body: stale });
    for (const lapsed of [
      { ...current, expiresAt: now },
      { ...current, state: "capability_revoked" as const },
      { ...current, state: "token_invalid" as const },
      undefined,
    ]) {
      expect(liveInstallation(lapsed, now)).toBeUndefined();
      // `replaces` is ignored whether it is null or names the old capability.
      expect(decideEnrollmentStart({ ...startInput, current: lapsed }).status).toBe("challenge");
      expect(decideEnrollmentStart({ ...startInput, body: stale, signature: staleSignature, current: lapsed }).status).toBe("challenge");
    }
    // Only the holder of the installation key can ask: a valid signature is still the first check.
    expect(decideEnrollmentStart({ ...startInput, current: { ...current, expiresAt: now }, signature: staleSignature }).status).toBe("enrollment_rejected");
  });

  it("answers capability_mismatch while a live capability exists and replaces names another one or none", () => {
    expect(liveInstallation(current, now)).toEqual(current);
    expect(decideEnrollmentStart({ ...startInput, current })).toEqual({ status: "capability_mismatch", verified: true });
    const wrong = { ...start, replaces: Buffer.alloc(24, 9).toString("base64url") };
    const wrongSignature = signWith("app", { action: "enrollment-start", body: wrong });
    expect(decideEnrollmentStart({ ...startInput, body: wrong, signature: wrongSignature, current })).toEqual({
      status: "capability_mismatch",
      verified: true,
    });
    // A live capability under another instance or route is not this caller's to replace, whatever it names.
    expect(decideEnrollmentStart({ ...startInput, current: { ...current, instanceHandle: otherKey } }).status).toBe("enrollment_rejected");
    expect(decideEnrollmentStart({ ...startInput, current: { ...current, topic: "dev.other.ipad" } }).status).toBe("enrollment_rejected");
    expect(enrollmentErrorSchema.parse(relayRejection("capability_mismatch", now))).toEqual({ status: "capability_mismatch", relayTime: now });
  });

  it("builds the proof on the app only for its own pending attempt", () => {
    expect(enrollmentProofFor(crypto, challenge, start)).toEqual(proof);
    expect(enrollmentProofFor(crypto, { ...challenge, nonce: relayNonceFor(crypto, nonceKey, now + NONCE_WINDOW_SECONDS).nonce }, start)).toBeUndefined();
    expect(enrollmentProofFor(crypto, { ...challenge, installationId: otherKey }, start)).toBeUndefined();
    expect(enrollmentProofFor(crypto, challenge, undefined)).toBeUndefined();
  });

  it("redeems once, for the matching installation, instance and generation", () => {
    const input = { body: redeem, proof: redeemProof, readGrant, current: undefined, activeForToken: 0, tombstone: undefined, now, crypto };
    expect(decideEnrollmentRedeem(input)).toEqual({ status: "issue", expiresAt: redeem.expiresAt });
    expect(decideEnrollmentRedeem({ ...input, readGrant: () => ({ ...grant, consumed: true }) }).status).toBe("enrollment_rejected");
    expect(decideEnrollmentRedeem({ ...input, now: grant.expiresAt }).status).toBe("enrollment_rejected");
    expect(decideEnrollmentRedeem({ ...input, current }).status).toBe("enrollment_rejected");
    expect(decideEnrollmentRedeem({ ...input, current, readGrant: () => ({ ...grant, replaces: capability.capabilityId }) }).status).toBe("issue");
    expect(decideEnrollmentRedeem({ ...input, tombstone: { expiresAt: now + 1 } }).status).toBe("enrollment_rejected");
    // A lapsed capability no longer constrains the grant, whatever it replaces.
    expect(decideEnrollmentRedeem({ ...input, current: { ...current, expiresAt: now } }).status).toBe("issue");
    expect(decideEnrollmentRedeem({ ...input, current: { ...current, state: "capability_revoked" } }).status).toBe("issue");
    // A live capability under another instance is not replaced, even when the grant names its id.
    const foreignLive = { ...current, instanceHandle: otherKey };
    expect(decideEnrollmentRedeem({ ...input, current: foreignLive, readGrant: () => ({ ...grant, replaces: capability.capabilityId }) }).status).toBe(
      "enrollment_rejected",
    );

    const wrongInstall = { ...redeem, installationId: otherKey };
    const wrongInstallProof = { instanceHandle, signature: signWith("server", { action: "enrollment-redeem", body: { ...wrongInstall, instanceHandle } }) };
    expect(decideEnrollmentRedeem({ ...input, body: wrongInstall, proof: wrongInstallProof }).status).toBe("enrollment_rejected");
    const otherScopeProof = {
      instanceHandle: otherKey,
      signature: signWith("otherServer", { action: "enrollment-redeem", body: { ...redeem, instanceHandle: otherKey } }),
    };
    expect(decideEnrollmentRedeem({ ...input, proof: otherScopeProof, readGrant: () => grant }).status).toBe("enrollment_rejected");

    const longLease = { ...redeem, expiresAt: now + CAPABILITY_TTL_SECONDS + 1 };
    const longLeaseProof = { instanceHandle, signature: signWith("server", { action: "enrollment-redeem", body: { ...longLease, instanceHandle } }) };
    expect(decideEnrollmentRedeem({ ...input, body: longLease, proof: longLeaseProof })).toEqual({ status: "time_out_of_window" });
  });

  it("caps active installations per APNs token, except for a rotation", () => {
    const input = { body: redeem, proof: redeemProof, readGrant, current: undefined, tombstone: undefined, now, crypto };
    expect(decideEnrollmentRedeem({ ...input, activeForToken: MAX_ACTIVE_INSTALLATIONS_PER_TOKEN - 1 }).status).toBe("issue");
    expect(decideEnrollmentRedeem({ ...input, activeForToken: MAX_ACTIVE_INSTALLATIONS_PER_TOKEN }).status).toBe("installation_limit");
    const rotation = { ...input, current, readGrant: () => ({ ...grant, replaces: capability.capabilityId }) };
    expect(decideEnrollmentRedeem({ ...rotation, activeForToken: MAX_ACTIVE_INSTALLATIONS_PER_TOKEN }).status).toBe("issue");
  });
});

describe("registration at the server", () => {
  const principal = { sessionId: "session-1", userId: "user-1" };
  const intent = buildRegistrationIntent((({ expiresAt: _expiresAt, ...rest }) => rest)(schemas.intent.parse(messages.intent)), now);
  const stored = { ...principal, intent, consumed: false };
  const input = { body: commit, signature: ed25519.vectors["registration-commit"].signature, stored, principal, now, crypto };

  it("binds one installation key to one device session and account", () => {
    expect(acceptsRegistrationPrepare(principal, undefined)).toBe(true);
    expect(acceptsRegistrationPrepare(principal, principal)).toBe(true);
    expect(acceptsRegistrationPrepare(principal, { ...principal, userId: "user-2" })).toBe(false);
    expect(acceptsRegistrationPrepare(principal, { ...principal, sessionId: "session-2" })).toBe(false);
  });

  it("commits the prepared intent once, within ten minutes, for the same session and account", () => {
    expect(intent.expiresAt).toBe(now + REGISTRATION_INTENT_TTL_SECONDS);
    expect(acceptsRegistrationCommit(input)).toBe(true);
    expect(acceptsRegistrationCommit({ ...input, now: intent.expiresAt })).toBe(false);
    expect(acceptsRegistrationCommit({ ...input, stored: { ...stored, consumed: true } })).toBe(false);
    expect(acceptsRegistrationCommit({ ...input, principal: { ...principal, sessionId: "session-2" } })).toBe(false);
    expect(acceptsRegistrationCommit({ ...input, stored: { ...stored, intent: { ...intent, installationId: otherKey } } })).toBe(false);
    expect(acceptsRegistrationCommit({ ...input, signature: ed25519.vectors["enrollment-start"].signature })).toBe(false);
  });
});

describe("revoke", () => {
  const appInput = {
    action: "app-revoke" as const,
    body: revoke,
    signature: ed25519.vectors["app-revoke"].signature,
    nonce: nonceCheck(),
    pairKnown: true,
    addressRetryAfter: null,
    now,
    crypto,
  };
  const senderInput = {
    action: "sender-revoke" as const,
    body: revoke,
    proof: { instanceHandle, signature: ed25519.vectors["sender-revoke"].signature },
    nonce: nonceCheck(),
    pairKnown: true,
    addressRetryAfter: null,
    now,
    crypto,
  };

  it("lets the app revoke with its installation key and a relay nonce", () => {
    expect(decideInstallationRevoke(appInput)).toEqual({ status: "revoked", tombstoneExpiresAt: now + TERMINAL_STATE_TTL_SECONDS, verified: true });
    expect(decideInstallationRevoke({ ...appInput, signature: ed25519.vectors["sender-revoke"].signature }).status).toBe("enrollment_rejected");
    expect(decideInstallationRevoke({ ...appInput, nonce: undefined }).status).toBe("nonce_invalid");
  });

  it("lets the server revoke only pairs in its own scope", () => {
    expect(decideInstallationRevoke(senderInput).status).toBe("revoked");
    expect(decideInstallationRevoke({ ...senderInput, proof: { ...senderInput.proof, instanceHandle: otherKey } }).status).toBe("enrollment_rejected");
    const foreign = { ...revoke, instanceHandle: otherKey };
    const foreignProof = { instanceHandle: otherKey, signature: signWith("otherServer", { action: "sender-revoke", body: foreign }) };
    // A server can revoke the pair under its own key; that pair is not another instance's installation.
    expect(decideInstallationRevoke({ ...senderInput, body: foreign, proof: foreignProof }).status).toBe("revoked");
    expect(decideInstallationRevoke({ ...senderInput, body: foreign, proof: { ...foreignProof, instanceHandle } }).status).toBe("enrollment_rejected");
  });

  it("answers a retry after a lost response the same way while the nonce lives, since revoke is idempotent", () => {
    expect(decideInstallationRevoke({ ...appInput, now: now + 30 })).toEqual({
      status: "revoked",
      tombstoneExpiresAt: now + 30 + TERMINAL_STATE_TTL_SECONDS,
      verified: true,
    });
    expect(decideInstallationRevoke({ ...appInput, now: appInput.nonce.expiresAt })).toEqual({ status: "nonce_invalid", verified: false });
  });

  it("blocks starts and redemptions for the pair until the tombstone expires", () => {
    const tombstone = { expiresAt: now + TERMINAL_STATE_TTL_SECONDS };
    expect(isTombstoned(tombstone, now + TERMINAL_STATE_TTL_SECONDS - 1)).toBe(true);
    expect(isTombstoned(tombstone, now + TERMINAL_STATE_TTL_SECONDS)).toBe(false);
    expect(decideEnrollmentStart({ ...startInput, tombstone }).status).toBe("enrollment_rejected");
    // The tombstone outlives every nonce, challenge, grant and intent that could carry a delayed message.
    expect(TERMINAL_STATE_TTL_SECONDS).toBeGreaterThan(
      Math.max(NONCE_TTL_SECONDS, ENROLLMENT_CHALLENGE_TTL_SECONDS, ENROLLMENT_GRANT_TTL_SECONDS, REGISTRATION_INTENT_TTL_SECONDS, DELIVERY_TTL_SECONDS),
    );
  });
});

describe("send and feedback", () => {
  const readAccepted = () => undefined;
  const sendInput = { body: send, proof: senderProof, readCapability, readAccepted, now, crypto };

  it("verifies the sender before any lookup and hides foreign capabilities", () => {
    const lookup = vi.fn(readCapability);
    expect(decidePushSend({ ...sendInput, proof: { ...senderProof, signature: ed25519.vectors.feedback.signature }, readCapability: lookup })).toEqual({
      status: "capability_unknown",
    });
    expect(lookup).not.toHaveBeenCalled();
    const foreignProof = { instanceHandle: otherKey, signature: signWith("otherServer", { action: "send", body: { ...send, instanceHandle: otherKey } }) };
    expect(decidePushSend({ ...sendInput, proof: foreignProof, readCapability: lookup }).status).toBe("capability_unknown");
    expect(lookup).toHaveBeenCalledWith(otherKey, capability.capabilityId);
    expect(decidePushSend({ ...sendInput, proof: foreignProof, readCapability: () => capability }).status).toBe("capability_unknown");
  });

  it("reports the capability state and bounds the delivery deadline", () => {
    expect(decidePushSend(sendInput)).toEqual({ status: "accept", capability, queueUntil: send.expiresAt });
    expect(decidePushSend({ ...sendInput, now: capability.expiresAt }).status).toBe("capability_expired");
    expect(decidePushSend({ ...sendInput, readCapability: () => ({ ...capability, state: "capability_revoked" }) }).status).toBe("capability_revoked");
    expect(decidePushSend({ ...sendInput, readCapability: () => ({ ...capability, state: "token_invalid" }) }).status).toBe("token_invalid");
    // A send in the last minutes of a lease is accepted; the relay stops trying when the lease ends.
    const ending = { ...capability, expiresAt: send.expiresAt - 1 };
    expect(decidePushSend({ ...sendInput, readCapability: () => ending })).toEqual({ status: "accept", capability: ending, queueUntil: ending.expiresAt });
    expect(decidePushSend({ ...sendInput, now: send.expiresAt }).status).toBe("time_out_of_window");
    const longSend = { ...send, expiresAt: now + DELIVERY_TTL_SECONDS + 1 };
    const longProof = { instanceHandle, signature: signWith("server", { action: "send", body: { ...longSend, instanceHandle } }) };
    expect(decidePushSend({ ...sendInput, body: longSend, proof: longProof }).status).toBe("time_out_of_window");
  });

  it("returns the first minted handle for a retry with the same idempotency key, also across rotation", () => {
    const accepted: AcceptedSend = { request: send, eventHandle: fixtures.sendResponses[0].eventHandle! };
    const read = vi.fn(() => accepted);
    expect(decidePushSend({ ...sendInput, readAccepted: read })).toEqual({ status: "deduplicated", eventHandle: accepted.eventHandle });
    expect(read).toHaveBeenCalledWith(instanceHandle, installationId, send.idempotencyKey);
    const rotated = { ...capability, capabilityId: Buffer.alloc(24, 9).toString("base64url") };
    const retry = { ...send, capabilityId: rotated.capabilityId };
    const retryProof = { instanceHandle, signature: signWith("server", { action: "send", body: { ...retry, instanceHandle } }) };
    expect(decidePushSend({ ...sendInput, body: retry, proof: retryProof, readCapability: () => rotated, readAccepted: read }).status).toBe("deduplicated");
    const changed = { ...send, kind: "mention" as const };
    const changedProof = { instanceHandle, signature: signWith("server", { action: "send", body: { ...changed, instanceHandle } }) };
    expect(decidePushSend({ ...sendInput, body: changed, proof: changedProof, readAccepted: read }).status).toBe("idempotency_conflict");
    // The record lives only until its delivery deadline.
    const old = { request: { ...send, expiresAt: now }, eventHandle: accepted.eventHandle };
    expect(decidePushSend({ ...sendInput, readAccepted: () => old }).status).toBe("accept");
  });

  it("replays the send exchange vectors: a retry must reuse the first deadline", () => {
    let accepted: AcceptedSend | undefined;
    for (const exchange of fixtures.sendExchanges) {
      const body = sendRequestSchema.parse(exchange.request);
      const proof = { instanceHandle, signature: exchange.signature };
      expect(proof.signature).toBe(signWith("server", { action: "send", body: { ...body, instanceHandle } }));
      const decision = decidePushSend({ ...sendInput, body, proof, now: exchange.now, readAccepted: () => accepted });
      const response =
        decision.status === "accept"
          ? { status: "accepted", eventHandle: exchange.response.eventHandle }
          : decision.status === "deduplicated"
            ? { status: "deduplicated", eventHandle: decision.eventHandle }
            : relayRejection(decision.status, exchange.now);
      expect(sendResponseSchema.parse(response)).toEqual(exchange.response);
      if (decision.status === "accept") accepted = { request: body, eventHandle: exchange.response.eventHandle! };
    }
  });

  it("returns terminal-token feedback only in the owning scope and within the signed window", () => {
    const feedbackProof = { instanceHandle, signature: ed25519.vectors.feedback.signature };
    const readInvalid = (): CapabilityState => ({ ...capability, state: "token_invalid" });
    const input = { body: feedback, proof: feedbackProof, readCapability: readInvalid, now, crypto };
    expect(decidePushFeedback(input)).toBe("token_invalid");
    expect(decidePushFeedback({ ...input, readCapability })).toBe("active");
    expect(decidePushFeedback({ ...input, now: feedback.validUntil })).toBe("time_out_of_window");
    expect(decidePushFeedback({ ...input, now: feedback.validUntil - SIGNED_CONTROL_TTL_SECONDS - 1 })).toBe("time_out_of_window");
    const foreignProof = {
      instanceHandle: otherKey,
      signature: signWith("otherServer", { action: "feedback", body: { ...feedback, instanceHandle: otherKey } }),
    };
    expect(decidePushFeedback({ ...input, proof: foreignProof })).toBe("capability_unknown");
  });
});

describe("rate limits", () => {
  const times = (count: number, from: number, step = 1) => Array.from({ length: count }, (_, i) => from + i * step);
  const idle = { installationKind: [], token: [], tokenInstance: [], instance: [] };

  it("gives each alert kind its own budget per installation, so other users cannot use up reminders", () => {
    const [burst, hourly] = PUSH_RATE_LIMITS.installationKind;
    const mentionsUsed = times(hourly.count, now - 3_000, 100);
    expect(sendRetryAfter({ ...idle, installationKind: mentionsUsed }, now)).not.toBeNull();
    // Reminders are counted in their own installation-kind bucket, which is still empty.
    expect(sendRetryAfter({ ...idle, installationKind: [], token: mentionsUsed }, now)).toBeNull();
    expect(sendRetryAfter({ ...idle, installationKind: times(burst.count, now - 30) }, now)).toBe(30);
    expect(sendRetryAfter({ ...idle, installationKind: times(burst.count - 1, now - 30) }, now)).toBeNull();
  });

  it("caps one APNs token across every installation and instance", () => {
    const [burst, hourly] = PUSH_RATE_LIMITS.token;
    expect(sendRetryAfter({ ...idle, token: times(burst.count, now - 59) }, now)).toBe(1);
    expect(sendRetryAfter({ ...idle, token: times(hourly.count, now - 3_599, 19) }, now)).toBe(1);
    // One installation's whole hourly allowance (all three kinds) cannot fill the token's hour.
    expect(3 * PUSH_RATE_LIMITS.installationKind[1].count).toBeLessThan(hourly.count);
  });

  it("sends a 500-recipient mention within one minute of instance burst and refuses the rest with a retry time", () => {
    const [burst, hourly] = PUSH_RATE_LIMITS.instance;
    expect(sendRetryAfter({ ...idle, instance: times(499, now - 59, 0) }, now)).toBeNull();
    expect(sendRetryAfter({ ...idle, instance: times(burst.count, now - 10, 0) }, now)).toBe(50);
    expect(sendRetryAfter({ ...idle, instance: times(hourly.count, now - 3_000, 0) }, now)).toBe(600);
    expect(sendRetryAfter({ ...idle, instance: times(burst.count, now - 10, 0) }, now, [{ count: 5_000, seconds: 60 }])).toBeNull();
  });

  it("caps one instance key's alerts to one APNs token below the token's own cap", () => {
    const [burst, hourly] = PUSH_RATE_LIMITS.tokenInstance;
    expect(sendRetryAfter({ ...idle, tokenInstance: times(burst.count - 1, now - 30) }, now)).toBeNull();
    expect(sendRetryAfter({ ...idle, tokenInstance: times(burst.count, now - 30) }, now)).toBe(30);
    // One instance cannot fill the token's budget, so the others keep part of it.
    expect(burst.count).toBeLessThan(PUSH_RATE_LIMITS.token[0].count);
    expect(hourly.count).toBeLessThan(PUSH_RATE_LIMITS.token[1].count);
  });

  it("fits a full enrol-and-revoke burst for the most installs one app can hold", () => {
    // Each install key: one start and one proof to enrol, one revoke. All use the same window nonce.
    const perKey = times(3, now - 20, 5);
    expect(pushRetryAfter("installationControl", perKey, now)).toBeNull();
    // A second full cycle for the same key in the same minute still fits.
    expect(pushRetryAfter("installationControl", [...perKey, ...times(3, now - 5, 1)], now)).toBeNull();
    // The app fetches one nonce per window; even one per request for every key fits the address budget.
    const nonceFetches = times(3 * MAX_ACTIVE_INSTALLATIONS_PER_TOKEN, now - 50, 2);
    expect(pushRetryAfter("nonceIssuePerAddress", nonceFetches, now)).toBeNull();
    // The server redeems and later revokes each installation under its instance key.
    expect(pushRetryAfter("senderControl", times(2 * MAX_ACTIVE_INSTALLATIONS_PER_TOKEN, now - 30, 1), now)).toBeNull();
    // Signed control is budgeted per key, so another key behind the same address does not touch this one.
    expect(PUSH_RATE_LIMITS.installationControl[0].count).toBeGreaterThanOrEqual(6);
  });

  it.each([
    ["nonceIssuePerAddress", PUSH_RATE_LIMITS.nonceIssuePerAddress[0]],
    ["installationControl", PUSH_RATE_LIMITS.installationControl[0]],
    ["installationControl", PUSH_RATE_LIMITS.installationControl[1]],
    ["senderControl", PUSH_RATE_LIMITS.senderControl[0]],
    ["feedbackPerInstance", PUSH_RATE_LIMITS.feedbackPerInstance[0]],
    ["challengePerTarget", PUSH_RATE_LIMITS.challengePerTarget[0]],
  ] as const)("limits %s", (scope, window) => {
    expect(rateRetryAfter([window], times(window.count - 1, now - 10, 0), now)).toBeNull();
    expect(rateRetryAfter([window], times(window.count, now - 10, 0), now)).toBe(window.seconds - 10);
    expect(rateRetryAfter([window], times(window.count, now - window.seconds, 0), now)).toBeNull();
    expect(PUSH_RATE_LIMITS[scope]).toContainEqual(window);
  });

  it("keeps silent challenges within Apple's two or three background pushes an hour", () => {
    expect(PUSH_RATE_LIMITS.challengePerTarget).toEqual([{ count: 3, seconds: 3_600 }]);
  });
});

describe("strict bodies and headers", () => {
  const text = JSON.stringify(messages.send);

  it("rejects duplicate members at any depth, also when escaped differently", () => {
    expect(parsePushBody(sendRequestSchema, text)).toEqual({ success: true, data: send });
    expect(parsePushBody(sendRequestSchema, `{"kind":"mention",${text.slice(1)}`)).toEqual({ success: false, failure: "duplicate_member" });
    expect(parsePushBody(sendRequestSchema, `{"\\u006bind":"mention",${text.slice(1)}`)).toEqual({ success: false, failure: "duplicate_member" });
    const nested = JSON.stringify(messages.start).replace('"topic":', '"topic":"a.b","topic":');
    expect(parsePushBody(enrollmentStartSchema, nested)).toEqual({ success: false, failure: "duplicate_member" });
  });

  it("enforces the 2,048-byte limit in UTF-8 bytes", () => {
    const filler = (size: number) => `${" ".repeat(size - text.length)}${text}`;
    expect(parsePushBody(sendRequestSchema, filler(MAX_PUSH_BODY_BYTES)).success).toBe(true);
    expect(parsePushBody(sendRequestSchema, filler(MAX_PUSH_BODY_BYTES + 1))).toEqual({ success: false, failure: "too_large" });
    // 683 three-byte characters are 2,049 bytes but only 683 UTF-16 units.
    expect(parsePushBody(sendRequestSchema, `{"x":"${"€".repeat(683)}"}`)).toEqual({ success: false, failure: "too_large" });
    expect(parsePushBody(sendRequestSchema, `{"x":"\ud800"}`)).toEqual({ success: false, failure: "malformed" });
  });

  it("rejects non-JSON, trailing data, deep nesting and prototype members", () => {
    for (const body of [`${text} x`, `${text}${text}`, "{'a':1}", "[".repeat(20) + "]".repeat(20), '{"a":01}', "", "nul"]) {
      expect(parsePushBody(sendRequestSchema, body).success).toBe(false);
    }
    const proto = parsePushBody(sendRequestSchema, `{"__proto__":{"x":1},${text.slice(1)}`);
    expect(proto).toEqual({ success: false, failure: "schema" });
    expect(Object.getPrototypeOf(JSON.parse("{}"))).toBe(Object.prototype);
  });

  it("reads each push header once and rejects repeated or joined values", () => {
    const signature = ed25519.vectors.send.signature;
    expect(readSenderProof({ "nibloft-push-instance": instanceHandle, "nibloft-push-signature": signature })).toEqual({ instanceHandle, signature });
    expect(readSenderProof({ "nibloft-push-instance": instanceHandle, "nibloft-push-signature": [signature, signature] })).toBeUndefined();
    expect(readSenderProof({ "nibloft-push-instance": `${instanceHandle}, ${otherKey}`, "nibloft-push-signature": signature })).toBeUndefined();
    expect(readInstallationSignature({ "nibloft-push-signature": signature })).toBe(signature);
    expect(readInstallationSignature({ "nibloft-push-signature": `${signature}, ${signature}` })).toBeUndefined();
    expect(readInstallationSignature({})).toBeUndefined();
  });
});

it("asks a peer of version 1 only for the kinds it knows, and signs the messages of both versions alike", () => {
  expect(pushKindsOf(1)).toEqual(["reminder_due", "comment_reply", "mention"]);
  expect(pushKindsOf(2)).toEqual(pushAlertKindSchema.options);
  const signed = pushSigningBytes({ action: "send", body: { ...messages.send, instanceHandle: messages.intent.instanceHandle, kind: "assigned" } });
  expect(Buffer.from(signed).toString("latin1")).toContain("nibloft-push/1/send");
});

describe("APNs", () => {
  const collapseId = ed25519.collapseId.collapseId;
  const eventHandle = fixtures.sendResponses[0].eventHandle!;
  const target = { ...route, installationId };

  it.each([
    ["reminder_due", "PUSH_REMINDER_DUE", "10"],
    ["comment_reply", "PUSH_COMMENT_REPLY", "5"],
    ["mention", "PUSH_MENTION", "5"],
    ["assigned", "PUSH_ASSIGNED", "5"],
    ["watched", "PUSH_WATCHED", "5"],
  ] as const)("builds the fixed %s alert from relay-made values", (kind, localizationKey, priority) => {
    const output = buildApnsAlert(kind, { eventHandle, collapseId, acceptedAt: now }, target);
    expect(output).toEqual({
      environment: route.environment,
      headers: {
        "apns-topic": route.topic,
        "apns-push-type": "alert",
        "apns-priority": priority,
        "apns-expiration": String(now + DELIVERY_TTL_SECONDS),
        "apns-collapse-id": collapseId,
      },
      payload: { ...messages.alert, aps: { ...messages.alert.aps, alert: { "loc-key": localizationKey } } },
    });
    expect(apnsAlertPayloadSchema.parse(output.payload)).toEqual(output.payload);
    expect(Buffer.byteLength(output.headers["apns-collapse-id"])).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(JSON.stringify(output.payload))).toBeLessThan(4_096);
  });

  it("builds a silent, unstored enrollment challenge", () => {
    expect(buildApnsEnrollmentChallenge(route, installationId, challenge.nonce, challenge.secret)).toEqual({
      environment: route.environment,
      headers: { "apns-topic": route.topic, "apns-push-type": "background", "apns-priority": "5", "apns-expiration": "0" },
      payload: messages.challenge,
    });
  });
});

describe("app handling", () => {
  const payload = schemas.alert.parse(messages.alert);
  const binding: LocalPushBinding = {
    installationId,
    instanceHandle,
    instanceId: messages.intent.instanceId,
    userId: "user-1",
    sessionId: "session-1",
    leaseExpiresAt: capability.expiresAt,
    enabled: true,
  };
  const profile: SignedInProfile = { profileId: "profile-a", instanceHandle, instanceId: binding.instanceId, userId: "user-1", sessionId: "session-1" };

  it("accepts a late delivery on receipt and limits receipt only by the lease", () => {
    expect(acceptsPushOnReceipt(payload, [binding], [profile], now + DELIVERY_TTL_SECONDS + 600)).toBe("profile-a");
    expect(acceptsPushOnReceipt(payload, [binding], [profile], binding.leaseExpiresAt + DELIVERY_TTL_SECONDS - 1)).toBe("profile-a");
    expect(acceptsPushOnReceipt(payload, [binding], [profile], binding.leaseExpiresAt + DELIVERY_TTL_SECONDS)).toBeUndefined();
  });

  it("opens a tapped banner at any later time while the installation and account still match", () => {
    expect(pushTapTarget(payload, [binding], [profile])).toEqual({ profileId: "profile-a", eventHandle: payload.eventHandle });
    expect(pushTapTarget(payload, [{ ...binding, enabled: false }], [profile])).toBeUndefined();
    expect(pushTapTarget(payload, [binding], [])).toBeUndefined();
    expect(pushTapTarget(payload, [binding], [{ ...profile, sessionId: "session-2" }])).toBeUndefined();
    expect(pushTapTarget(payload, [binding], [{ ...profile, userId: "user-2" }])).toBeUndefined();
    expect(pushTapTarget(payload, [binding], [{ ...profile, instanceHandle: otherKey }])).toBeUndefined();
  });

  it("picks the pending notification by handle and falls back to the list when the server has not stored it yet", () => {
    const pending = [
      { eventHandle: null, kind: "mention" },
      { eventHandle: payload.eventHandle, kind: "reminder_due" },
    ];
    expect(pickPendingNotification(pending, payload.eventHandle)).toBe(pending[1]);
    expect(pickPendingNotification(pending.slice(0, 1), payload.eventHandle)).toBeUndefined();
  });
});

describe("canonical encoding is injective", () => {
  // Independent decoder: domain and fields are length-prefixed, so bytes decode back to exactly one field list.
  function decode(bytes: Uint8Array): string[] {
    const parts: string[] = [];
    for (let offset = 0; offset < bytes.length;) {
      const length = (bytes[offset] << 8) | bytes[offset + 1];
      parts.push(Buffer.from(bytes.subarray(offset + 2, offset + 2 + length)).toString("hex"));
      offset += 2 + length;
      if (offset > bytes.length) throw new Error("truncated");
    }
    return parts;
  }
  const seeded = (label: string, n: number) => createHash("sha256").update(label).digest().subarray(0, n).toString("base64url");
  const keys = [instanceHandle, installationId, otherKey];
  const pick = <T>(items: readonly T[], i: number) => items[i % items.length];

  function randomInput(i: number): PushSigningInput {
    const r = (label: string, n: number) => seeded(`${i}/${label}`, n);
    const times = [1, now, now + 1, 2 ** 32, Number.MAX_SAFE_INTEGER];
    switch (i % 8) {
      case 0:
        return {
          action: "enrollment-start",
          body: {
            instanceHandle: pick(keys, i),
            installationId: pick(keys, i + 1),
            nonce: r("n", 32),
            target: {
              environment: pick(["sandbox", "production"] as const, i),
              topic: pick(["a.b", "dev.nibloft.ipad", "a.b.c"], i),
              deviceToken: r("t", 1 + (i % 40)),
            },
            replaces: i % 3 ? null : r("c", 24),
          },
        };
      case 1:
        return {
          action: "enrollment-proof",
          body: { instanceHandle: pick(keys, i), installationId: pick(keys, i + 2), nonce: r("n", 32), receipt: r("m", 32) },
        };
      case 2:
        return {
          action: "registration-commit",
          body: {
            instanceHandle: pick(keys, i),
            installationId: pick(keys, i + 1),
            instanceId: createHash("md5").update(String(i)).digest("hex"),
            intentId: r("i", 24),
            grant: r("g", 32),
          },
        };
      case 3:
        return {
          action: "enrollment-redeem",
          body: { instanceHandle: pick(keys, i), installationId: pick(keys, i + 1), grant: r("g", 32), expiresAt: pick(times, i) },
        };
      case 4:
      case 5:
        return {
          action: i % 8 === 4 ? "app-revoke" : "sender-revoke",
          body: { instanceHandle: pick(keys, i), installationId: pick(keys, i + 1), nonce: r("n", 32) },
        };
      case 6:
        return {
          action: "send",
          body: {
            instanceHandle: pick(keys, i),
            capabilityId: r("c", 24),
            idempotencyKey: r("k", 16),
            kind: pick(["reminder_due", "comment_reply", "mention"] as const, i),
            expiresAt: pick(times, i),
          },
        };
      default:
        return { action: "feedback", body: { instanceHandle: pick(keys, i), capabilityId: r("c", 24), validUntil: pick(times, i) } };
    }
  }

  it("never maps two different valid inputs to the same bytes", () => {
    const seen = new Map<string, string>();
    for (let i = 0; i < 2_000; i++) {
      const input = randomInput(i);
      const bytes = pushSigningBytes(input);
      const parts = decode(bytes);
      expect(Buffer.from(parts[0], "hex").toString()).toBe(`nibloft-push/1/${input.action}`);
      const key = Buffer.from(bytes).toString("hex");
      const description = JSON.stringify(input);
      if (seen.has(key)) expect(seen.get(key)).toBe(description);
      seen.set(key, description);
    }
    expect(seen.size).toBeGreaterThan(1_900);
  });

  it("changes the bytes when any single field changes", () => {
    for (let i = 0; i < 200; i++) {
      const input = randomInput(i);
      const base = Buffer.from(pushSigningBytes(input)).toString("hex");
      for (const [field, value] of Object.entries(input.body)) {
        if (typeof value !== "string" || ["instanceHandle", "installationId", "kind"].includes(field)) continue;
        const length = Buffer.from(value, "base64url").length;
        const other = field === "instanceId" ? "0".repeat(32) : randomBytes(length).toString("base64url");
        const changed = { ...input, body: { ...input.body, [field]: other } } as PushSigningInput;
        expect(Buffer.from(pushSigningBytes(changed)).toString("hex")).not.toBe(base);
      }
    }
  });

  it("throws for any field outside its grammar", () => {
    const send = { ...messages.send, instanceHandle };
    for (const body of [
      { ...send, capabilityId: "C\nE" },
      { ...send, capabilityId: send.capabilityId.slice(0, -1) + "\n" },
      { ...send, kind: "mentionĀ" },
      { ...send, expiresAt: -1 },
      { ...send, expiresAt: 1.5 },
      { ...send, idempotencyKey: send.idempotencyKey + "A" },
      { ...send, extra: "x" },
    ]) {
      expect(() => pushSigningBytes({ action: "send", body } as never)).toThrow();
    }
    expect(() => pushSigningBytes({ action: "unknown", body: send } as never)).toThrow();
  });
});

it("signs with a fresh random key end to end", () => {
  // Random keys always pass the point rule; this guards the cache and the decoder against fixed-input luck.
  for (let i = 0; i < 20; i++) {
    const seed = randomBytes(32).toString("hex");
    const key = createPublicKey(privateKey(seed)).export({ format: "jwk" }).x!;
    const body = { ...messages.feedback, instanceHandle: key };
    const bytes = pushSigningBytes({ action: "feedback", body });
    expect(verifyPushSignature(crypto, key, bytes, sign(null, bytes, privateKey(seed)).toString("base64url"))).toBe(true);
  }
});
