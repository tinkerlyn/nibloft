// Rules from the third security review: the iPad's shared challenge budget, recovery after capability_mismatch,
// work before the signature, and distinct refusals. Each test fails when its rule is removed.
import { describe, expect, it, vi } from "vitest";
import {
  CAPABILITY_TTL_SECONDS,
  MAX_ACTIVE_INSTALLATIONS_PER_TOKEN,
  MIN_LEASE_SECONDS,
  NONCE_TTL_SECONDS,
  NONCE_WINDOW_SECONDS,
  PUSH_RATE_LIMITS,
  RECOVERY_MIN_INTERVAL_SECONDS,
  RENEWAL_MIN_INTERVAL_SECONDS,
  RENEWAL_THRESHOLD_SECONDS,
  apnsEnrollmentPayloadSchema,
  capabilityReceiptSchema,
  classifyCommitRetry,
  decideCommitRetry,
  decideEnrollmentProof,
  decideEnrollmentRedeem,
  decideEnrollmentStart,
  decideInstallationRevoke,
  enrollmentErrorSchema,
  enrollmentProofSchema,
  enrollmentRedeemSchema,
  enrollmentStartSchema,
  installationRevokeSchema,
  planPushMaintenance,
  pushRetryAfter,
  registrationCommitSchema,
  relayRejection,
  type ChallengeUse,
  type InstallationState,
  type MaintenanceProfile,
  type PendingEnrollment,
  type PushCrypto,
  type StoredRegistration,
} from "../src/index.js";
import ed25519 from "./fixtures/ed25519.json";
import fixtures from "./fixtures/messages.json";
import { nodeCrypto, signWith } from "./support.js";

const { now, messages } = fixtures;
const start = enrollmentStartSchema.parse(messages.start);
const proof = enrollmentProofSchema.parse(messages.proof);
const redeem = enrollmentRedeemSchema.parse(messages.redeem);
const revoke = installationRevokeSchema.parse(messages.revoke);
const commit = registrationCommitSchema.parse(messages.commit);
const challenge = apnsEnrollmentPayloadSchema.parse(messages.challenge);
const receipt = capabilityReceiptSchema.parse(messages.capability);
const { instanceHandle, installationId } = receipt;
const otherKey = ed25519.publicKeys.otherServer;
const route = { environment: start.target.environment, topic: start.target.topic };
const day = 24 * 60 * 60;
const hour = 60 * 60;

/** Node crypto that counts signature checks. */
function counting() {
  const verify = vi.fn(nodeCrypto.ed25519Verify);
  const crypto: PushCrypto = { ...nodeCrypto, ed25519Verify: verify };
  return { crypto, verify };
}

const pending: PendingEnrollment = { start, secret: challenge.secret, expiresAt: messages.started.expiresAt, consumed: false };
type StartInput = Parameters<typeof decideEnrollmentStart>[0];
const startInput: StartInput = {
  body: start,
  signature: ed25519.vectors["enrollment-start"].signature,
  nonce: { expiresAt: now + NONCE_TTL_SECONDS },
  pending: undefined,
  addressRetryAfter: null,
  routes: [route],
  current: undefined,
  tombstone: undefined,
  now,
  crypto: nodeCrypto,
};

describe("M1.1 minimum lease", () => {
  const signed = (expiresAt: number) => {
    const body = { ...redeem, expiresAt };
    return { body, proof: { instanceHandle, signature: signWith("server", { action: "enrollment-redeem", body: { ...body, instanceHandle } }) } };
  };
  const grant = { instanceHandle, installationId, expiresAt: now + 120, replaces: null, consumed: false };
  const input = { readGrant: () => grant, current: undefined, activeForToken: 0, tombstone: undefined, now, crypto: nodeCrypto };

  it("refuses a redeem whose lease is shorter than MIN_LEASE_SECONDS", () => {
    expect(decideEnrollmentRedeem({ ...input, ...signed(now + MIN_LEASE_SECONDS) }).status).toBe("issue");
    expect(decideEnrollmentRedeem({ ...input, ...signed(now + MIN_LEASE_SECONDS - 1) }).status).toBe("time_out_of_window");
    expect(decideEnrollmentRedeem({ ...input, ...signed(now + 1) }).status).toBe("time_out_of_window");
    expect(decideEnrollmentRedeem({ ...input, ...signed(now + CAPABILITY_TTL_SECONDS) }).status).toBe("issue");
  });

  it("keeps a fresh lease at least two days above the renewal threshold", () => {
    expect(MIN_LEASE_SECONDS).toBe(6 * day);
    expect(RENEWAL_THRESHOLD_SECONDS).toBe(4 * day);
    expect(MIN_LEASE_SECONDS - RENEWAL_THRESHOLD_SECONDS).toBeGreaterThanOrEqual(2 * day);
    expect(MIN_LEASE_SECONDS).toBeLessThanOrEqual(CAPABILITY_TTL_SECONDS);
  });
});

