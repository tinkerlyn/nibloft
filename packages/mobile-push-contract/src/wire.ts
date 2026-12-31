import { z } from "zod";
import { fromBase64url, isCanonicalBase64url } from "./bytes.js";
import { isValidEd25519PublicKey } from "./ed25519.js";
import { MAX_APNS_TOKEN_BYTES, MAX_APNS_TOPIC_BYTES, PUSH_VERSION_RANGE } from "./limits.js";

/** Exactly `bytes` bytes in canonical unpadded base64url. Length and alphabet only: nothing tries to judge content. */
function fixedBytes(bytes: number) {
  return z
    .string()
    .length(Math.ceil((bytes * 8) / 6))
    .refine(isCanonicalBase64url, "Expected canonical unpadded base64url");
}

/** A raw Ed25519 public key that passes the contract's point rule. */
const publicKey = fixedBytes(32).refine(
  // Zod runs every check, so this one repeats the shape test before decoding.
  (value) => value.length === 43 && isCanonicalBase64url(value) && isValidEd25519PublicKey(fromBase64url(value)),
  "Expected a valid Ed25519 public key",
);

const version = z.int().positive();
export const pushVersionRangeSchema = z
  .strictObject({ contractVersion: version, minContractVersion: version })
  .refine((range) => range.minContractVersion <= range.contractVersion);

export type PushVersionRange = z.infer<typeof pushVersionRangeSchema>;
export type PushNegotiation = { state: "compatible"; version: number } | { state: "update_caller" | "update_peer" | "malformed" };

export function negotiatePushContract(payload: unknown, caller: PushVersionRange = PUSH_VERSION_RANGE): PushNegotiation {
  const peer = pushVersionRangeSchema.safeParse(payload);
  if (!peer.success || !pushVersionRangeSchema.safeParse(caller).success) return { state: "malformed" };
  if (peer.data.minContractVersion > caller.contractVersion) return { state: "update_caller" };
  if (caller.minContractVersion > peer.data.contractVersion) return { state: "update_peer" };
  return { state: "compatible", version: Math.min(peer.data.contractVersion, caller.contractVersion) };
}

// Keys of the two signing parties. The instance key is the relay's scope for everything a server does.
export const instanceHandleSchema = publicKey;
export const installationIdSchema = publicKey;
export const signatureSchema = fixedBytes(64);
/** Relay-issued, shared by every caller in a 30-second window and valid for 2 minutes. Enrolment and revoke sign it instead of a device time. */
export const nonceSchema = fixedBytes(32);
/** Relay secret delivered only through the silent APNs challenge. */
export const challengeSecretSchema = fixedBytes(32);
/** HMAC-SHA-256 output proving the app received the challenge secret. */
export const enrollmentReceiptSchema = fixedBytes(32);
export const grantSchema = fixedBytes(32);
/** Relay-minted. */
export const capabilityIdSchema = fixedBytes(24);
/** Relay-minted per accepted send. The only per-event value that reaches Apple and the device. */
export const eventHandleSchema = fixedBytes(24);
/** Server-chosen. Stays at the relay until the send's delivery deadline and never reaches Apple or the device. */
export const idempotencyKeySchema = fixedBytes(16);
/** Relay-keyed HMAC of the idempotency key, encoded as 43 characters. */
export const collapseIdSchema = fixedBytes(32);
const registrationIntentId = fixedBytes(24);
const epochSeconds = z.int().positive().max(Number.MAX_SAFE_INTEGER);
export const instanceIdSchema = z.string().regex(/^[a-f0-9]{32}$/);

export const apnsTopicSchema = z
  .string()
  .min(3)
  .max(MAX_APNS_TOPIC_BYTES)
  .regex(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/);
export const apnsEnvironmentSchema = z.enum(["sandbox", "production"]);
export const apnsRouteSchema = z.strictObject({ topic: apnsTopicSchema, environment: apnsEnvironmentSchema });
export const apnsTargetSchema = apnsRouteSchema.extend({
  deviceToken: z
    .string()
    .min(2)
    .max(Math.ceil((MAX_APNS_TOKEN_BYTES * 8) / 6))
    .refine(isCanonicalBase64url, "Expected canonical unpadded base64url"),
});

const binding = { instanceHandle: instanceHandleSchema, installationId: installationIdSchema };

export const nonceIssuedSchema = z.strictObject({ nonce: nonceSchema, expiresAt: epochSeconds, relayTime: epochSeconds });

export const registrationPrepareSchema = z.strictObject({ installationId: installationIdSchema });
export const registrationIntentSchema = z.strictObject({
  ...binding,
  instanceId: instanceIdSchema,
  intentId: registrationIntentId,
  expiresAt: epochSeconds,
});
export const registrationCommitSchema = z.strictObject({
  ...binding,
  instanceId: instanceIdSchema,
  intentId: registrationIntentId,
  grant: grantSchema,
});

