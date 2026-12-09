// Decisions the relay and the server make for each request, given the state they looked up. Storage,
// atomicity and randomness stay with the caller; these functions only decide.
import {
  CAPABILITY_TTL_SECONDS,
  DELIVERY_TTL_SECONDS,
  ENROLLMENT_CHALLENGE_TTL_SECONDS,
  ENROLLMENT_GRANT_TTL_SECONDS,
  MAX_ACTIVE_INSTALLATIONS_PER_TOKEN,
  MIN_LEASE_SECONDS,
  REGISTRATION_INTENT_TTL_SECONDS,
  SIGNED_CONTROL_TTL_SECONDS,
  TERMINAL_STATE_TTL_SECONDS,
} from "./limits.js";
import { bytesEqual, fromBase64url } from "./bytes.js";
import { receiptMatches, verifyPushAction, type PushCrypto } from "./signing.js";
import type {
  ApnsRoute,
  CapabilityReceipt,
  EnrollmentProof,
  EnrollmentRedeem,
  EnrollmentStart,
  FeedbackRequest,
  FeedbackResponse,
  InstallationRevoke,
  RegistrationCommit,
  RegistrationIntent,
  SendRequest,
  SenderProof,
} from "./wire.js";

/** `now < deadline <= now + ttl`, all on the deciding party's clock. */
function withinWindow(deadline: number, now: number, ttl: number) {
  return now < deadline && deadline <= now + ttl;
}

/** Body of every relay rejection. */
export function relayRejection<S extends string>(status: S, now: number): { status: S; relayTime: number } {
  return { status, relayTime: now };
}

export function rateLimitedResponse(retryAfterSeconds: number, now: number) {
  return { status: "rate_limited" as const, retryAfterSeconds, relayTime: now };
}

// Nonces

/** The result of `verifyRelayNonce` for the request's nonce: undefined when the relay did not issue it or it expired. */
export type NonceCheck = { expiresAt: number };

function nonceUsable(check: NonceCheck | undefined, now: number) {
  return check !== undefined && now < check.expiresAt;
}

// Tombstones

export type Tombstone = { expiresAt: number };

export function isTombstoned(tombstone: Tombstone | undefined, now: number): boolean {
  return tombstone !== undefined && now < tombstone.expiresAt;
}

// Enrolment at the relay

/** The last capability the relay holds for an installation key, under whichever instance redeemed it. */
export type InstallationState = ApnsRoute & {
  instanceHandle: string;
  capabilityId: string;
  expiresAt: number;
  state: "active" | "capability_revoked" | "token_invalid";
};

/**
 * A capability is live while it is active and its lease has not ended. Only a live capability constrains a new
 * enrolment: a lapsed, revoked or purged one is ignored, whatever `replaces` names.
 */
export function liveInstallation(current: InstallationState | undefined, now: number): InstallationState | undefined {
  return current !== undefined && current.state === "active" && now < current.expiresAt ? current : undefined;
}

/**
 * An attempt stored under (installation key, nonce), kept until its deadline. A proof consumes it: the relay erases
 * the secret and records the accepted receipt and the grant it returned, so an exact proof retry after a lost
 * response gets the same grant.
 */
export type PendingEnrollment = {
  start: EnrollmentStart;
  secret: string;
  expiresAt: number;
  consumed: boolean;
  grant?: { grant: string; expiresAt: number; receipt: string };
};

function sameStart(left: EnrollmentStart, right: EnrollmentStart) {
  return (
    left.instanceHandle === right.instanceHandle &&
    left.installationId === right.installationId &&
    left.nonce === right.nonce &&
    left.replaces === right.replaces &&
    left.target.environment === right.target.environment &&
    left.target.topic === right.target.topic &&
    left.target.deviceToken === right.target.deviceToken
  );
}

/**
 * `verified` says whether the installation signature was checked and passed. The relay counts
 * `installationControl` only for verified decisions.
 */
export type StartDecision = { verified: boolean } & (
  | { status: "challenge"; expiresAt: number }
  | { status: "coalesced"; expiresAt: number }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "nonce_invalid" | "attempt_spent" | "enrollment_rejected" | "route_unavailable" | "capability_mismatch" }
);

