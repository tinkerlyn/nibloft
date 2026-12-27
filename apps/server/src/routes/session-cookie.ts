import type { FastifyInstance, FastifyReply } from "fastify";
import { markStepUpAuthentication } from "../mobile/parity/account-admin/step-up.js";
import { createSession, SESSION_COOKIE, SESSION_TTL_MS, type SessionOrigin } from "../auth/sessions.js";

/**
 * "Someone is signed in in this browser", for the landing page next to the app (SESSION_HINT_COOKIE_DOMAIN, e.g.
 * nibloft.com): it shows "Open workspace" instead of "Log in". Readable by scripts on purpose, so it holds nothing but
 * "1": never the session, the account or anything secret. It only hints; the session cookie decides.
 */
export const SIGNED_IN_HINT_COOKIE = "nibloft_signed_in";

/**
 * Has the browser drop the files it kept (`KEPT_FILE` in http.ts) from its own cache: nothing of the person before stays
 * on a shared computer. The service worker does the same with its offline copies.
 */
const forgetKeptFiles = (reply: FastifyReply) => reply.header("clear-site-data", '"cache"');

/**
 * Every sign-in goes through here: password, two-factor code, passkey, SSO, invitation, first administrator, the
 * desktop app's sign-in through the browser (`desktop-sign-in.ts`). `from`, for a session made from another one, is what
 * it takes over from that one (`createSession`).
 */
export function startSession(
  app: FastifyInstance,
  reply: FastifyReply,
  userId: string,
  ttlMs: number = SESSION_TTL_MS,
  authSource: string | null = "local",
  proofStartedAt?: number,
  from?: SessionOrigin,
): { token: string; expiresAt: Date } {
  const { token, expiresAt } = createSession(app.db, userId, ttlMs, authSource, from);
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: app.config.appUrl.startsWith("https://"),
    expires: expiresAt,
  });
  setSignedInHint(app, reply, ttlMs);
  forgetKeptFiles(reply);
  if (proofStartedAt !== undefined) markStepUpAuthentication(reply.request, reply, token, proofStartedAt);
  return { token, expiresAt };
}

/** Signs this browser out: the session cookie, the signed-in hint, and the files it kept. */
export function clearSessionCookie(app: FastifyInstance, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: "/" });
  clearSignedInHint(app, reply);
  forgetKeptFiles(reply);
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
