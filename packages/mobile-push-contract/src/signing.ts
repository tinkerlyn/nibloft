import { z } from "zod";
import { bytesEqual, concatBytes, fromBase64url, toBase64url, utf8 } from "./bytes.js";
import { classifyEd25519Signature, isValidEd25519PublicKey } from "./ed25519.js";
import { NONCE_TTL_SECONDS, NONCE_WINDOW_SECONDS, PUSH_CONTRACT_VERSION } from "./limits.js";
import {
  apnsTargetSchema,
  challengeSecretSchema,
  enrollmentProofSchema,
  enrollmentRedeemSchema,
  enrollmentStartSchema,
  feedbackRequestSchema,
  idempotencyKeySchema,
  installationIdSchema,
  installationRevokeSchema,
  instanceHandleSchema,
  nonceSchema,
  registrationCommitSchema,
  sendRequestSchema,
  type NonceIssued,
} from "./wire.js";

/**
 * Platform primitives. Node supplies `crypto.verify(null, …)` and `createHmac("sha256", …)`; the app supplies
 * CryptoKit `Curve25519.Signing.PublicKey.isValidSignature` and `HMAC<SHA256>` through a native module.
 * The package calls `ed25519Verify` only after its own key and signature rules pass.
 */
export type PushCrypto = {
  /** RFC 8032 PureEdDSA verification over a raw 32-byte key and a raw 64-byte signature. */
  ed25519Verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
  hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array;
};

type Field = { kind: "bytes"; value: string } | { kind: "text"; value: string } | { kind: "uint"; value: number } | { kind: "absent" };

const bytes = (value: string): Field => ({ kind: "bytes", value });
const text = (value: string): Field => ({ kind: "text", value });
const uint = (value: number): Field => ({ kind: "uint", value });

function fieldBytes(field: Field): Uint8Array {
  switch (field.kind) {
    case "bytes":
      return fromBase64url(field.value);
    case "text":
      return utf8(field.value);
    case "absent":
      return new Uint8Array(0);
    case "uint": {
      if (!Number.isSafeInteger(field.value) || field.value < 0) throw new RangeError("Expected an unsigned safe integer");
      const out = new Uint8Array(8);
      let rest = field.value;
      for (let i = 7; i >= 0; i--) {
        out[i] = rest % 256;
        rest = Math.floor(rest / 256);
      }
      return out;
    }
  }
}

/**
 * The one canonical encoding for every signed or MAC'd message: the domain string, then each field, each as a
 * two-byte big-endian length followed by exactly that many bytes. Every field count is fixed per domain, so two
 * different field lists never give the same bytes.
 */
function encode(domain: string, fields: readonly Field[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const value of [utf8(`nibloft-push/${PUSH_CONTRACT_VERSION}/${domain}`), ...fields.map(fieldBytes)]) {
    if (value.length > 0xffff) throw new RangeError("Field too long");
    parts.push(Uint8Array.of(value.length >> 8, value.length & 255), value);
  }
  return concatBytes(parts);
}

const senderSigned = <T extends z.ZodObject>(schema: T) => schema.extend({ instanceHandle: instanceHandleSchema });

const signedSchemas = {
  "enrollment-start": enrollmentStartSchema,
  "enrollment-proof": enrollmentProofSchema,
  "registration-commit": registrationCommitSchema,
  "enrollment-redeem": senderSigned(enrollmentRedeemSchema),
  "app-revoke": installationRevokeSchema,
  "sender-revoke": installationRevokeSchema,
  send: senderSigned(sendRequestSchema),
  feedback: senderSigned(feedbackRequestSchema),
} as const;

export type PushSigningAction = keyof typeof signedSchemas;
export type PushSigningInput = {
  [A in PushSigningAction]: { action: A; body: z.input<(typeof signedSchemas)[A]> };
}[PushSigningAction];

/** Which key signs each action. */
export const PUSH_SIGNER: Record<PushSigningAction, "installation" | "instance"> = {
  "enrollment-start": "installation",
  "enrollment-proof": "installation",
  "registration-commit": "installation",
  "enrollment-redeem": "instance",
  "app-revoke": "installation",
  "sender-revoke": "instance",
  send: "instance",
  feedback: "instance",
};