/**
 * `POST /v1/enrollment/start`. The checks run in this order, cheapest first, and the signature is verified only
 * after the address budget:
 *
 * 1. A stored attempt past its deadline is ignored. Without a live attempt, the nonce must be usable ("nonce_invalid").
 * 2. `addressRetryAfter`, the `unverifiedPerAddress` result for the client address ("rate_limited"). The relay
 *    counts the address for every start that gets past this step.
 * 3. The installation signature ("enrollment_rejected", unverified).
 * 4. An attempt already stored under this key and nonce: an exact retry is "coalesced"; anything else, including a
 *    retry after the proof consumed it, is "attempt_spent" (start again with the next window's nonce).
 * 5. A tombstone for the pair ("enrollment_rejected"), the route allowlist ("route_unavailable").
 * 6. The live capability: under another instance or route "enrollment_rejected"; under this instance and route,
 *    `replaces` must name it ("capability_mismatch").
 *
 * On "challenge" the relay checks `installationControl` and the per-target challenge limit, stores the attempt
 * with a fresh 32-byte secret until its deadline, and queues the silent push on the challenge queue. On
 * "coalesced" it sends nothing.
 *
 * Without a live capability the start is a fresh enrolment and `replaces` is ignored. What authorizes any
 * enrolment is the installation signature, the APNs receipt and the server's commit and redeem, never `replaces`.
 */
export function decideEnrollmentStart(input: {
  body: EnrollmentStart;
  signature: string;
  nonce: NonceCheck | undefined;
  /** An attempt already stored under this installation key and nonce. */
  pending: PendingEnrollment | undefined;
  /** `pushRetryAfter("unverifiedPerAddress", …)` for the client address. */
  addressRetryAfter: number | null;
  routes: readonly ApnsRoute[];
  current: InstallationState | undefined;
  tombstone: Tombstone | undefined;
  now: number;
  crypto: PushCrypto;
}): StartDecision {
  const { body, now } = input;
  const pending = input.pending && now < input.pending.expiresAt ? input.pending : undefined;
  if (!pending && !nonceUsable(input.nonce, now)) return { status: "nonce_invalid", verified: false };
  if (input.addressRetryAfter !== null) return { status: "rate_limited", retryAfterSeconds: input.addressRetryAfter, verified: false };
  if (!verifyPushAction(input.crypto, { action: "enrollment-start", body }, input.signature)) return { status: "enrollment_rejected", verified: false };
  if (pending) {
    return sameStart(pending.start, body) && !pending.consumed
      ? { status: "coalesced", expiresAt: pending.expiresAt, verified: true }
      : { status: "attempt_spent", verified: true };
  }
  const { topic, environment } = body.target;
  if (isTombstoned(input.tombstone, now)) return { status: "enrollment_rejected", verified: true };
  if (!input.routes.some((route) => route.topic === topic && route.environment === environment)) return { status: "route_unavailable", verified: true };
  const live = liveInstallation(input.current, now);
  if (live) {
    // A live key stays with its instance and route; only the app holding the key could ask otherwise.
    if (live.instanceHandle !== body.instanceHandle || live.topic !== topic || live.environment !== environment) {
      return { status: "enrollment_rejected", verified: true };
    }
    if (live.capabilityId !== body.replaces) return { status: "capability_mismatch", verified: true };
  }
  return { status: "challenge", expiresAt: now + ENROLLMENT_CHALLENGE_TTL_SECONDS, verified: true };
}

function sameReceipt(recorded: string, presented: string) {
  try {
    return bytesEqual(fromBase64url(recorded), fromBase64url(presented));
  } catch {
    return false;
  }
}

export type ProofDecision = { verified: boolean } & (
  | { status: "grant"; expiresAt: number; /** Set on an exact retry: return this grant instead of minting one. */ existing?: string }
  | { status: "enrollment_rejected" | "attempt_spent" }
);

/**
 * `POST /v1/enrollment/proof`. The attempt lookup and the receipt (one HMAC) come before the signature. On a new
 * "grant" the relay consumes the attempt, erases its secret, mints the grant and records it on the attempt. An
 * exact retry while that grant lives returns it again, so a lost response does not cost another challenge.
 */
