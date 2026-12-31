import { z } from "zod";
import { DELIVERY_TTL_SECONDS } from "./limits.js";
import { computeEnrollmentReceipt, type PushCrypto } from "./signing.js";
import {
  challengeSecretSchema,
  collapseIdSchema,
  eventHandleSchema,
  installationIdSchema,
  nonceSchema,
  type ApnsRoute,
  type EnrollmentProof,
  type EnrollmentStart,
  type PushAlertKind,
} from "./wire.js";

export const PUSH_ALERT_LOCALIZATION_KEYS = {
  reminder_due: "PUSH_REMINDER_DUE",
  comment_reply: "PUSH_COMMENT_REPLY",
  mention: "PUSH_MENTION",
  assigned: "PUSH_ASSIGNED",
  watched: "PUSH_WATCHED",
} as const satisfies Record<PushAlertKind, string>;

export const apnsAlertPayloadSchema = z
  .strictObject({
    aps: z.strictObject({
      alert: z.strictObject({ "loc-key": z.enum(Object.values(PUSH_ALERT_LOCALIZATION_KEYS)) }),
      sound: z.literal("default"),
      "thread-id": installationIdSchema,
    }),
    installationId: installationIdSchema,
    eventHandle: eventHandleSchema,
  })
  .refine((payload) => payload.aps["thread-id"] === payload.installationId, { path: ["aps", "thread-id"] });

export const apnsEnrollmentPayloadSchema = z.strictObject({
  aps: z.strictObject({ "content-available": z.literal(1) }),
  installationId: installationIdSchema,
  nonce: nonceSchema,
  secret: challengeSecretSchema,
});

export type ApnsAlertPayload = z.infer<typeof apnsAlertPayloadSchema>;
export type ApnsEnrollmentPayload = z.infer<typeof apnsEnrollmentPayloadSchema>;

/** APNs priority per kind. Reminders are time-bound; the others may wait for the device's power policy. */
export const PUSH_ALERT_PRIORITY = { reminder_due: "10", comment_reply: "5", mention: "5", assigned: "5", watched: "5" } as const satisfies Record<
  PushAlertKind,
  "5" | "10"
>;

/**
 * Provider request for an accepted send. Apple and the device get only relay-made values and the kind: the
 * relay-minted event handle, the relay-keyed collapse ID, the installation key, the kind's fixed localization key,
 * priority and default sound, and an expiration counted from the relay's acceptance time.
 */
export function buildApnsAlert(
  kind: PushAlertKind,
  minted: { eventHandle: string; collapseId: string; acceptedAt: number },
  target: ApnsRoute & { installationId: string },
) {
  const payload: ApnsAlertPayload = {
    aps: {
      alert: { "loc-key": PUSH_ALERT_LOCALIZATION_KEYS[kind] },
      sound: "default",
      "thread-id": target.installationId,
    },
    installationId: target.installationId,
    eventHandle: eventHandleSchema.parse(minted.eventHandle),
  };
  return {
    environment: target.environment,
    headers: {
      "apns-topic": target.topic,
      "apns-push-type": "alert",
      "apns-priority": PUSH_ALERT_PRIORITY[kind],
      // Delivery only. APNs may deliver after this time, and the app never compares it with a tap.
      "apns-expiration": String(minted.acceptedAt + DELIVERY_TTL_SECONDS),
      "apns-collapse-id": collapseIdSchema.parse(minted.collapseId),
    },
    payload,
  };
}

export function buildApnsEnrollmentChallenge(route: ApnsRoute, installationId: string, nonce: string, secret: string) {
  const payload: ApnsEnrollmentPayload = { aps: { "content-available": 1 }, installationId, nonce, secret };
  return {
    environment: route.environment,
    headers: {
      "apns-topic": route.topic,
      "apns-push-type": "background",
      "apns-priority": "5",
      "apns-expiration": "0",
    },
    payload,
  };
}

// App side

/**
 * App side of the challenge: accept it only for the locally pending start with the same installation key and nonce
 * (nonces are shared by every caller in a window), and answer with
 * the receipt MAC. The caller signs the returned body with the installation key.
 */
export function enrollmentProofFor(crypto: PushCrypto, challenge: ApnsEnrollmentPayload, pending: EnrollmentStart | undefined): EnrollmentProof | undefined {
  if (!pending || pending.nonce !== challenge.nonce || pending.installationId !== challenge.installationId) return undefined;
  return {
    instanceHandle: pending.instanceHandle,
    installationId: pending.installationId,
    nonce: pending.nonce,
    receipt: computeEnrollmentReceipt(crypto, challenge.secret, pending),
  };
}

/** What the app keeps for each installation it enrolled. */
export type LocalPushBinding = {
  installationId: string;
  instanceHandle: string;
  instanceId: string;
  userId: string;
  sessionId: string;
  leaseExpiresAt: number;
  /** False once the user turned push off, signed out or the app revoked the installation. */
  enabled: boolean;
};

/** A profile that is signed in now, with its pinned sender key. It need not be the profile on screen. */
export type SignedInProfile = { profileId: string; instanceHandle: string; instanceId: string; userId: string; sessionId: string };

function matchProfile(payload: ApnsAlertPayload, bindings: readonly LocalPushBinding[], profiles: readonly SignedInProfile[]) {
  const binding = bindings.find((candidate) => candidate.enabled && candidate.installationId === payload.installationId);
  if (!binding) return undefined;
  const profile = profiles.find(
    (candidate) =>
      candidate.instanceHandle === binding.instanceHandle &&
      candidate.instanceId === binding.instanceId &&
      candidate.userId === binding.userId &&
      candidate.sessionId === binding.sessionId,
  );
  return profile && { binding, profile };
}

/**
 * Receipt while the app runs: the installation, instance, account and session must still match. The only time
 * limit is the lease, extended by one delivery window because a send accepted just before the lease ended can
 * arrive after it. The delivery deadline itself is never checked.
 */
export function acceptsPushOnReceipt(
  payload: ApnsAlertPayload,
  bindings: readonly LocalPushBinding[],
  profiles: readonly SignedInProfile[],
  now: number,
): string | undefined {
  const match = matchProfile(payload, bindings, profiles);
  return match && now < match.binding.leaseExpiresAt + DELIVERY_TTL_SECONDS ? match.profile.profileId : undefined;
}

/**
 * Tap on a banner, at any later time: if the installation and account still match, open that profile and ask its
 * server. The server decides whether the event still exists and is readable.
 */
export function pushTapTarget(
  payload: ApnsAlertPayload,
  bindings: readonly LocalPushBinding[],
  profiles: readonly SignedInProfile[],
): { profileId: string; eventHandle: string } | undefined {
  const match = matchProfile(payload, bindings, profiles);
  return match && { profileId: match.profile.profileId, eventHandle: payload.eventHandle };
}

/**
 * After any push the app fetches the installation's pending notifications from its server. The handle only picks
 * which one to open and dedupes; an entry whose handle the server has not stored yet has `eventHandle: null`.
 * No match means the app shows the pending list.
 */
export function pickPendingNotification<T extends { eventHandle: string | null }>(pending: readonly T[], eventHandle: string): T | undefined {
  return pending.find((entry) => entry.eventHandle === eventHandle);
}
