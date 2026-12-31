/** The messages: their paths, fields and signatures. The app and its server speak this one. */
export const PUSH_CONTRACT_VERSION = 1;
/**
 * What a relay or a server supports. Version 2 is version 1 with more kinds of alerts (`pushKindsOf`): the same paths, fields and
 * signatures. So a relay says by its version which kinds it takes, and both sides go on working with one from before.
 */
export const PUSH_VERSION_RANGE = { minContractVersion: 1, contractVersion: 2 } as const;

/** Largest relay request body in UTF-8 bytes. Checked by `parsePushBody`. */
export const MAX_PUSH_BODY_BYTES = 2_048;
export const MAX_APNS_TOKEN_BYTES = 256;
export const MAX_APNS_TOPIC_BYTES = 128;

/** Window for a time the server signs (`feedback.validUntil`), measured on the relay clock. */
export const SIGNED_CONTROL_TTL_SECONDS = 60;
/**
 * Relay nonces are stateless: one per window, the same for every caller, valid for `NONCE_TTL_SECONDS` from the
 * window start. Enrolment and revoke sign one, so the device clock is never trusted.
 */
export const NONCE_WINDOW_SECONDS = 30;
export const NONCE_TTL_SECONDS = 120;
/** How long the relay waits for the proof after sending a challenge. */
export const ENROLLMENT_CHALLENGE_TTL_SECONDS = 120;
export const ENROLLMENT_GRANT_TTL_SECONDS = 120;
export const REGISTRATION_INTENT_TTL_SECONDS = 600;
/** Longest capability lease. */
export const CAPABILITY_TTL_SECONDS = 7 * 24 * 60 * 60;
/**
 * Shortest lease the relay issues. A fresh lease is always at least two days above `RENEWAL_THRESHOLD_SECONDS`,
 * so a server cannot make the app renew, and spend the iPad's shared challenge budget, on every foreground.
 */
export const MIN_LEASE_SECONDS = 6 * 24 * 60 * 60;
/** The app renews an installation once less than this much of its lease remains. */
export const RENEWAL_THRESHOLD_SECONDS = 4 * 24 * 60 * 60;
/** The app starts at most one renewal per installation in this interval, whatever the lease says. */
export const RENEWAL_MIN_INTERVAL_SECONDS = 6 * 60 * 60;
/** The app starts at most one recovery (revoke, then enrol with a new key) per profile in this interval. */
export const RECOVERY_MIN_INTERVAL_SECONDS = 24 * 60 * 60;
/** Longest APNs delivery deadline for a send. It bounds delivery only, never what the app does on a tap. */
export const DELIVERY_TTL_SECONDS = 300;
/** Lifetime of a revoke tombstone and of retired capability markers. */
export const TERMINAL_STATE_TTL_SECONDS = 24 * 60 * 60;
/** Active capabilities the relay holds for one APNs token across every instance. */
export const MAX_ACTIVE_INSTALLATIONS_PER_TOKEN = 8;

export type RateWindow = { readonly count: number; readonly seconds: number };

/** Rolling windows. A request is admitted only when every window of every scope it touches has room. */
export const PUSH_RATE_LIMITS = {
  // Alerts for one installation, counted separately for each alert kind, so mentions and replies that other
  // users cause cannot use up the budget for the account's own reminders.
  installationKind: [
    { count: 6, seconds: 60 },
    { count: 24, seconds: 3_600 },
  ],
  // Alerts for one APNs token and route across every installation and instance on the device.
  token: [
    { count: 30, seconds: 60 },
    { count: 180, seconds: 3_600 },
  ],
  // Alerts for one APNs token from one instance key, so one server with several profiles on an iPad leaves room
  // for the others.
  tokenInstance: [
    { count: 20, seconds: 60 },
    { count: 120, seconds: 3_600 },
  ],
  // Alerts from one instance key. The publisher may raise this for named instances; the scopes above never change.
  instance: [
    { count: 600, seconds: 60 },
    { count: 12_000, seconds: 3_600 },
  ],
  feedbackPerInstance: [{ count: 120, seconds: 60 }],
  // `GET /v1/nonce` per client address (an IPv4 address or an IPv6 /64).
  nonceIssuePerAddress: [{ count: 60, seconds: 60 }],
  // Work the relay does before it knows who is asking, per client address, checked before the signature: every
  // start with a usable nonce, and every revoke for a pair the relay holds nothing for. Revokes of known pairs and
  // everything signed by an instance key are never counted here.
  unverifiedPerAddress: [
    { count: 30, seconds: 60 },
    { count: 300, seconds: 3_600 },
  ],
  // Start, proof and app revoke per installation key, counted only after the signature verifies.
  installationControl: [
    { count: 12, seconds: 60 },
    { count: 60, seconds: 3_600 },
  ],
  // Redeem and sender revoke per instance key, counted only after the signature verifies.
  senderControl: [{ count: 600, seconds: 60 }],
  // Silent challenges per token, topic and environment. Apple asks for no more than two or three background pushes an hour.
  challengePerTarget: [{ count: 3, seconds: 3_600 }],
} as const satisfies Record<string, readonly RateWindow[]>;

export type PushRateScope = keyof typeof PUSH_RATE_LIMITS;