describe("M1.2–5 renewal and recovery scheduling", () => {
  const profile = (id: string, instance: string, fields: Partial<MaintenanceProfile> = {}): MaintenanceProfile => ({
    profileId: id,
    instanceHandle: instance,
    leaseExpiresAt: now + 3 * day,
    lastRenewalAt: undefined,
    lastRecoveryAt: undefined,
    commitRetry: undefined,
    ...fields,
  });
  const plan = (profiles: MaintenanceProfile[], challenges: ChallengeUse[] = [], at = now) => planPushMaintenance({ profiles, challenges, now: at });

  it("renews only below the threshold", () => {
    expect(plan([profile("a", "A", { leaseExpiresAt: now + RENEWAL_THRESHOLD_SECONDS })])).toEqual({ next: undefined, deferred: [] });
    expect(plan([profile("a", "A", { leaseExpiresAt: now + RENEWAL_THRESHOLD_SECONDS - 1 })]).next).toEqual({ profileId: "a", action: "renew" });
    expect(plan([profile("a", "A", { leaseExpiresAt: undefined })]).next).toEqual({ profileId: "a", action: "renew" });
  });

  it("M1.2 renews one installation at most once per six hours, whatever the lease says", () => {
    expect(RENEWAL_MIN_INTERVAL_SECONDS).toBe(6 * hour);
    const recent = profile("a", "A", { leaseExpiresAt: now + 60, lastRenewalAt: now - RENEWAL_MIN_INTERVAL_SECONDS + 1 });
    expect(plan([recent])).toEqual({ next: undefined, deferred: [{ profileId: "a", reason: "renewed_recently", until: now + 1 }] });
    expect(plan([{ ...recent, lastRenewalAt: now - RENEWAL_MIN_INTERVAL_SECONDS }]).next).toEqual({ profileId: "a", action: "renew" });
  });

  it("M1.2 hostile: a server that makes every renewal fail gets at most four challenges a day", () => {
    // The app comes to the foreground every 10 minutes; every renewal fails after its challenge was spent.
    let state = profile("a", "A", { leaseExpiresAt: now + day });
    const challenges: ChallengeUse[] = [];
    for (let t = now; t < now + day; t += 600) {
      const { next } = plan([state], challenges, t);
      if (next) {
        challenges.push({ at: t, instanceHandle: "A" });
        state = { ...state, lastRenewalAt: t };
      }
    }
    expect(challenges).toHaveLength(4);
  });

  it("M1.3 recovers a profile at most once a day and then reports recovery_limit", () => {
    expect(RECOVERY_MIN_INTERVAL_SECONDS).toBe(day);
    const refused = profile("a", "A", { commitRetry: "refused" });
    expect(plan([refused]).next).toEqual({ profileId: "a", action: "recover" });
    expect(plan([{ ...refused, lastRecoveryAt: now - hour }])).toEqual({
      next: undefined,
      deferred: [{ profileId: "a", reason: "recovery_limit", until: now - hour + day }],
    });
    expect(plan([{ ...refused, lastRecoveryAt: now - day }]).next).toEqual({ profileId: "a", action: "recover" });
  });

  it("M1.3 hostile: a server that always returns the wrong receipt gets one recovery a day", () => {
    let state = profile("a", "A", { commitRetry: "refused" });
    let recoveries = 0;
    for (let t = now; t < now + 3 * day; t += 600) {
      const { next } = plan([state], [], t);
      if (next?.action === "recover") {
        recoveries++;
        // The new key enrols, the server hands back a wrong receipt again, the commit retry is refused again.
        state = { ...state, lastRecoveryAt: t, lastRenewalAt: t, commitRetry: "refused" };
      }
    }
    expect(recoveries).toBe(3);
  });

  it("M1.4 never recovers while the commit retry has no definitive answer", () => {
    const waiting = profile("a", "A", { commitRetry: "pending", leaseExpiresAt: now + 60 });
    expect(plan([waiting])).toEqual({ next: undefined, deferred: [{ profileId: "a", reason: "commit_retry_pending" }] });
  });

  it("M1.4 counts only a definitive answer from the server as a refused commit retry", () => {
    const expected = { installationId, instanceHandle, refusedCapabilityId: null };
    for (const status of [400, 401, 403, 408, 409, 429, 500, 502, 503, 504]) {
      expect(classifyCommitRetry({ kind: "http_error", status }, expected)).toEqual({ outcome: "pending" });
    }
    expect(classifyCommitRetry({ kind: "network_error" }, expected)).toEqual({ outcome: "pending" });
    expect(classifyCommitRetry({ kind: "http_error", status: 404 }, expected)).toEqual({ outcome: "refused" });
    expect(classifyCommitRetry({ kind: "receipt", receipt }, expected)).toEqual({ outcome: "receipt", receipt });
    // The receipt the relay just refused, or one for another installation or instance, is a definitive refusal.
    expect(classifyCommitRetry({ kind: "receipt", receipt }, { ...expected, refusedCapabilityId: receipt.capabilityId })).toEqual({ outcome: "refused" });
    expect(classifyCommitRetry({ kind: "receipt", receipt: { ...receipt, installationId: otherKey } }, expected)).toEqual({ outcome: "refused" });
    expect(classifyCommitRetry({ kind: "receipt", receipt: { ...receipt, instanceHandle: otherKey } }, expected)).toEqual({ outcome: "refused" });
  });

  it("M1.5 runs the profile whose lease ends soonest first, one at a time", () => {
    const result = plan([
      profile("late", "A", { leaseExpiresAt: now + 2 * day }),
      profile("soon", "B", { leaseExpiresAt: now + hour }),
      profile("none", "C", { leaseExpiresAt: undefined }),
    ]);
    expect(result.next).toEqual({ profileId: "none", action: "renew" });
    expect(result.deferred).toEqual([
      { profileId: "soon", reason: "queued" },
      { profileId: "late", reason: "queued" },
    ]);
  });

  it("M1.5 stops at the token's three challenges an hour", () => {
    const used = [now - 3_000, now - 2_000, now - 1_000].map((at) => ({ at, instanceHandle: "A" }));
    expect(plan([profile("b", "B")], used)).toEqual({ next: undefined, deferred: [{ profileId: "b", reason: "challenge_budget", until: now - 3_000 + hour }] });
    expect(plan([profile("b", "B")], used.slice(1)).next).toEqual({ profileId: "b", action: "renew" });
  });

  it("M1.5 gives no instance a second challenge in the hour while another instance's profile waits", () => {
    const used = [{ at: now - 600, instanceHandle: "A" }];
    const result = plan([profile("a2", "A", { leaseExpiresAt: now + hour }), profile("b", "B", { leaseExpiresAt: now + 2 * day })], used);
    expect(result.next).toEqual({ profileId: "b", action: "renew" });
    expect(result.deferred).toEqual([{ profileId: "a2", reason: "fair_share", until: now - 600 + hour }]);
    // With no other instance waiting, the same instance may use the rest of the budget.
    expect(plan([profile("a2", "A")], used).next).toEqual({ profileId: "a2", action: "renew" });
  });

  it("M1.5 hostile: a server with many profiles cannot keep another server's profile from its challenge", () => {
    let profiles = [
      profile("a1", "A", { leaseExpiresAt: now + 60 }),
      profile("a2", "A", { leaseExpiresAt: now + 120 }),
      profile("a3", "A", { leaseExpiresAt: now + 180 }),
      profile("b", "B", { leaseExpiresAt: now + day }),
    ];
    const challenges: ChallengeUse[] = [];
    for (let t = now; t < now + hour; t += 300) {
      const { next } = plan(profiles, challenges, t);
      if (!next) continue;
      const owner = profiles.find((p) => p.profileId === next.profileId)!;
      challenges.push({ at: t, instanceHandle: owner.instanceHandle });
      // Server A's renewals keep failing; B's succeeds.
      profiles = profiles.map((p) => (p === owner ? { ...p, lastRenewalAt: t, leaseExpiresAt: p.instanceHandle === "B" ? t + 7 * day : p.leaseExpiresAt } : p));
    }
    expect(challenges.map((use) => use.instanceHandle)).toEqual(["A", "B", "A"]);
  });
});