/**
 * Canonical bytes for a signature. The body is parsed against the action's schema first, so a field outside its
 * grammar throws instead of producing bytes.
 */
export function pushSigningBytes(input: PushSigningInput): Uint8Array {
  const { action } = input;
  const schema = signedSchemas[action] as z.ZodType;
  const body = schema.parse(input.body) as Record<string, never>;
  const fields = signedFields(action, body);
  return encode(action, fields);
}

function signedFields(action: PushSigningAction, body: Record<string, any>): Field[] {
  switch (action) {
    case "enrollment-start":
      return [
        bytes(body.instanceHandle),
        bytes(body.installationId),
        bytes(body.nonce),
        text(body.target.environment),
        text(body.target.topic),
        bytes(body.target.deviceToken),
        body.replaces === null ? { kind: "absent" } : bytes(body.replaces),
      ];
    case "enrollment-proof":
      return [bytes(body.instanceHandle), bytes(body.installationId), bytes(body.nonce), bytes(body.receipt)];
    case "registration-commit":
      return [bytes(body.instanceHandle), bytes(body.installationId), text(body.instanceId), bytes(body.intentId), bytes(body.grant)];
    case "enrollment-redeem":
      return [bytes(body.instanceHandle), bytes(body.installationId), bytes(body.grant), uint(body.expiresAt)];
    case "app-revoke":
    case "sender-revoke":
      return [bytes(body.instanceHandle), bytes(body.installationId), bytes(body.nonce)];
    case "send":
      return [bytes(body.instanceHandle), bytes(body.capabilityId), bytes(body.idempotencyKey), text(body.kind), uint(body.expiresAt)];
    case "feedback":
      return [bytes(body.instanceHandle), bytes(body.capabilityId), uint(body.validUntil)];
  }
}

/**
 * Verify under the contract's strict rules: the key passes the point rule, the signature has S below the group
 * order and a valid R, and only then the RFC 8032 equation. With A and R both in the prime-order subgroup the
 * cofactored and cofactorless equations agree, so the platform verifier's choice cannot change the verdict.
 */
export function verifyPushSignature(crypto: PushCrypto, publicKey: string, message: Uint8Array, signature: string): boolean {
  try {
    const key = fromBase64url(publicKey);
    const raw = fromBase64url(signature);
    if (!isValidEd25519PublicKey(key) || classifyEd25519Signature(raw) !== "valid") return false;
    return crypto.ed25519Verify(key, message, raw) === true;
  } catch {
    return false;
  }
}

/** Verify a signed action with the key `PUSH_SIGNER` names. Never throws. */
export function verifyPushAction(crypto: PushCrypto, input: PushSigningInput, signature: string): boolean {
  let message: Uint8Array;
  try {
    message = pushSigningBytes(input);
  } catch {
    return false;
  }
  const body = input.body as { instanceHandle: string; installationId?: string };
  const key = PUSH_SIGNER[input.action] === "instance" ? body.instanceHandle : body.installationId;
  return typeof key === "string" && verifyPushSignature(crypto, key, message, signature);
}

// Not strict: the app and the relay pass their whole stored start, and only these fields are covered.
const receiptInputSchema = z.object({
  instanceHandle: instanceHandleSchema,
  installationId: installationIdSchema,
  nonce: nonceSchema,
  target: apnsTargetSchema,
});
export type EnrollmentReceiptInput = z.input<typeof receiptInputSchema>;

/** Bytes the receipt MAC covers: install key, APNs token, topic, environment, instance key and nonce. */
export function enrollmentReceiptBytes(input: EnrollmentReceiptInput): Uint8Array {
  const start = receiptInputSchema.parse(input);
  return encode("enrollment-receipt", [
    bytes(start.installationId),
    bytes(start.target.deviceToken),
    text(start.target.topic),
    text(start.target.environment),
    bytes(start.instanceHandle),
    bytes(start.nonce),
  ]);
}

