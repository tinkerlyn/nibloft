import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  MAX_PUSH_BODY_BYTES,
  PUSH_INSTANCE_HEADER,
  PUSH_SIGNATURE_HEADER,
  capabilityReceiptSchema,
  enrollmentErrorSchema,
  feedbackResponseSchema,
  installationRevokedSchema,
  nonceIssuedSchema,
  parsePushBody,
  pushSigningBytes,
  pushVersionRangeSchema,
  sendResponseSchema,
  type PushCrypto,
  type PushSigningInput,
} from "@nibloft/mobile-push-contract";
import { z } from "zod";

export const opaque = (bytes: number) => randomBytes(bytes).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const ed25519Spki = Buffer.from("302a300506032b6570032100", "hex");
export const pushCrypto: PushCrypto = {
  ed25519Verify: (key, message, signature) =>
    verify(null, message, createPublicKey({ key: Buffer.concat([ed25519Spki, key]), format: "der", type: "spki" }), signature),
  hmacSha256: (key, message) => createHmac("sha256", key).update(message).digest(),
};

export async function loadPushSigner(dataDir: string, issuer: string, instanceId: string) {
  const file = path.join(dataDir, `.mobile-push-${digest(JSON.stringify([issuer, instanceId]))}.pem`);
  let pem: Buffer;
  try {
    pem = await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const { privateKey } = generateKeyPairSync("ed25519");
    const temporary = `${file}.${opaque(8)}.part`;
    await fs.mkdir(dataDir, { recursive: true });
    try {
      await fs.writeFile(temporary, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
      // Publish a complete key without replacing a key created by another startup.
      await fs.link(temporary, file).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "EEXIST") throw err;
      });
    } finally {
      await fs.rm(temporary, { force: true });
    }
    pem = await fs.readFile(file);
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid mobile push sender key");
  const instanceHandle = createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
  return {
    instanceHandle,
    headers: (input: PushSigningInput) => ({
      [PUSH_INSTANCE_HEADER]: instanceHandle,
      [PUSH_SIGNATURE_HEADER]: sign(null, pushSigningBytes(input), key).toString("base64url"),
    }),
  };
}

export const relaySchemas = {
  "/discovery": pushVersionRangeSchema,
  "/v1/nonce": z.union([nonceIssuedSchema, enrollmentErrorSchema]),
  "/v1/enrollment/redeem": z.union([capabilityReceiptSchema, enrollmentErrorSchema]),
  "/v1/send": sendResponseSchema,
  "/v1/feedback": feedbackResponseSchema,
  "/v1/installation/revoke/sender": z.union([installationRevokedSchema, enrollmentErrorSchema]),
} as const;

export type RelayPath = keyof typeof relaySchemas;
export type RelayTransport = (
  path: RelayPath,
  request: { body?: string; headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; body: string }>;

export function relayTransport(origin: string): RelayTransport {
  return async (route, { body, headers, signal }) => {
    const response = await fetch(new URL(route, origin), {
      method: body === undefined ? "GET" : "POST",
      body,
      headers,
      signal,
      redirect: "error",
      cache: "no-store",
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_PUSH_BODY_BYTES) {
            void reader.cancel().catch(() => {});
            return { status: response.status, body: "" };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    return { status: response.status, body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)) };
  };
}

const responseStatuses: Partial<Record<string, number>> = {
  active: 200,
  deduplicated: 200,
  revoked: 200,
  accepted: 202,
  payload_rejected: 400,
  time_out_of_window: 400,
  capability_unknown: 404,
  capability_expired: 410,
  capability_revoked: 410,
  token_invalid: 410,
  rate_limited: 429,
};

type RelayOutput<P extends RelayPath> = z.output<(typeof relaySchemas)[P]>;
export function createRelayClient(transport: RelayTransport) {
  return async <P extends RelayPath>(path: P, body?: object, signed?: Record<string, string>): Promise<RelayOutput<P> | undefined> => {
    const signal = AbortSignal.timeout(3_000);
    try {
      const result = await transport(path, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...signed },
        signal,
      });
      if (result.status >= 500 || (result.status >= 300 && result.status < 400)) return undefined;
      const parsed = parsePushBody(relaySchemas[path], result.body);
      if (!parsed.success) return undefined;
      const answer = parsed.data as RelayOutput<P>;
      const status = "status" in answer ? answer.status : null;
      const expected = status === null ? 200 : (responseStatuses[status] ?? 409);
      return result.status === expected ? answer : undefined;
    } catch {
      return undefined;
    }
  };
}
