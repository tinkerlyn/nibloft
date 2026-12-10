import type { FastifyInstance, FastifyReply } from "fastify";
import { markStepUpAuthentication } from "../mobile/parity/account-admin/step-up.js";
import { createSession, SESSION_COOKIE, SESSION_TTL_MS } from "../auth/sessions.js";

/**
 * "Someone is signed in in this browser", for the landing page next to the app (SESSION_HINT_COOKIE_DOMAIN, e.g.
 * nibloft.com): it shows "Open workspace" instead of "Log in". Readable by scripts on purpose, so it holds nothing but
 * "1": never the session, the account or anything secret. It only hints; the session cookie decides.
 */
export const SIGNED_IN_HINT_COOKIE = "nibloft_signed_in";

/** Every sign-in goes through here: password, two-factor code, passkey, SSO, invitation, first administrator, desktop. */
export function startSession(app: FastifyInstance, reply: FastifyReply, userId: string, ttlMs: number = SESSION_TTL_MS, authSource = "local", proofStartedAt?: number): void {
  const { token, expiresAt } = createSession(app.db, userId, ttlMs, authSource);
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: app.config.appUrl.startsWith("https://"),
    expires: expiresAt,
  });
  setSignedInHint(app, reply, ttlMs);
  if (proofStartedAt !== undefined) markStepUpAuthentication(reply.request, reply, token, proofStartedAt);
}

/** Signs this browser out: the session cookie, and the signed-in hint. */
export function clearSessionCookie(app: FastifyInstance, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
  clearSignedInHint(app, reply);
}

/** Lasts as long as the session it stands for. */
export function setSignedInHint(app: FastifyInstance, reply: FastifyReply, ttlMs: number): void {
  const domain = app.config.sessionHintCookieDomain;
  if (!domain) return;
  reply.setCookie(SIGNED_IN_HINT_COOKIE, "1", {
    domain,
    path: "/",
    secure: true,
    sameSite: "lax",
    httpOnly: false,
    maxAge: Math.floor(ttlMs / 1000),
  });
}

export function clearSignedInHint(app: FastifyInstance, reply: FastifyReply): void {
  const domain = app.config.sessionHintCookieDomain;
  if (!domain) return;
  reply.clearCookie(SIGNED_IN_HINT_COOKIE, { domain, path: "/", secure: true, sameSite: "lax", httpOnly: false });
}
