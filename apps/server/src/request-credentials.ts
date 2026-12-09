import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { t } from "@nibloft/shared";
import { findTokenCredential, tokenRefusal, withoutTokenScope, withTokenScope } from "./api-tokens.js";
import { findSessionCredential, SESSION_COOKIE } from "./auth/sessions.js";
import { hashToken } from "./auth/tokens.js";
import type { DbLike } from "./db/index.js";
import { users } from "./db/schema.js";
import { guestForbidden, guestsAllowed, isGuest } from "./guests.js";
import { HttpError, requireUser, unauthorized } from "./http.js";
import { recheckActiveMobileOperation } from "./mobile/access/operations.js";

type Credential = { userId: string } & ({ kind: "token"; digest: string; tokenId: string } | { kind: "session"; digest: string });

export function requestCredential(req: FastifyRequest): Credential | null {
  const userId = requireUser(req).id;
  if (req.tokenScope) {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!bearer) throw new HttpError(401, "bad_token", t("error.badToken"));
    return { kind: "token", userId, tokenId: req.tokenScope.tokenId, digest: hashToken(bearer) };
  }
  const cookie = req.cookies[SESSION_COOKIE];
  return cookie ? { kind: "session", userId, digest: hashToken(cookie) } : null;
}

export function resolveCredential(db: DbLike, credential: Credential) {
  const found =
    credential.kind === "token"
      ? findTokenCredential(db, credential.digest, credential.tokenId)
      : { user: findSessionCredential(db, credential.digest), scope: null };
  return found?.user?.id === credential.userId ? { user: found.user, scope: found.scope } : null;
}

export function recheckRequest<T>(db: DbLike, req: FastifyRequest, fn: (userId: string) => T): T {
  recheckActiveMobileOperation(db, req);
  const userId = requireUser(req).id;
  const credential = requestCredential(req);
  // An admitted request without a session or bearer came from the in-process API.
  const found = credential ? resolveCredential(db, credential) : { user: db.select().from(users).where(eq(users.id, userId)).get(), scope: null };
  if (!found?.user || found.user.disabled) {
    if (credential?.kind === "token") throw new HttpError(401, "bad_token", t("error.badToken"));
    throw unauthorized();
  }
  if (found.scope) {
    const refusal = tokenRefusal(found.scope, req.method, req.routeOptions.url ?? null);
    if (refusal) {
      throw new HttpError(403, "token_" + refusal, t(refusal === "read_only" ? "error.tokenReadOnly" : "error.tokenNotAllowed"));
    }
  }
  if (isGuest(found.user)) {
    if (!guestsAllowed(db)) {
      if (found.scope) throw new HttpError(401, "guests_off", t("error.guestsOff"));
      throw unauthorized();
    }
    if (found.scope) throw guestForbidden();
  }
  return withoutTokenScope(() => withTokenScope(found.scope, () => fn(userId)));
}
