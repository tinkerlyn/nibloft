import { GROUP_WORKSPACE_ROLES, WORKSPACE_ROLES, t, type WorkspaceRole } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { DbLike } from "../../../db/index.js";
import { HttpError, parseBody } from "../../../http.js";
import { recheckMobileAccess } from "../../access.js";
import { assertMobileGeneration } from "../../changes/assert-generation.js";
import { catalogCommandWrites } from "../../changes/writes.js";
import { assertOnlineWriteWindow, onlineWriteKey } from "../../commands/online-keys.js";
import { enforceOnlineReceiptQuota, sealedOnlineReceipt, type OnlineReceiptQuota } from "../../commands/sealed-receipts.js";

const expectedMemberRole = z.object({ expectedRole: z.enum(WORKSPACE_ROLES).nullable().optional() });
const expectedGroupRole = z.object({ expectedRole: z.enum(GROUP_WORKSPACE_ROLES).nullable().optional() });

export function expectSpaceRole(req: FastifyRequest, currentRole: WorkspaceRole | undefined, target: "member" | "group") {
  if (!req.mobilePrincipal) return;
  const { expectedRole } = parseBody(target === "member" ? expectedMemberRole : expectedGroupRole, req.body ?? {});
  if (expectedRole !== undefined && expectedRole !== (currentRole ?? null)) {
    throw new HttpError(409, "sharing_role_conflict", t("error.sharingRoleConflict"), { currentRole: currentRole ?? null });
  }
}

type Outcome<T> = { result: T } | { refusal: { status: number; code: string; message: string; data?: Record<string, unknown> } };

/** Account-scoped replay can acknowledge a deletion or leave after the original space grant has disappeared. */
export function spaceAdminWrite<T extends object>(
  req: FastifyRequest,
  reply: FastifyReply,
  write: (tx: DbLike) => T,
  onReplay?: (tx: DbLike, result: T) => T,
): T {
  const { db } = req.server;
  if (!req.mobilePrincipal) return db.transaction(write, { behavior: "immediate" });
  const { id, issuedAt, incarnation } = onlineWriteKey(req);
  const { payloadHash, encode, decode } = sealedOnlineReceipt<Outcome<T>>(req, "space-admin");
  const commit = () => db.transaction(
    (tx): Outcome<T> => {
      recheckMobileAccess(tx, req);
      const { user, sessionId } = req.mobilePrincipal!;
      assertMobileGeneration(tx, incarnation);
      const now = Date.now();
      assertOnlineWriteWindow(tx, issuedAt, now);
      const prior = tx.get<{ payloadHash: string; outcome: string }>(sql`
      SELECT payload_hash AS payloadHash, outcome FROM mobile_space_admin_receipts
      WHERE user_id = ${user.id} AND incarnation = ${incarnation} AND receipt_id = ${id}
    `);
      if (prior) {
        req.spaceAdminReplay = true;
        const saved = decode(prior);
        if (onReplay && "result" in saved) return { result: onReplay(tx, saved.result) };
        return saved;
      }
      const quota = tx.get<OnlineReceiptQuota>(sql`
      SELECT count(*) AS accountCount, min(issued_at) AS accountOldest,
        count(*) FILTER (WHERE session_id = ${sessionId}) AS sessionCount,
        min(issued_at) FILTER (WHERE session_id = ${sessionId}) AS sessionOldest
      FROM mobile_space_admin_receipts WHERE user_id = ${user.id}
    `)!;
      enforceOnlineReceiptQuota(reply, now, quota);

      let result: Outcome<T>;
      try {
        result = { result: tx.transaction(write) };
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
        result = { refusal: { status: error.statusCode, code: error.code, message: error.message, data: error.data } };
      }
      tx.run(sql`
      INSERT INTO mobile_space_admin_receipts (user_id, session_id, incarnation, receipt_id, payload_hash, issued_at, outcome)
      VALUES (${user.id}, ${sessionId}, ${incarnation}, ${id}, ${payloadHash}, ${issuedAt}, ${encode(result)})
    `);
      return result;
    },
    { behavior: "immediate" },
  );
  const outcome = catalogCommandWrites(db).record(req.mobilePrincipal.user.id, commit);
  if ("result" in outcome) return outcome.result;
  const { status, code, message, data } = outcome.refusal;
  throw new HttpError(status, code, message, data);
}
