import { mobileDeviceDetailsInput, mobileIssuerSchema, t, type PublicUser, type SetupInput } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { hashPassword, verifyPassword } from "../../../auth/password.js";
import { hashToken } from "../../../auth/tokens.js";
import type { Config } from "../../../config.js";
import type { DbLike } from "../../../db/index.js";
import { alreadySetup, createFirstAdministrator, deviceNeedsSetup, expireBootstrapReply } from "../../../first-run.js";
import { HttpError, notFound, parseBody } from "../../../http.js";
import { toPublicUser } from "../../../users.js";
import { commandTime } from "../../commands/revisions.js";
import { expiredOnlineWrite, onlineIdempotencyKey } from "../../commands/online-keys.js";
import { sealedOnlineReceipt } from "../../commands/sealed-receipts.js";
import { mobileClient } from "../../sessions/client.js";
import { CODE_MS, issueDeviceSession, localDeviceApproval } from "../../sessions/grants.js";
import { deviceCredential } from "../../sessions/store.js";

export function deviceBootstrapAvailable(config: Config) {
  return config.mobileBootstrap !== false && mobileIssuerSchema.safeParse(config.appUrl).success && mobileClient(config).redirectUris.length > 0;
}

const bootstrapHeaders = z.object({
  "idempotency-key": onlineIdempotencyKey,
  "x-nibloft-setup-proof": z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
});
const bootstrapInput = z.object({ device: mobileDeviceDetailsInput });
type BootstrapResponse = { user: PublicUser } & ReturnType<typeof issueDeviceSession>["response"];
type SetupReceipt = { incarnation: string; payloadHash: string; outcome: string };

export async function bootstrapDevice(req: FastifyRequest, input: SetupInput): Promise<BootstrapResponse> {
  const { db, config } = req.server;
  if (!deviceBootstrapAvailable(config)) throw notFound();
  const { "idempotency-key": receiptId, "x-nibloft-setup-proof": proof } = parseBody(bootstrapHeaders, req.headers);
  const { device } = parseBody(bootstrapInput, req.body);
  const proofHash = hashToken(proof);
  const issuedAt = commandTime(receiptId);
  const { password, ...receiptBody } = req.body as SetupInput & { device: unknown };
  const { payloadHash, encode, decode } = sealedOnlineReceipt<BootstrapResponse>(req, "bootstrap", receiptBody);

  const incarnationOf = (tx: DbLike) => tx.get<{ incarnation: string }>(sql`SELECT incarnation FROM sync_instance WHERE id = 1`)!.incarnation;
  function replay(tx: DbLike, now: number) {
    expireBootstrapReply(tx, now);
    const prior = tx.get<SetupReceipt>(sql`
      SELECT incarnation, payload_hash AS payloadHash, outcome
      FROM mobile_first_run WHERE id = 1 AND receipt_id = ${receiptId} AND proof_hash = ${proofHash}
    `);
    if (!prior || prior.incarnation !== incarnationOf(tx)) return;
    const result = decode(prior);
    const credential = deviceCredential(tx, result.access_token, now);
    if (credential.error || credential.principal.user.role !== "admin" || credential.principal.user.totpSecret) {
      return;
    }
    return { result, passwordHash: credential.principal.user.passwordHash };
  }

  const readReplay = () => db.transaction((tx) => replay(tx, Date.now()), { behavior: "immediate" });
  async function finishReplay(previous: ReturnType<typeof replay>) {
    if (!previous) throw alreadySetup();
    // Use the account's password verifier outside SQLite, then recheck the session and expiry before releasing credentials.
    const matches = await verifyPassword(previous.passwordHash, password);
    const current = readReplay();
    if (!current || previous.passwordHash !== current.passwordHash) throw alreadySetup();
    if (!matches) throw new HttpError(409, "idempotency_key_reused", t("error.creationKeyReused"));
    return current.result;
  }

  if (!deviceNeedsSetup(db)) return finishReplay(readReplay());
  if (Math.abs(Date.now() - issuedAt) >= CODE_MS) throw expiredOnlineWrite();
  const passwordHash = await hashPassword(input.password);
  const committed = db.transaction(
    (tx) => {
      const now = Date.now();
      if (!deviceNeedsSetup(tx)) return { previous: replay(tx, now) };
      if (Math.abs(now - issuedAt) >= CODE_MS) throw expiredOnlineWrite();
      const incarnation = incarnationOf(tx);
      const user = createFirstAdministrator(tx, req, input, passwordHash, true);
      const { response, notice } = issueDeviceSession(tx, req, user, device, localDeviceApproval(now), now);
      const result = { user: toPublicUser(user), ...response };
      tx.run(sql`
      UPDATE mobile_first_run SET receipt_id = ${receiptId}, proof_hash = ${proofHash}, incarnation = ${incarnation},
        expires_at = ${now + CODE_MS}, payload_hash = ${payloadHash}, outcome = ${encode(result)}
      WHERE id = 1
    `);
      return { result, notice };
    },
    { behavior: "immediate" },
  );
  if ("previous" in committed) return finishReplay(committed.previous);
  req.server.mailer.deviceNoticeLater(committed.notice);
  return committed.result;
}