export const enrollmentStartSchema = z.strictObject({
  ...binding,
  nonce: nonceSchema,
  target: apnsTargetSchema,
  replaces: capabilityIdSchema.nullable(),
});
export const enrollmentStartedSchema = z.strictObject({ nonce: nonceSchema, expiresAt: epochSeconds });
export const enrollmentProofSchema = z.strictObject({ ...binding, nonce: nonceSchema, receipt: enrollmentReceiptSchema });
export const enrollmentGrantSchema = z.strictObject({ nonce: nonceSchema, grant: grantSchema, expiresAt: epochSeconds });
export const enrollmentRedeemSchema = z.strictObject({
  installationId: installationIdSchema,
  grant: grantSchema,
  expiresAt: epochSeconds,
});
export const capabilityReceiptSchema = z.strictObject({ ...binding, capabilityId: capabilityIdSchema, expiresAt: epochSeconds });
export const installationRevokeSchema = z.strictObject({ ...binding, nonce: nonceSchema });
export const installationRevokedSchema = z.strictObject({ status: z.literal("revoked") });

const firstKinds = ["reminder_due", "comment_reply", "mention"] as const;
export const pushAlertKindSchema = z.enum([...firstKinds, "assigned", "watched"]);
/** The kinds that a peer takes with which this version was negotiated. A relay of version 1 refuses the later ones. */
export const pushKindsOf = (version: number): readonly PushAlertKind[] => (version < 2 ? firstKinds : pushAlertKindSchema.options);
/** Server deadline for the relay to hand the alert to APNs. It never goes to Apple. */
export const sendRequestSchema = z.strictObject({
  capabilityId: capabilityIdSchema,
  idempotencyKey: idempotencyKeySchema,
  kind: pushAlertKindSchema,
  expiresAt: epochSeconds,
});
export const senderProofSchema = z.strictObject({ instanceHandle: instanceHandleSchema, signature: signatureSchema });
export const feedbackRequestSchema = z.strictObject({ capabilityId: capabilityIdSchema, validUntil: epochSeconds });

const retryAfterSeconds = z.int().min(1).max(3_600);
const terminalStatuses = ["capability_unknown", "capability_expired", "capability_revoked", "token_invalid"] as const;
/** Every rejection carries the relay clock, so a caller can see its own skew. */
const rejection = <const T extends readonly [string, ...string[]]>(statuses: T) => z.strictObject({ status: z.enum(statuses), relayTime: epochSeconds });
const rateLimited = z.strictObject({ status: z.literal("rate_limited"), retryAfterSeconds, relayTime: epochSeconds });

export const sendResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["accepted", "deduplicated"]), eventHandle: eventHandleSchema }),
  rejection(["payload_rejected", "idempotency_conflict", "time_out_of_window", ...terminalStatuses]),
  rateLimited,
]);
export const feedbackResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("active") }),
  rejection(["payload_rejected", "time_out_of_window", ...terminalStatuses]),
  rateLimited,
]);
export const enrollmentErrorSchema = z.discriminatedUnion("status", [
  rejection([
    "enrollment_rejected",
    "attempt_spent",
    "route_unavailable",
    "installation_limit",
    "capability_mismatch",
    "nonce_invalid",
    "payload_rejected",
    "time_out_of_window",
  ]),
  rateLimited,
]);

export type ApnsRoute = z.infer<typeof apnsRouteSchema>;
export type ApnsTarget = z.infer<typeof apnsTargetSchema>;
export type NonceIssued = z.infer<typeof nonceIssuedSchema>;
export type RegistrationIntent = z.infer<typeof registrationIntentSchema>;
export type RegistrationCommit = z.infer<typeof registrationCommitSchema>;
export type EnrollmentStart = z.infer<typeof enrollmentStartSchema>;
export type EnrollmentProof = z.infer<typeof enrollmentProofSchema>;
export type EnrollmentRedeem = z.infer<typeof enrollmentRedeemSchema>;
export type CapabilityReceipt = z.infer<typeof capabilityReceiptSchema>;
export type InstallationRevoke = z.infer<typeof installationRevokeSchema>;
export type PushAlertKind = z.infer<typeof pushAlertKindSchema>;
export type SendRequest = z.infer<typeof sendRequestSchema>;
export type SenderProof = z.infer<typeof senderProofSchema>;
export type FeedbackRequest = z.infer<typeof feedbackRequestSchema>;
export type SendResponse = z.infer<typeof sendResponseSchema>;
export type FeedbackResponse = z.infer<typeof feedbackResponseSchema>;
export type EnrollmentError = z.infer<typeof enrollmentErrorSchema>;