describe("S1. commit retry", () => {
  const principal = { sessionId: "session-1", userId: "user-1" };
  const signature = ed25519.vectors["registration-commit"].signature;
  const stored: StoredRegistration = { ...principal, commit, receipt, revoked: false };
  const input = { body: commit, signature, stored, principal, now, crypto: nodeCrypto };

  it("returns the stored receipt for the identical commit, with no intent deadline", () => {
    expect(decideCommitRetry(input)).toEqual({ status: "receipt", receipt });
    expect(decideCommitRetry({ ...input, now: receipt.expiresAt - 1 })).toEqual({ status: "receipt", receipt });
  });

  it("answers no_receipt for anything else", () => {
    for (const changed of [
      { ...input, stored: undefined },
      { ...input, now: receipt.expiresAt },
      { ...input, stored: { ...stored, revoked: true } },
      { ...input, principal: { ...principal, sessionId: "session-2" } },
      { ...input, principal: { ...principal, userId: "user-2" } },
      { ...input, stored: { ...stored, commit: { ...commit, grant: messages.grant.nonce } } },
      { ...input, stored: { ...stored, commit: { ...commit, intentId: Buffer.alloc(24, 3).toString("base64url") } } },
      { ...input, stored: { ...stored, commit: { ...commit, instanceId: "0".repeat(32) } } },
      { ...input, stored: { ...stored, commit: { ...commit, installationId: otherKey } } },
      { ...input, stored: { ...stored, commit: { ...commit, instanceHandle: otherKey } } },
      { ...input, signature: ed25519.vectors["enrollment-start"].signature },
    ]) {
      expect(decideCommitRetry(changed)).toEqual({ status: "no_receipt" });
    }
  });
});