export function decideEnrollmentProof(input: {
  body: EnrollmentProof;
  signature: string;
  pending: PendingEnrollment | undefined;
  now: number;
  crypto: PushCrypto;
}): ProofDecision {
  const { body, pending, now } = input;
  const located =
    pending !== undefined &&
    now < pending.expiresAt &&
    pending.start.nonce === body.nonce &&
    pending.start.instanceHandle === body.instanceHandle &&
    pending.start.installationId === body.installationId;
  if (!located) return { status: "enrollment_rejected", verified: false };
  const recorded = pending.consumed ? pending.grant : undefined;
  const receiptOk = pending.consumed
    ? recorded !== undefined && sameReceipt(recorded.receipt, body.receipt)
    : receiptMatches(input.crypto, pending.secret, pending.start, body.receipt);
  if (!receiptOk) return { status: "enrollment_rejected", verified: false };
  if (!verifyPushAction(input.crypto, { action: "enrollment-proof", body }, input.signature)) return { status: "enrollment_rejected", verified: false };
  if (recorded) {
    return now < recorded.expiresAt
      ? { status: "grant", expiresAt: recorded.expiresAt, existing: recorded.grant, verified: true }
      : { status: "attempt_spent", verified: true };
  }
  return { status: "grant", expiresAt: now + ENROLLMENT_GRANT_TTL_SECONDS, verified: true };
}

export type PendingGrant = {
  instanceHandle: string;
  installationId: string;
  expiresAt: number;
  replaces: string | null;
  consumed: boolean;
};

/**
 * `POST /v1/enrollment/redeem`. The grant is read only under the verified sender's scope. The lease must end
 * between `MIN_LEASE_SECONDS` and `CAPABILITY_TTL_SECONDS` from now ("time_out_of_window" otherwise). A full
 * token answers "installation_limit".
 */
export function decideEnrollmentRedeem(input: {
  body: EnrollmentRedeem;
  proof: SenderProof;
  readGrant: (instanceHandle: string, grant: string) => PendingGrant | undefined;
  current: InstallationState | undefined;
  /** Live capabilities on this grant's token, not counting the one this redemption replaces. */
  activeForToken: number;
  tombstone: Tombstone | undefined;
  now: number;
  crypto: PushCrypto;
}): { status: "issue"; expiresAt: number } | { status: "enrollment_rejected" | "installation_limit" | "time_out_of_window" } {
  const { body, proof, now } = input;
  const live = liveInstallation(input.current, now);
  if (!verifyPushAction(input.crypto, { action: "enrollment-redeem", body: { ...body, instanceHandle: proof.instanceHandle } }, proof.signature)) {
    return { status: "enrollment_rejected" };
  }
  if (!withinWindow(body.expiresAt, now, CAPABILITY_TTL_SECONDS) || body.expiresAt - now < MIN_LEASE_SECONDS) return { status: "time_out_of_window" };
  const grant = input.readGrant(proof.instanceHandle, body.grant);
  const valid =
    grant !== undefined &&
    grant.instanceHandle === proof.instanceHandle &&
    grant.installationId === body.installationId &&
    !grant.consumed &&
    now < grant.expiresAt &&
    !isTombstoned(input.tombstone, now) &&
    // The same rule as at start, applied again at redemption time: a live capability must be the one named.
    (live === undefined || (grant.replaces === live.capabilityId && live.instanceHandle === proof.instanceHandle));
  if (!valid) return { status: "enrollment_rejected" };
  if (live === undefined && input.activeForToken >= MAX_ACTIVE_INSTALLATIONS_PER_TOKEN) return { status: "installation_limit" };
  return { status: "issue", expiresAt: body.expiresAt };
}

// Registration at the server

export type SessionPrincipal = { sessionId: string; userId: string };

/** One installation key belongs to one device session and account. Reject a key already bound elsewhere. */
export function acceptsRegistrationPrepare(principal: SessionPrincipal, existing: SessionPrincipal | undefined): boolean {
  return existing === undefined || (existing.sessionId === principal.sessionId && existing.userId === principal.userId);
}

export function buildRegistrationIntent(fields: Omit<RegistrationIntent, "expiresAt">, now: number): RegistrationIntent {
  return { ...fields, expiresAt: now + REGISTRATION_INTENT_TTL_SECONDS };
}

export type StoredIntent = SessionPrincipal & { intent: RegistrationIntent; consumed: boolean };

