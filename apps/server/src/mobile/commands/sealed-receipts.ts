import { createHmac } from "node:crypto";
import { MOBILE_COMMAND_RETENTION_MS, t } from "@nibloft/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { decryptSecret, encryptSecret, isEncrypted, secretKey } from "../../secrets.js";
import { expiredOnlineWrite } from "./online-keys.js";

export const MAX_ONLINE_RECEIPTS_PER_ACCOUNT = 4096;
export const MAX_ONLINE_RECEIPTS_PER_SESSION = 1024;

export function sealedOnlineReceipt<T>(req: FastifyRequest, purpose: string, body: unknown = req.body ?? null) {
  const { appSecret } = req.server.config;
  const key = secretKey(appSecret, `mobile-${purpose}-receipt`);
  let payloadHash: string;
  try {
    const hash = canonicalPayloadHash({ method: req.method, route: req.routeOptions.url, params: req.params, query: req.query, body });
    payloadHash = createHmac("sha256", secretKey(appSecret, `mobile-${purpose}-request`))
      .update(hash)
      .digest("hex");
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  }

  return {
    payloadHash,
    encode: (outcome: T) => encryptSecret(key, JSON.stringify({ payloadHash, outcome })),
    decode(previous: { payloadHash: string; outcome: unknown }): T {
      const ciphertext = previous.outcome;
      const decoded = typeof ciphertext === "string" && isEncrypted(ciphertext) ? decryptSecret(key, ciphertext) : null;
      if (decoded === null) throw expiredOnlineWrite();
      const stored = JSON.parse(decoded) as { payloadHash: string; outcome: T };
      if (stored.payloadHash !== previous.payloadHash) throw expiredOnlineWrite();
      if (previous.payloadHash !== payloadHash) throw new HttpError(409, "idempotency_key_reused", t("error.creationKeyReused"));
      return stored.outcome;
    },
  };
}

export type OnlineReceiptQuota = {
  accountCount: number;
  accountOldest: number | null;
  sessionCount: number;
  sessionOldest: number | null;
};

export function enforceOnlineReceiptQuota(reply: FastifyReply, now: number, quota: OnlineReceiptQuota) {
  const oldest = Math.max(
    quota.accountCount >= MAX_ONLINE_RECEIPTS_PER_ACCOUNT ? quota.accountOldest! : 0,
    quota.sessionCount >= MAX_ONLINE_RECEIPTS_PER_SESSION ? quota.sessionOldest! : 0,
  );
  if (oldest) {
    reply.header("retry-after", Math.max(1, Math.ceil((oldest + MOBILE_COMMAND_RETENTION_MS - now) / 1000)));
    throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
  }
}
