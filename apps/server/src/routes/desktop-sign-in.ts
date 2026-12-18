// The desktop app's sign-in through the system browser (docs/DESKTOP.md, "Signing in"; docs/API.md). Identity
// providers such as Google refuse sign-in inside an app's embedded browser, so the desktop app (apps/desktop) opens
// `/oauth/authorize?client_id=nibloft-desktop&…` of this server in the person's own browser, as the iPad app does:
//
// 1. The browser signs in as usual (password, two-factor code, passkey, single sign-on), and the approval page
//    (apps/web, `OauthAuthorizePage`) asks whether to sign in the desktop app on this computer. It always asks, even
//    for a browser already signed in: another program on the computer can start a sign-in of its own and send the
//    person the link, and the explicit choice is what stops it.
// 2. Continue posts `POST /api/auth/desktop/authorize` with the browser's session cookie. The server answers with the
//    app's return address (`http://127.0.0.1:<port>/callback`, a listener of the app alive only during the sign-in)
//    and a code valid for two minutes, kept in memory only, hashed, with the app's PKCE challenge.
// 3. The app posts the code and its verifier to `POST /api/auth/desktop/token` from its main process, through its
//    window's own network session. The answer sets an ordinary session cookie, as any sign-in does, straight into the
//    window's cookie jar.
//
// Both endpoints stay behind the global cross-site check (`app.ts`): a web page can neither approve for someone nor
// plant a session in someone's browser. A code works once; a second use ends the session the first one made.
//
// The app's session is never fresher nor longer-lived than the browser session that approved it: it keeps that
// session's sign-in time and ends when that session would have ended. Otherwise approving from the app's own session,
// again and again, would extend a sign-in for ever.

import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { DESKTOP_CLIENT_ID, desktopAuthorizationInput, desktopTokenInput, t } from "@nibloft/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { browserApproval, type BrowserCredential } from "../auth/browser-approval.js";
import { browserSessionCredential, SESSION_COOKIE, SESSION_TTL_MS } from "../auth/sessions.js";
import { hashToken, newToken } from "../auth/tokens.js";
import { sessions } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { HttpError, parseBody } from "../http.js";
import { eligibleDeviceUser } from "../mobile/sessions/store.js";
import { s256 } from "../oauth.js";
import { startSession } from "./session-cookie.js";

/** How long a code waits for the app. The app exchanges it as soon as the browser reaches its listener. */
export const DESKTOP_CODE_MS = 120_000;
/** How long a used code is remembered, so that a second use is recognised and ends the session the first one made. */
export const DESKTOP_REPLAY_MS = 10 * 60_000;
/** Codes kept at once, in all; beyond this the server refuses new approvals until some expire. */
export const DESKTOP_MAX_CODES = 1000;
/**
 * Codes kept at once for one account, waiting or used: a new approval drops that account's oldest used ones first, then
 * its oldest waiting one, so that one account can neither fill the store nor touch another account's codes.
 */
export const DESKTOP_MAX_CODES_PER_USER = 5;
const CODE_PREFIX = "ndc_";

interface PendingCode {
  userId: string;
  browserSessionHash: string;
  redirectUri: string;
  codeChallenge: string;
  deviceName: string;
  platform: string | null;
  createdAt: number;
  expiresAt: number;
  /** Set once exchanged: the hash of the session it made. */
  sessionHash: string | null;
}

type ExchangeError = "invalid_code" | "code_reused" | "session_revoked" | "session_expired";

/** The pending codes of one server. A restart forgets them: a sign-in under way then starts again. */
export class DesktopCodes {
  private readonly codes = new Map<string, PendingCode>();

  get size(): number {
    return this.codes.size;
  }

  sweep(now: number): void {
    for (const [hash, code] of this.codes) {
      if (code.createdAt + DESKTOP_REPLAY_MS <= now || (code.sessionHash === null && code.expiresAt <= now)) this.codes.delete(hash);
    }
  }

  /** Stores a new code, or returns false when the store is full. */
  add(codeHash: string, code: PendingCode, now: number): boolean {
    this.sweep(now);
    // Used ones first (they only serve to recognise a second use), then waiting ones; oldest first within each.
    const mine = [...this.codes]
      .filter(([, c]) => c.userId === code.userId)
      .sort(([, a], [, b]) => Number(a.sessionHash === null) - Number(b.sessionHash === null) || a.createdAt - b.createdAt);
    while (mine.length >= DESKTOP_MAX_CODES_PER_USER) this.codes.delete(mine.shift()![0]);
    if (this.codes.size >= DESKTOP_MAX_CODES) return false;
    this.codes.set(codeHash, code);
    return true;
  }

  get(codeHash: string): PendingCode | undefined {
    return this.codes.get(codeHash);
  }
}

/** The approving session's policy, the same as for the iPad, with the browser's own session lengths. */
function desktopApproval(req: FastifyRequest, browser: BrowserCredential, now: number) {
  return browserApproval(req, browser, now, { localExpiresAt: now + SESSION_TTL_MS, ssoHours: (sso) => sso.sessionHours });
}