describe("S2. work before the signature", () => {
  it("defines a per-address budget that a full burst for eight installs fits", () => {
    expect(PUSH_RATE_LIMITS.unverifiedPerAddress).toEqual([
      { count: 30, seconds: 60 },
      { count: 300, seconds: 3_600 },
    ]);
    // A start and a retry for each installation, and a revoke of each before its first start completed.
    const burst = Array.from({ length: 3 * MAX_ACTIVE_INSTALLATIONS_PER_TOKEN }, (_, i) => now - 50 + 2 * i);
    expect(burst.length).toBeLessThan(PUSH_RATE_LIMITS.unverifiedPerAddress[0].count);
    expect(pushRetryAfter("unverifiedPerAddress", burst, now)).toBeNull();
  });

  it("start: checks the nonce, then the address budget, and only then the signature", () => {
    const { crypto, verify } = counting();
    expect(decideEnrollmentStart({ ...startInput, crypto, nonce: undefined, addressRetryAfter: 5 })).toEqual({ status: "nonce_invalid", verified: false });
    expect(decideEnrollmentStart({ ...startInput, crypto, addressRetryAfter: 5 })).toEqual({ status: "rate_limited", retryAfterSeconds: 5, verified: false });
    expect(verify).not.toHaveBeenCalled();
    expect(decideEnrollmentStart({ ...startInput, crypto }).status).toBe("challenge");
    expect(verify).toHaveBeenCalled();
  });

  it("revoke: budgets an unknown pair by address before the signature, and never a known pair", () => {
    const { crypto, verify } = counting();
    const base = {
      action: "app-revoke" as const,
      body: revoke,
      signature: ed25519.vectors["app-revoke"].signature,
      nonce: { expiresAt: now + NONCE_TTL_SECONDS },
      now,
      crypto,
    };
    expect(decideInstallationRevoke({ ...base, pairKnown: false, addressRetryAfter: 7 })).toEqual({
      status: "rate_limited",
      retryAfterSeconds: 7,
      verified: false,
    });
    expect(decideInstallationRevoke({ ...base, nonce: undefined, pairKnown: false, addressRetryAfter: null })).toEqual({
      status: "nonce_invalid",
      verified: false,
    });
    const senderMismatch = {
      ...base,
      action: "sender-revoke" as const,
      proof: { instanceHandle: otherKey, signature: ed25519.vectors["sender-revoke"].signature },
      pairKnown: true,
      addressRetryAfter: null,
    };
    expect(decideInstallationRevoke(senderMismatch)).toEqual({ status: "enrollment_rejected", verified: false });
    expect(verify).not.toHaveBeenCalled();
    expect(decideInstallationRevoke({ ...base, pairKnown: true, addressRetryAfter: 7 }).status).toBe("revoked");
    expect(decideInstallationRevoke({ ...base, pairKnown: false, addressRetryAfter: null }).status).toBe("revoked");
  });

  it("proof: checks the attempt and the receipt before the signature", () => {
    const { crypto, verify } = counting();
    const input = { body: proof, signature: ed25519.vectors["enrollment-proof"].signature, pending, now, crypto };
    expect(decideEnrollmentProof({ ...input, pending: undefined }).status).toBe("enrollment_rejected");
    expect(decideEnrollmentProof({ ...input, body: { ...proof, receipt: messages.grant.grant } }).status).toBe("enrollment_rejected");
    expect(verify).not.toHaveBeenCalled();
  });
});

