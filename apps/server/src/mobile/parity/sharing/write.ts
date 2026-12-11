import { createHmac } from "node:crypto";
import { MOBILE_COMMAND_RETENTION_MS, mobileSharingExpectedRoleSchema, t, type MobileSharingConflict, type PageRole } from "@nibloft/shared";
import type { RateLimitOptions } from "@fastify/rate-limit";
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { audit } from "../../../audit.js";
import type { DbLike } from "../../../db/index.js";
import { HttpError, parseBody } from "../../../http.js";
import { requestLocale, withLocale } from "../../../i18n.js";
import { canonicalPayloadHash } from "../../../page-creation.js";
import { requirePageRole } from "../../../permissions.js";
import { decryptSecret, encryptSecret, isEncrypted, secretKey } from "../../../secrets.js";
import { recheckMobileAccess } from "../../access.js";
import { assertMobileGeneration } from "../../changes/assert-generation.js";
import { assertOnlineWriteWindow, expiredOnlineWrite, onlineWriteKey } from "../../commands/online-keys.js";
import { commandReceipts } from "../../commands/store.js";

export const MAX_SHARING_RECEIPTS_PER_ACCOUNT = 4096;
export const MAX_SHARING_RECEIPTS_PER_SESSION = 1024;

class SharingRoleConflict extends HttpError {
  constructor(readonly currentRole: PageRole | null) {
    const error: MobileSharingConflict["error"] = "sharing_role_conflict";
    super(409, error, t("error.sharingRoleConflict"), { currentRole });
  }
}

export function expectSharingRole(req: FastifyRequest, readCurrent: () => PageRole | undefined) {
  if (!req.mobilePrincipal) return;
  const { expectedRole } = parseBody(mobileSharingExpectedRoleSchema, req.body ?? {});
  if (expectedRole === undefined) return;
  const currentRole = readCurrent() ?? null;
  if (expectedRole !== currentRole) throw new SharingRoleConflict(currentRole);
}

type Outcome<T> = { result: T } | { currentRole: PageRole | null };
type StoredOutcome<T> = { payloadHash: string; outcome: Outcome<T> };
type WriteTarget = { pageId: string; minimum?: "full" | "editor"; check?: (tx: DbLike) => void };
type SharingPage = { id: string; title: string };
const pendingMailByDb = new WeakMap<DbLike, Map<string, Promise<unknown>>>();