/** JSON only: a page of another site cannot send it without asking first (CORS), and the server never says yes. */
function requireJson(req: FastifyRequest, reply: FastifyReply) {
  reply.header("cache-control", "no-store");
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    throw new HttpError(415, "invalid_input", t("error.invalidInput"));
}

const approvalInput = desktopAuthorizationInput.extend({ decision: z.enum(["allow", "deny"]) });

export const desktopSignInRoutes: FastifyPluginAsync = async (app) => {
  const { db, config } = app;
  const codes = new DesktopCodes();
  // The app compares this with the address it connects to (RFC 9207), so a code can't be passed off as another server's.
  const issuer = new URL(config.appUrl).origin;
  const limit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  app.post("/authorize", limit, async (req, reply) => {
    requireJson(req, reply);
    const input = parseBody(approvalInput, req.body);
    // The browser's own session only: not an API token, an app's OAuth token or the iPad's credentials.
    const cookie = req.cookies[SESSION_COOKIE];
    if (!cookie || req.mobilePrincipal || req.tokenScope || !req.user) throw new HttpError(401, "unauthorized", t("error.unauthorized"));
    const browserSessionHash = hashToken(cookie);
    const now = Date.now();
    const browser = browserSessionCredential(db, browserSessionHash);
    if (!browser || browser.user.id !== req.user.id || !eligibleDeviceUser(db, browser.user)) throw new HttpError(401, "unauthorized", t("error.unauthorized"));
    const redirect = new URL(input.redirectUri);
    redirect.searchParams.set("state", input.state);
    redirect.searchParams.set("iss", issuer);
    if (input.decision === "deny") {
      redirect.searchParams.set("error", "access_denied");
      return { redirectUrl: redirect.href };
    }
    if (!desktopApproval(req, browser, now)) throw new HttpError(409, "browser_sign_in_required", t("oauth.desktop.browserSignInRequired"));
    const code = CODE_PREFIX + newToken();
    const stored = codes.add(
      hashToken(code),
      {
        userId: browser.user.id,
        browserSessionHash,
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        deviceName: input.deviceName,
        platform: input.platform ?? null,
        createdAt: now,
        expiresAt: now + DESKTOP_CODE_MS,
        sessionHash: null,
      },
      now,
    );
    if (!stored) throw new HttpError(503, "busy", t("error.tooManyRequests"));
    redirect.searchParams.set("code", code);
    return { redirectUrl: redirect.href };
  });

  app.post("/token", limit, async (req, reply) => {
    requireJson(req, reply);
    const input = desktopTokenInput.safeParse(req.body);
    if (!input.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
    // All in one synchronous step: nothing else runs between the checks and the new session.
    const result = exchange(req, reply, input.data);
    if (result !== "ok") throw new HttpError(400, result, t("oauth.desktop.exchangeFailed"));
    return { ok: true };
  });

  function exchange(req: FastifyRequest, reply: FastifyReply, input: z.infer<typeof desktopTokenInput>): "ok" | ExchangeError {
    const now = Date.now();
    codes.sweep(now);
    const codeHash = hashToken(input.code);
    const challenge = Buffer.from(s256(input.codeVerifier));
    const row = codes.get(codeHash);
    if (!row || row.redirectUri !== input.redirectUri) return "invalid_code";
    const expected = Buffer.from(row.codeChallenge);
    if (expected.length !== challenge.length || !timingSafeEqual(challenge, expected)) return "invalid_code";
    if (row.sessionHash !== null) {
      // Someone has the code and the verifier a second time: whatever the first use signed in can't be trusted.
      const ended = db.delete(sessions).where(eq(sessions.tokenHash, row.sessionHash)).run().changes > 0;
      row.sessionHash = "";
      audit(db, req, {
        action: "auth.login_failed",
        actor: null,
        target: { type: "user", id: row.userId },
        details: { method: "desktop_browser", client: DESKTOP_CLIENT_ID, reason: "code_reused", sessionEnded: ended },
      });
      return "code_reused";
    }
    if (row.expiresAt <= now) return "invalid_code";
    const browser = browserSessionCredential(db, row.browserSessionHash);
    if (!browser || browser.user.id !== row.userId || !eligibleDeviceUser(db, browser.user)) return "session_revoked";
    const policy = desktopApproval(req, browser, now);
    if (!policy) return "session_expired";
    // The new session carries the approving one's source as it is (a session from before the source was recorded has
    // none): relabelling it "local" would let a later approval from the copy take the password branch of the policy.
    // Never more than the approving session has: it ends when that one ends (or sooner, where the provider's allowance
    // ends sooner now), and it keeps that one's sign-in time, which the next approval from it is judged by.
    const expiresAt = new Date(Math.min(policy.absoluteExpiresAt, browser.expiresAt.getTime()));
    const { token } = startSession(app, reply, browser.user.id, expiresAt.getTime() - now, policy.ssoIssuer ?? browser.authSource, undefined, {
      authenticatedAt: browser.authenticatedAt,
      expiresAt,
    });
    row.sessionHash = hashToken(token);
    audit(db, req, {
      action: "auth.login",
      actor: browser.user,
      details: { method: "desktop_browser", client: DESKTOP_CLIENT_ID, device: row.deviceName, ...(row.platform ? { platform: row.platform } : {}) },
    });
    return "ok";
  }
};
