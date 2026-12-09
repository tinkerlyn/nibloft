// App-side scheduling of renewals and recoveries. Every silent challenge comes out of one budget per APNs token
// (3 an hour), shared by every profile and server on the iPad, so the app decides here which installation may
// spend the next one. The app calls `planPushMaintenance` on each foreground and runs at most `next`.
import { PUSH_RATE_LIMITS, RECOVERY_MIN_INTERVAL_SECONDS, RENEWAL_MIN_INTERVAL_SECONDS, RENEWAL_THRESHOLD_SECONDS } from "./limits.js";
import { rateRetryAfter } from "./rate.js";
import type { CapabilityReceipt } from "./wire.js";

/** One signed-in profile with push turned on. */
export type MaintenanceProfile = {
  profileId: string;
  instanceHandle: string;
  /** End of the current lease, or undefined when the profile holds no capability. */
  leaseExpiresAt: number | undefined;
  /** When the app last sent a start for this profile that the relay answered with a challenge. */
  lastRenewalAt: number | undefined;
  /** When the app last began a recovery for this profile. Kept across installation keys. */
  lastRecoveryAt: number | undefined;
  /** Set after `capability_mismatch`: what the commit retry has established so far (`classifyCommitRetry`). */
  commitRetry: "pending" | "refused" | undefined;
};

/** A start the relay answered with a challenge within the last hour, by any profile. */
export type ChallengeUse = { at: number; instanceHandle: string };

export type MaintenanceAction = "renew" | "recover";

export type DeferReason =
  /** The commit retry has had no definitive answer yet. Retry the commit; never revoke on this. */
  | "commit_retry_pending"
  /** A renewal for this profile started less than `RENEWAL_MIN_INTERVAL_SECONDS` ago. */
  | "renewed_recently"
  /** A recovery for this profile started less than `RECOVERY_MIN_INTERVAL_SECONDS` ago. Show a status for this server. */
  | "recovery_limit"
  /** The token's challenges for this hour are used up. */
  | "challenge_budget"
  /** This profile's server already had a challenge this hour while another server's profile is waiting. */
  | "fair_share"
  /** Another profile goes first. Profiles enrol one at a time. */
  | "queued";

export type MaintenancePlan = {
  next: { profileId: string; action: MaintenanceAction } | undefined;
  /** Profiles that need work but must wait. `until` is the earliest time the reason can clear, when known. */
  deferred: { profileId: string; reason: DeferReason; until?: number }[];
};

/**
 * Picks at most one renewal or recovery to run now. Rules:
 *
 * - A profile is due when it has no lease or less than `RENEWAL_THRESHOLD_SECONDS` of it remains, and at most one
 *   renewal per profile starts in `RENEWAL_MIN_INTERVAL_SECONDS`, whatever the lease says.
 * - A recovery (revoke, then enrol with a new key) runs only after a definitive refusal of the commit retry, and at
 *   most once per profile in `RECOVERY_MIN_INTERVAL_SECONDS`. After that the app stops and shows a status.
 * - Within the token's challenge budget, the profile whose lease ends soonest goes first (no lease first).
 * - A server instance that already had a challenge this hour is skipped while another instance's profile is ready
 *   to run, even if that leaves a challenge unused.
 */
export function planPushMaintenance(input: { profiles: readonly MaintenanceProfile[]; challenges: readonly ChallengeUse[]; now: number }): MaintenancePlan {
  const { now } = input;
  const deferred: MaintenancePlan["deferred"] = [];
  const ready: { profile: MaintenanceProfile; action: MaintenanceAction }[] = [];

  for (const profile of input.profiles) {
    if (profile.commitRetry === "pending") {
      deferred.push({ profileId: profile.profileId, reason: "commit_retry_pending" });
    } else if (profile.commitRetry === "refused") {
      const until = profile.lastRecoveryAt === undefined ? now : profile.lastRecoveryAt + RECOVERY_MIN_INTERVAL_SECONDS;
      if (now < until) deferred.push({ profileId: profile.profileId, reason: "recovery_limit", until });
      else ready.push({ profile, action: "recover" });
    } else if (profile.leaseExpiresAt === undefined || profile.leaseExpiresAt - now < RENEWAL_THRESHOLD_SECONDS) {
      const until = profile.lastRenewalAt === undefined ? now : profile.lastRenewalAt + RENEWAL_MIN_INTERVAL_SECONDS;
      if (now < until) deferred.push({ profileId: profile.profileId, reason: "renewed_recently", until });
      else ready.push({ profile, action: "renew" });
    }
  }

  ready.sort(
    (a, b) => (a.profile.leaseExpiresAt ?? -Infinity) - (b.profile.leaseExpiresAt ?? -Infinity) || (a.profile.profileId < b.profile.profileId ? -1 : 1),
  );

  const [budget] = PUSH_RATE_LIMITS.challengePerTarget;
  const recent = input.challenges.filter((use) => use.at > now - budget.seconds && use.at <= now);
  const budgetWait = rateRetryAfter(
    PUSH_RATE_LIMITS.challengePerTarget,
    recent.map((use) => use.at),
    now,
  );
  let next: MaintenancePlan["next"];
  for (const { profile, action } of ready) {
    if (budgetWait !== null) {
      deferred.push({ profileId: profile.profileId, reason: "challenge_budget", until: now + budgetWait });
      continue;
    }
    if (next) {
      deferred.push({ profileId: profile.profileId, reason: "queued" });
      continue;
    }
    const own = recent.filter((use) => use.instanceHandle === profile.instanceHandle);
    const othersWaiting = ready.some((other) => other.profile.instanceHandle !== profile.instanceHandle);
    if (own.length > 0 && othersWaiting) {
      deferred.push({ profileId: profile.profileId, reason: "fair_share", until: Math.min(...own.map((use) => use.at)) + budget.seconds });
      continue;
    }
    next = { profileId: profile.profileId, action };
  }
  return { next, deferred };
}

export type CommitRetryResponse = { kind: "receipt"; receipt: CapabilityReceipt } | { kind: "http_error"; status: number } | { kind: "network_error" };

/**
 * How the app reads the answer to a repeated commit after `capability_mismatch`. Only a definitive answer can lead
 * to a recovery: 404 (the server holds no receipt for this commit), or a receipt for another installation or for
 * the very capability the relay just refused. A network error, a timeout, 401, 429, any 5xx or anything else is
 * "pending": retry later, and never revoke a working enrolment because of it.
 */
export function classifyCommitRetry(
  response: CommitRetryResponse,
  expected: { installationId: string; instanceHandle: string; refusedCapabilityId: string | null },
): { outcome: "receipt"; receipt: CapabilityReceipt } | { outcome: "refused" | "pending" } {
  if (response.kind === "receipt") {
    const { receipt } = response;
    const usable =
      receipt.installationId === expected.installationId &&
      receipt.instanceHandle === expected.instanceHandle &&
      receipt.capabilityId !== expected.refusedCapabilityId;
    return usable ? { outcome: "receipt", receipt } : { outcome: "refused" };
  }
  return response.kind === "http_error" && response.status === 404 ? { outcome: "refused" } : { outcome: "pending" };
}