describe("S3. distinct refusals", () => {
  const live: InstallationState = { ...route, instanceHandle, capabilityId: receipt.capabilityId, expiresAt: receipt.expiresAt, state: "active" };

  it("says whether the start's signature was verified", () => {
    const table: [Partial<StartInput>, string, boolean][] = [
      [{ signature: ed25519.vectors["enrollment-proof"].signature }, "enrollment_rejected", false],
      [{ tombstone: { expiresAt: now + 1 } }, "enrollment_rejected", true],
      [{ current: { ...live, instanceHandle: otherKey } }, "enrollment_rejected", true],
      [{ routes: [] }, "route_unavailable", true],
      [{ current: live }, "capability_mismatch", true],
      [{ pending: { ...pending, consumed: true } }, "attempt_spent", true],
    ];
    for (const [change, status, verified] of table) {
      expect(decideEnrollmentStart({ ...startInput, ...change })).toEqual({ status, verified });
    }
  });

  it("puts each enrolment refusal on the wire", () => {
    for (const status of ["enrollment_rejected", "attempt_spent", "route_unavailable", "installation_limit", "capability_mismatch", "nonce_invalid"] as const) {
      expect(enrollmentErrorSchema.parse(relayRejection(status, now))).toEqual({ status, relayTime: now });
    }
  });
});

describe("S4. cases the mutation run found unguarded", () => {
  it("answers attempt_spent for a changed replaces or instance under the same key and nonce", () => {
    for (const changed of [
      { ...start, replaces: receipt.capabilityId },
      { ...start, instanceHandle: otherKey },
    ]) {
      const signature = signWith("app", { action: "enrollment-start", body: changed });
      expect(decideEnrollmentStart({ ...startInput, body: changed, signature, pending })).toEqual({ status: "attempt_spent", verified: true });
    }
  });

  it("ignores a stored attempt past its deadline", () => {
    const stale = { ...pending, expiresAt: now };
    expect(decideEnrollmentStart({ ...startInput, pending: stale })).toEqual({ status: "challenge", expiresAt: now + 120, verified: true });
    expect(decideEnrollmentStart({ ...startInput, pending: stale, nonce: undefined })).toEqual({ status: "nonce_invalid", verified: false });
    expect(decideEnrollmentStart({ ...startInput, pending: { ...stale, expiresAt: now + 1 }, nonce: undefined }).status).toBe("coalesced");
  });

  it("refuses a proof whose nonce or instance differs from the attempt, even with a valid receipt and signature", () => {
    const input = { body: proof, signature: ed25519.vectors["enrollment-proof"].signature, pending, now, crypto: nodeCrypto };
    expect(decideEnrollmentProof(input).status).toBe("grant");
    for (const changed of [
      { ...proof, nonce: Buffer.alloc(32, 4).toString("base64url") },
      { ...proof, instanceHandle: otherKey },
    ]) {
      const signature = signWith("app", { action: "enrollment-proof", body: changed });
      expect(decideEnrollmentProof({ ...input, body: changed, signature })).toEqual({ status: "enrollment_rejected", verified: false });
    }
  });

  it("pins the nonce window and lifetime", () => {
    expect(NONCE_WINDOW_SECONDS).toBe(30);
    expect(NONCE_TTL_SECONDS).toBe(120);
  });
});