/** `POST /api/mobile/v1/push/registration/commit`, for the same live session and account that prepared it. */
export function acceptsRegistrationCommit(input: {
  body: RegistrationCommit;
  signature: string;
  stored: StoredIntent | undefined;
  principal: SessionPrincipal;
  now: number;
  crypto: PushCrypto;
}): boolean {
  const { body, stored, principal, now } = input;
  return (
    stored !== undefined &&
    !stored.consumed &&
    now < stored.intent.expiresAt &&
    stored.sessionId === principal.sessionId &&
    stored.userId === principal.userId &&
    stored.intent.instanceHandle === body.instanceHandle &&
    stored.intent.installationId === body.installationId &&
    stored.intent.instanceId === body.instanceId &&
    stored.intent.intentId === body.intentId &&
    verifyPushAction(input.crypto, { action: "registration-commit", body }, input.signature)
  );
}

/**
 * What the server keeps after a successful redeem: the commit that led to it and the receipt. It keeps the record
 * until the lease ends, the registration is revoked, or a later renewal replaces it.
 */
export type StoredRegistration = SessionPrincipal & { commit: RegistrationCommit; receipt: CapabilityReceipt; revoked: boolean };

/**
 * A commit repeated after its receipt was lost, at any later time: there is no intent deadline here. It returns
 * the stored receipt only for the same session and account, the identical commit and a valid installation
 * signature. "no_receipt" (404) is a definitive answer: the server holds nothing for this commit.
 */
export function decideCommitRetry(input: {
  body: RegistrationCommit;
  signature: string;
  stored: StoredRegistration | undefined;
  principal: SessionPrincipal;
  now: number;
  crypto: PushCrypto;
}): { status: "receipt"; receipt: CapabilityReceipt } | { status: "no_receipt" } {
  const { body, stored, principal, now } = input;
  const valid =
    stored !== undefined &&
    !stored.revoked &&
    now < stored.receipt.expiresAt &&
    stored.sessionId === principal.sessionId &&
    stored.userId === principal.userId &&
    stored.commit.instanceHandle === body.instanceHandle &&
    stored.commit.installationId === body.installationId &&
    stored.commit.instanceId === body.instanceId &&
    stored.commit.intentId === body.intentId &&
    stored.commit.grant === body.grant &&
    verifyPushAction(input.crypto, { action: "registration-commit", body }, input.signature);
  return valid ? { status: "receipt", receipt: stored.receipt } : { status: "no_receipt" };
}

// Revoke

export type RevokeDecision = { verified: boolean } & (
  | { status: "revoked"; tombstoneExpiresAt: number }
  | { status: "rate_limited"; retryAfterSeconds: number }
  | { status: "nonce_invalid" | "enrollment_rejected" }
);

/**
 * `POST /v1/installation/revoke/app` (signed by the installation key) or `/revoke/sender` (signed by the instance
 * key, which must be the pair's instance). The checks run cheapest first: the header against the body, the nonce,
 * then, for a pair the relay holds nothing for (no capability, attempt, grant or tombstone), the address budget,
 * and only then the signature. An unknown pair is revoked like a known one, so a revoke can overtake the first
 * start. On "revoked" the relay atomically writes the tombstone, retires the pair's capability (the capability of
 * this instance and installation, not one under another instance), cancels queued sends and drops pending
 * attempts and grants for the pair.
 */
export function decideInstallationRevoke(
  input: {
    body: InstallationRevoke;
    nonce: NonceCheck | undefined;
    /** Whether the relay holds a capability, attempt, grant or tombstone for this (instance, installation) pair. */
    pairKnown: boolean;
    /** `pushRetryAfter("unverifiedPerAddress", …)` for the client address. Applied only to unknown pairs. */
    addressRetryAfter: number | null;
    now: number;
    crypto: PushCrypto;
  } & ({ action: "app-revoke"; signature: string } | { action: "sender-revoke"; proof: SenderProof }),
): RevokeDecision {
  const { body, now } = input;
  const signature = input.action === "app-revoke" ? input.signature : input.proof.signature;
  if (input.action === "sender-revoke" && input.proof.instanceHandle !== body.instanceHandle) return { status: "enrollment_rejected", verified: false };
  if (!nonceUsable(input.nonce, now)) return { status: "nonce_invalid", verified: false };
  if (!input.pairKnown && input.addressRetryAfter !== null) return { status: "rate_limited", retryAfterSeconds: input.addressRetryAfter, verified: false };
  if (!verifyPushAction(input.crypto, { action: input.action, body }, signature)) return { status: "enrollment_rejected", verified: false };
  // Revoke is idempotent, so a nonce is not consumed: a retry after a lost response is answered the same way. The
  // relay keeps the later of the existing and the new tombstone deadline.
  return { status: "revoked", tombstoneExpiresAt: now + TERMINAL_STATE_TTL_SECONDS, verified: true };
}

