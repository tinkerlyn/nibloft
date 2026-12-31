import { MOBILE_COMMAND_FUTURE_MS, t, type MobileAssetFinalized, type MobileCommentFileFinalized, type MobileFileCellFinalized } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { recheckMobileAccess } from "../access.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";
import { commandTime, type Actor } from "../commands/revisions.js";
import { advanceCommandRetention } from "../commands/store.js";

export function assetActor(db: DbLike, req: FastifyRequest, incarnation: string): Actor {
  recheckMobileAccess(db, req);
  assertMobileGeneration(db, incarnation);
  const { user, sessionId } = req.mobilePrincipal!;
  return { userId: user.id, sessionId, incarnation };
}

type SavedError = { status: number; code: string; message: string; data?: Record<string, unknown> };

export function savedError(error: HttpError): SavedError {
  return { status: error.statusCode, code: error.code, message: error.message, data: error.data };
}

export function asHttpError(error: SavedError) {
  return new HttpError(error.status, error.code, error.message, error.data);
}

function receiptKey(actor: Actor, requestId: string) {
  const { userId, sessionId, incarnation } = actor;
  return sql`user_id = ${userId} AND session_id = ${sessionId} AND incarnation = ${incarnation} AND command_id = ${`assets:${requestId}`}`;
}

export function completeAssetStart(db: DbLike, actor: Actor, requestId: string, result: MobileAssetFinalized | MobileFileCellFinalized | MobileCommentFileFinalized) {
  const outcome = JSON.stringify({ value: { status: "complete", result } });
  db.run(sql`UPDATE mobile_command_receipts SET outcome = ${outcome} WHERE ${receiptKey(actor, requestId)}`);
}

/** Store asset outcomes in the S06 receipt table and use its retention rules. */
export function assetReceipt<T>(db: DbLike, actor: Actor, operation: string, input: { requestId: string }, now: number) {
  const { userId, sessionId, incarnation } = actor;
  const id = `assets:${input.requestId}`;
  const issuedAt = commandTime(input.requestId);
  const hash = canonicalPayloadHash([operation, input]);
  const cutoff = advanceCommandRetention(db, now);
  if (issuedAt <= cutoff) throw new HttpError(409, "asset_request_expired", t("error.invalidInput"));
  const previous = db.get<{ payloadHash: string; outcome: string }>(sql`
    SELECT payload_hash AS payloadHash, outcome FROM mobile_command_receipts
    WHERE ${receiptKey(actor, input.requestId)}
  `);
  if (previous && previous.payloadHash !== hash) throw new HttpError(409, "id_reused", t("error.creationKeyReused"));
  if (!previous && issuedAt > now + MOBILE_COMMAND_FUTURE_MS) throw new HttpError(400, "clock_skew", t("error.invalidInput"));
  return {
    result: previous ? (JSON.parse(previous.outcome) as { value: T } | { error: SavedError }) : undefined,
    save: (outcome: { value: T } | { error: SavedError }) => {
      db.run(sql`
        INSERT INTO mobile_command_receipts (user_id, session_id, incarnation, command_id, payload_hash, issued_at, outcome)
        VALUES (${userId}, ${sessionId}, ${incarnation}, ${id}, ${hash}, ${issuedAt}, ${JSON.stringify(outcome)})
      `);
      return outcome;
    },
  };
}