/** HMAC-SHA-256 keyed by the 32-byte challenge secret. The app computes it from its own pending start. */
export function computeEnrollmentReceipt(crypto: PushCrypto, secret: string, start: EnrollmentReceiptInput): string {
  const key = fromBase64url(challengeSecretSchema.parse(secret));
  return toBase64url(crypto.hmacSha256(key, enrollmentReceiptBytes(start)));
}

/** Relay check of a receipt against the secret it sent. Comparison time depends only on the lengths. */
export function receiptMatches(crypto: PushCrypto, secret: string, start: EnrollmentReceiptInput, receipt: string): boolean {
  try {
    const expected = crypto.hmacSha256(fromBase64url(challengeSecretSchema.parse(secret)), enrollmentReceiptBytes(start));
    return expected.length === 32 && bytesEqual(expected, fromBase64url(receipt));
  } catch {
    return false;
  }
}

const collapseInputSchema = z.strictObject({
  instanceHandle: instanceHandleSchema,
  installationId: installationIdSchema,
  idempotencyKey: idempotencyKeySchema,
});
export type CollapseIdInput = z.input<typeof collapseInputSchema>;

export function collapseIdBytes(input: CollapseIdInput): Uint8Array {
  const value = collapseInputSchema.parse(input);
  return encode("collapse-id", [bytes(value.instanceHandle), bytes(value.installationId), bytes(value.idempotencyKey)]);
}

/**
 * `apns-collapse-id` for a send: HMAC-SHA-256 under a relay-only key of at least 32 bytes, as 43 base64url
 * characters. Retries of one event collapse into one banner, and no server-chosen byte reaches Apple.
 */
export function deriveCollapseId(crypto: PushCrypto, relayKey: Uint8Array, input: CollapseIdInput): string {
  if (relayKey.length < 32) throw new RangeError("The collapse key needs at least 32 bytes");
  const mac = crypto.hmacSha256(relayKey, collapseIdBytes(input));
  if (mac.length !== 32) throw new RangeError("Expected a 32-byte HMAC-SHA-256");
  return toBase64url(mac);
}

function nonceMac(crypto: PushCrypto, relayKey: Uint8Array, windowStart: number): Uint8Array {
  if (relayKey.length < 32) throw new RangeError("The nonce key needs at least 32 bytes");
  const mac = crypto.hmacSha256(relayKey, encode("nonce", [uint(windowStart)]));
  if (mac.length !== 32) throw new RangeError("Expected a 32-byte HMAC-SHA-256");
  return mac.subarray(0, 24);
}

/**
 * `GET /v1/nonce`. One nonce per 30-second window, the same for every caller: the window start as 8 big-endian
 * bytes, then the first 24 bytes of HMAC-SHA-256 under a relay-only key. The relay stores nothing to issue or
 * check it, and a cache may serve it until the window ends.
 */
export function relayNonceFor(crypto: PushCrypto, relayKey: Uint8Array, now: number): NonceIssued {
  const windowStart = now - (now % NONCE_WINDOW_SECONDS);
  const bytes = concatBytes([fieldBytes(uint(windowStart)), nonceMac(crypto, relayKey, windowStart)]);
  return { nonce: toBase64url(bytes), expiresAt: windowStart + NONCE_TTL_SECONDS, relayTime: now };
}

/** The relay's check of a nonce in a signed request: its own, from a window that started no more than 120 s ago. */
export function verifyRelayNonce(crypto: PushCrypto, relayKey: Uint8Array, nonce: string, now: number): { expiresAt: number } | undefined {
  try {
    const bytes = fromBase64url(nonce);
    if (bytes.length !== 32) return undefined;
    let windowStart = 0;
    for (let i = 0; i < 8; i++) windowStart = windowStart * 256 + bytes[i];
    const expiresAt = windowStart + NONCE_TTL_SECONDS;
    if (windowStart % NONCE_WINDOW_SECONDS !== 0 || windowStart > now || now >= expiresAt) return undefined;
    return bytesEqual(bytes.subarray(8), nonceMac(crypto, relayKey, windowStart)) ? { expiresAt } : undefined;
  } catch {
    return undefined;
  }
}
