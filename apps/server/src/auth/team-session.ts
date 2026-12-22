import type { FastifyRequest } from "fastify";
import type { DbLike } from "../db/index.js";
import { notFound, requireUser, unauthorized } from "../http.js";
import { recheckMobileAccess } from "../mobile/access.js";
import { browserApproval } from "./browser-approval.js";
import { browserSessionCredential, SESSION_COOKIE } from "./sessions.js";
import { hashToken } from "./tokens.js";

/** Recheck the signing-in credential inside the team read or write transaction. */
export function requireTeamSession(db: DbLike, req: FastifyRequest) {
  if (req.mobilePrincipal) {
    recheckMobileAccess(db, req);
    return requireUser(req);
  }
  const admitted = requireUser(req);
  const cookie = req.cookies[SESSION_COOKIE];
  if (!cookie || req.headers.authorization || req.tokenScope) throw unauthorized();
  const session = browserSessionCredential(db, hashToken(cookie));
  if (
    !session ||
    session.user.id !== admitted.id ||
    !browserApproval(req, session, Date.now(), {
      localExpiresAt: session.expiresAt.getTime(),
      ssoHours: (sso) => sso.sessionHours,
    })
  )
    throw unauthorized();
  if (session.user.role === "guest") throw notFound();
  return session.user;
}