export function sharingReceipt<T extends object>(req: FastifyRequest, reply: FastifyReply, target: WriteTarget) {
  const principal = req.mobilePrincipal;
  if (!principal) return;
  const { id, issuedAt, incarnation } = onlineWriteKey(req);
  const actor = { userId: principal.user.id, sessionId: principal.sessionId, incarnation };
  const receiptId = `sharing:${id}`;
  const { db, config } = req.server;
  const key = secretKey(config.appSecret, "mobile-sharing-receipt");
  let payloadHash: string;
  try {
    const hash = canonicalPayloadHash({ method: req.method, route: req.routeOptions.url, params: req.params, query: req.query, body: req.body ?? null });
    payloadHash = createHmac("sha256", secretKey(config.appSecret, "mobile-sharing-request")).update(hash).digest("hex");
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  }

  // Authenticate the stored request fingerprint along with the reply.
  const encode = (outcome: Outcome<T>) => encryptSecret(key, JSON.stringify({ payloadHash, outcome } satisfies StoredOutcome<T>));
  const resultOf = (outcome: Outcome<T>) => {
    if ("currentRole" in outcome) throw new SharingRoleConflict(outcome.currentRole);
    return outcome.result;
  };

  function read(tx: DbLike, now: number) {
    recheckMobileAccess(tx, req);
    assertMobileGeneration(tx, incarnation);
    assertOnlineWriteWindow(tx, issuedAt, now);
    const { page } = requirePageRole(tx, actor.userId, target.pageId, target.minimum ?? "full");
    target.check?.(tx);
    const previous = commandReceipts(tx, actor).read(receiptId);
    if (!previous) return { page };
    const ciphertext: unknown = JSON.parse(previous.outcome);
    const decoded = typeof ciphertext === "string" && isEncrypted(ciphertext) ? decryptSecret(key, ciphertext) : null;
    if (decoded === null) throw expiredOnlineWrite();
    const stored = JSON.parse(decoded) as StoredOutcome<T>;
    if (stored.payloadHash !== previous.payloadHash) throw expiredOnlineWrite();
    if (previous.payloadHash !== payloadHash) throw new HttpError(409, "idempotency_key_reused", t("error.creationKeyReused"));
    return { page, outcome: stored.outcome };
  }

  function replay() {
    const { outcome } = db.transaction((tx) => read(tx, Date.now()), { behavior: "immediate" });
    return outcome && resultOf(outcome);
  }

  function apply(write: (tx: DbLike, page: SharingPage) => T) {
    const { outcome, replayed } = db.transaction(
      (tx) => {
        const now = Date.now();
        const { page, outcome: previous } = read(tx, now);
        if (previous) return { outcome: previous, replayed: true };
        const quota = tx.get<{ accountCount: number; accountOldest: number | null; sessionCount: number; sessionOldest: number | null }>(sql`
          SELECT count(*) AS accountCount, min(issued_at) AS accountOldest,
            count(*) FILTER (WHERE session_id = ${actor.sessionId}) AS sessionCount,
            min(issued_at) FILTER (WHERE session_id = ${actor.sessionId}) AS sessionOldest
          FROM mobile_command_receipts
          WHERE user_id = ${actor.userId} AND command_id GLOB 'sharing:*'
        `)!;
        const oldestBlockingReceipt = Math.max(
          quota.accountCount >= MAX_SHARING_RECEIPTS_PER_ACCOUNT ? quota.accountOldest! : 0,
          quota.sessionCount >= MAX_SHARING_RECEIPTS_PER_SESSION ? quota.sessionOldest! : 0,
        );
        if (oldestBlockingReceipt) {
          reply.header("retry-after", Math.max(1, Math.ceil((oldestBlockingReceipt + MOBILE_COMMAND_RETENTION_MS - now) / 1000)));
          throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
        }
        let outcome: Outcome<T>;
        try {
          outcome = { result: write(tx, page) };
        } catch (error) {
          // The expected-role check runs before the first side effect.
          if (!(error instanceof SharingRoleConflict)) throw error;
          outcome = { currentRole: error.currentRole };
        }
        commandReceipts(tx, actor).insert(receiptId, issuedAt, payloadHash, encode(outcome));
        return { outcome, replayed: false };
      },
      { behavior: "immediate" },
    );
    return { result: resultOf(outcome), replayed };
  }

  async function afterMail(write: (tx: DbLike) => T, send: (result: T) => Promise<T>): Promise<T> {
    const { result, replayed } = apply(write);
    let pending = pendingMailByDb.get(db);
    if (!pending) pendingMailByDb.set(db, (pending = new Map()));
    const mailKey = JSON.stringify([actor.userId, actor.sessionId, incarnation, receiptId]);
    if (replayed) {
      const delivery = pending.get(mailKey);
      if (!delivery) return result;
      await delivery;
      return replay() ?? result;
    }

    // The committed receipt is authoritative even if the server stops during delivery.
    // Only the request that inserted it can attempt mail.
    const delivery = send(result).then((final) => {
      if (final !== result) {
        db.transaction(
          (tx) => {
            const store = commandReceipts(tx, actor);
            // Account or session deletion and retention may have removed it during delivery.
            if (store.read(receiptId)) store.save(receiptId, issuedAt, payloadHash, encode({ result: final }));
          },
          { behavior: "immediate" },
        );
      }
      return final;
    });
    pending.set(mailKey, delivery);
    try {
      return await delivery;
    } finally {
      pending.delete(mailKey);
    }
  }

  return { apply, replay, afterMail };
}

export function sharingWrite<T extends object>(req: FastifyRequest, reply: FastifyReply, target: WriteTarget, write: (db: DbLike) => T): T {
  const { db } = req.server;
  const receipt = sharingReceipt<T>(req, reply, target);
  return receipt ? receipt.apply(write).result : write(db);
}

export function sharingAudit(db: DbLike, req: FastifyRequest, entry: Parameters<typeof audit>[2]) {
  audit(db, req, entry, { atomic: !!req.mobilePrincipal });
}

export const sharingLookupAndInviteLimit: RateLimitOptions = {
  max: 20,
  timeWindow: "1 minute",
  errorResponseBuilder(req, context) {
    if (req.mobilePrincipal)
      return new HttpError(
        429,
        "too_many_requests",
        withLocale(requestLocale(req), () => t("error.tooManyRequests")),
      );
    return Object.assign(new Error(`Rate limit exceeded, retry in ${context.after}`), { statusCode: context.statusCode });
  },
};
