// Lifecycle cases from the second security review. Each states a property the contract needs; G2 and G3 were
// rewritten to assert the rules adopted in answer to it.
import { describe, expect, it } from "vitest";
import {
  DELIVERY_TTL_SECONDS,
  MAX_ACTIVE_INSTALLATIONS_PER_TOKEN,
  NONCE_TTL_SECONDS,
  NONCE_WINDOW_SECONDS,
  PUSH_RATE_LIMITS,
  decidePushSend,
  decideEnrollmentStart,
  enrollmentStartSchema,
  sendRequestSchema,
  type CapabilityState,
  type InstallationState,
} from "../src/index.js";
import fixtures from "./fixtures/messages.json";
import { nodeCrypto, signWith } from "./support.js";

const { now, messages } = fixtures;
const { instanceHandle } = messages.capability;

describe("G1. a legitimate send in the last five minutes of a lease", () => {
  it("is accepted and queued until the lease ends, not answered 'payload_rejected'", () => {
    const capability: CapabilityState = { ...messages.capability, instanceHandle, state: "active", expiresAt: now + 120 };
    const body = sendRequestSchema.parse({ ...messages.send, expiresAt: now + DELIVERY_TTL_SECONDS });
    const proof = { instanceHandle, signature: signWith("server", { action: "send", body: { ...body, instanceHandle } }) };
    const decision = decidePushSend({ body, proof, readCapability: () => capability, readAccepted: () => undefined, now, crypto: nodeCrypto });
    expect(decision).toEqual({ status: "accept", capability, queueUntil: capability.expiresAt });
  });
});

describe("G2. control traffic budget against the documented lifecycle", () => {
  it("lets the app enrol and then revoke every installation it can hold in one minute", () => {
    // Signed requests are budgeted per installation key. Each key needs a start and a proof to enrol and one
    // revoke, so three requests, and room for a retry of each.
    const [perKey] = PUSH_RATE_LIMITS.installationControl;
    expect(2 * 3).toBeLessThanOrEqual(perKey.count);
    // Nonces are the only per-address budget. One nonce serves every request in its life, so the app needs one
    // fetch per 30-second window; even one fetch per request for every installation fits.
    const [perAddress] = PUSH_RATE_LIMITS.nonceIssuePerAddress;
    expect(3 * MAX_ACTIVE_INSTALLATIONS_PER_TOKEN).toBeLessThanOrEqual(perAddress.count);
    expect(NONCE_TTL_SECONDS).toBeGreaterThanOrEqual(2 * NONCE_WINDOW_SECONDS);
    // The server redeems and revokes each installation under its instance key.
    const [perInstance] = PUSH_RATE_LIMITS.senderControl;
    expect(2 * MAX_ACTIVE_INSTALLATIONS_PER_TOKEN).toBeLessThanOrEqual(perInstance.count);
  });
});

describe("G3. renewal of a lapsed lease", () => {
  const start = enrollmentStartSchema.parse({ ...messages.start, replaces: messages.capability.capabilityId });
  const signature = signWith("app", { action: "enrollment-start", body: start });
  const input = {
    body: start,
    signature,
    nonce: { expiresAt: now + NONCE_TTL_SECONDS },
    pending: undefined,
    addressRetryAfter: null,
    routes: [start.target],
    tombstone: undefined,
    now,
    crypto: nodeCrypto,
  };
  const remembered: InstallationState = {
    ...start.target,
    instanceHandle,
    capabilityId: messages.capability.capabilityId,
    expiresAt: now - 1,
    state: "active",
  };

  it("has a start the relay accepts whether or not it still remembers the expired capability", () => {
    expect(decideEnrollmentStart({ ...input, current: undefined }).status).toBe("challenge");
    expect(decideEnrollmentStart({ ...input, current: remembered }).status).toBe("challenge");
    const fresh = enrollmentStartSchema.parse(messages.start);
    const freshSignature = signWith("app", { action: "enrollment-start", body: fresh });
    expect(decideEnrollmentStart({ ...input, body: fresh, signature: freshSignature, current: remembered }).status).toBe("challenge");
  });

  it("answers a stale replaces with capability_mismatch only while a capability is live", () => {
    const live = { ...remembered, capabilityId: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", expiresAt: now + 60 };
    expect(decideEnrollmentStart({ ...input, current: live }).status).toBe("capability_mismatch");
  });
});
