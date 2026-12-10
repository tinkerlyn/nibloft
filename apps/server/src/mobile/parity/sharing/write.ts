import { t } from "@nibloft/shared";
import type { RateLimitOptions } from "@fastify/rate-limit";
import type { FastifyRequest } from "fastify";
import { audit } from "../../../audit.js";
import type { DbLike } from "../../../db/index.js";
import { HttpError } from "../../../http.js";
import { requestLocale, withLocale } from "../../../i18n.js";
import { recheckMobileAccess } from "../../access.js";

export function sharingWrite<T>(req: FastifyRequest, write: (db: DbLike) => T): T {
  const { db } = req.server;
  if (!req.mobilePrincipal) return write(db);
  return db.transaction(
    (tx) => {
      recheckMobileAccess(tx, req);
      return write(tx);
    },
    { behavior: "immediate" },
  );
}

export function sharingAudit(db: DbLike, req: FastifyRequest, entry: Parameters<typeof audit>[2]) {
  audit(db, req, entry, { atomic: !!req.mobilePrincipal });
}

export const guestInvitationLimit: RateLimitOptions = {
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
