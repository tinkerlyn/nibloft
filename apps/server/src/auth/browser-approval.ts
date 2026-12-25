import type { FastifyInstance } from "fastify";
import type { DbLike } from "../db/index.js";
import type { SsoSettingsInput } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { ssoIdentities } from "../db/sso-schema.js";
import type { browserSessionCredential } from "./sessions.js";

export type BrowserCredential = NonNullable<ReturnType<typeof browserSessionCredential>>;
type ApprovalRequest = { server: { db: DbLike; sso: FastifyInstance["sso"] } };

/** Until when what a browser session approves may last, and the SSO sign-in it rests on, if any. */
export interface ApprovalPolicy {
  ssoIssuer: string | null;
  ssoAuthenticatedAt: number | null;
  absoluteExpiresAt: number;
}

/**
 * Whether a browser session may approve an app's sign-in in the browser (the iPad's, the desktop app's), and until when
 * the session the app then gets may last. A password session may, for `localExpiresAt`. A single sign-on session may
 * only while it comes from the provider set now and its sign-in at the provider is recent enough (`ssoHours` of that
 * provider's settings): the app's session ends where that allowance ends. Anything else (a session from a provider that
 * was replaced or removed, or an SSO account's session of unknown origin) must sign in again in the browser first.
 */
export function browserApproval(
  req: ApprovalRequest,
  browser: BrowserCredential,
  now: number,
  limits: { localExpiresAt: number; ssoHours(sso: SsoSettingsInput): number },
): ApprovalPolicy | null {
  const policy = browserApprovalBounds(req, browser, limits);
  return policy && (policy.ssoIssuer === null || policy.absoluteExpiresAt > now) ? policy : null;
}

/** The same proof bounds, including an elapsed SSO deadline when the provider still matches. */
export function browserApprovalBounds(
  req: ApprovalRequest,
  browser: BrowserCredential,
  limits: { localExpiresAt: number; ssoHours(sso: SsoSettingsInput): number },
): ApprovalPolicy | null {
  const { authSource, user, authenticatedAt } = browser;
  if (authSource === null && (
    user.ssoSubject !== null ||
    req.server.db.select({ userId: ssoIdentities.userId }).from(ssoIdentities).where(eq(ssoIdentities.userId, user.id)).get()
  )) return null;
  if (!authSource || authSource === "local") return { ssoIssuer: null, ssoAuthenticatedAt: null, absoluteExpiresAt: limits.localExpiresAt };
  const sso = req.server.sso.config();
  if (sso?.issuer !== authSource) return null;
  const ssoAuthenticatedAt = authenticatedAt.getTime();
  const absoluteExpiresAt = ssoAuthenticatedAt + limits.ssoHours(sso) * 3600_000;
  return { ssoIssuer: authSource, ssoAuthenticatedAt, absoluteExpiresAt };
}