// Send and feedback

export type CapabilityState = CapabilityReceipt & { state: "active" | "capability_revoked" | "token_invalid" };
type ReadCapability = (instanceHandle: string, capabilityId: string) => CapabilityState | undefined;
export type CapabilityStatus = Exclude<FeedbackResponse["status"], "rate_limited" | "payload_rejected" | "time_out_of_window">;

function capabilityStatus(instanceHandle: string, capabilityId: string, capability: CapabilityState | undefined, now: number): CapabilityStatus {
  if (!capability || instanceHandle !== capability.instanceHandle || capabilityId !== capability.capabilityId) return "capability_unknown";
  if (capability.state !== "active") return capability.state;
  if (capability.expiresAt <= now) return "capability_expired";
  return "active";
}

/** A send the relay accepted, kept under (instance, installation, idempotency key) until `request.expiresAt`. */
export type AcceptedSend = { request: SendRequest; eventHandle: string };

export type SendDecision =
  | { status: "accept"; capability: CapabilityState; queueUntil: number }
  | { status: "deduplicated"; eventHandle: string }
  | { status: Exclude<CapabilityStatus, "active"> | "idempotency_conflict" | "time_out_of_window" };

/**
 * `POST /v1/send`, before rate checks. On "accept" the relay checks `sendRetryAfter`, then mints a fresh 24-byte
 * event handle, stores the `AcceptedSend` and queues the alert, all in one transaction, and answers `accepted` with
 * the handle. "deduplicated" returns the handle minted for the first request with this idempotency key.
 *
 * `queueUntil` is the earlier of the send's deadline and the lease end: a send near the end of a lease is accepted,
 * and the relay stops trying when the lease ends. "idempotency_conflict" means the key is in use with another kind
 * or deadline; a server retrying after a lost response must resend the first request unchanged.
 */
export function decidePushSend(input: {
  body: SendRequest;
  proof: SenderProof;
  readCapability: ReadCapability;
  readAccepted: (instanceHandle: string, installationId: string, idempotencyKey: string) => AcceptedSend | undefined;
  now: number;
  crypto: PushCrypto;
}): SendDecision {
  const { body, proof, now } = input;
  if (!verifyPushAction(input.crypto, { action: "send", body: { ...body, instanceHandle: proof.instanceHandle } }, proof.signature)) {
    return { status: "capability_unknown" };
  }
  const capability = input.readCapability(proof.instanceHandle, body.capabilityId);
  const status = capabilityStatus(proof.instanceHandle, body.capabilityId, capability, now);
  if (status !== "active" || !capability) return { status: status as Exclude<CapabilityStatus, "active"> };
  if (!withinWindow(body.expiresAt, now, DELIVERY_TTL_SECONDS)) return { status: "time_out_of_window" };
  const previous = input.readAccepted(proof.instanceHandle, capability.installationId, body.idempotencyKey);
  if (previous && now < previous.request.expiresAt) {
    // The same event may be retried across a capability rotation; anything else under the key is a conflict.
    const same = previous.request.kind === body.kind && previous.request.expiresAt === body.expiresAt;
    return same ? { status: "deduplicated", eventHandle: previous.eventHandle } : { status: "idempotency_conflict" };
  }
  return { status: "accept", capability, queueUntil: Math.min(body.expiresAt, capability.expiresAt) };
}

/** `POST /v1/feedback`: the state of one capability in the sender's own scope. */
export function decidePushFeedback(input: {
  body: FeedbackRequest;
  proof: SenderProof;
  readCapability: ReadCapability;
  now: number;
  crypto: PushCrypto;
}): CapabilityStatus | "time_out_of_window" {
  const { body, proof, now } = input;
  if (!verifyPushAction(input.crypto, { action: "feedback", body: { ...body, instanceHandle: proof.instanceHandle } }, proof.signature)) {
    return "capability_unknown";
  }
  if (!withinWindow(body.validUntil, now, SIGNED_CONTROL_TTL_SECONDS)) return "time_out_of_window";
  return capabilityStatus(proof.instanceHandle, body.capabilityId, input.readCapability(proof.instanceHandle, body.capabilityId), now);
}
