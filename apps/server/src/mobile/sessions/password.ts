import { createHmac } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { loginInput, MOBILE_CLIENT_ID, mobileDeviceDetailsInput, mobileIssuerSchema, t, twoFactorCodeInput } from "@nibloft/shared";
import { z } from "zod";
import { audit } from "../../audit.js";
import { burnPasswordCheck, verifyPassword } from "../../auth/password.js";
import { sharedPasswordAttempts, sharedTwoFactorAttempts } from "../../auth/password-attempts.js";
import { hashToken, newToken } from "../../auth/tokens.js";
import type { Config } from "../../config.js";
import type { DbLike } from "../../db/index.js";
import { loginChallenges, users } from "../../db/schema.js";
import { guestsAllowed, guestsOff, isGuest } from "../../guests.js";
import { HttpError, notFound, parseBody } from "../../http.js";
import { CHALLENGE_ATTEMPTS, CHALLENGE_MS, useCode } from "../../routes/two-factor.js";
import { passwordAllowed, ssoOnlyMessage } from "../../routes/sso.js";
import { secretKey } from "../../secrets.js";
import type { UserRow } from "../../users.js";
import { mobileClient } from "./client.js";
import { issueDeviceSession, localDeviceApproval } from "./grants.js";

/**
 * Password sign-in for the first-party iPad client, without a browser. It runs the browser login's checks in the same
 * order, with the same limits, errors and audit events, then mints the device session the OAuth exchange would.
 */

/** Same conditions as the browser sign-in and device bootstrap: a valid issuer and at least one iPad callback. */
export function passwordSignInAvailable(config: Pick<Config, "appUrl" | "mobilePasswordSignIn" | "mobileOAuthRedirectUris" | "mobileOAuthAllowCustomScheme">) {
  return config.mobilePasswordSignIn !== false && mobileIssuerSchema.safeParse(config.appUrl).success && mobileClient(config).redirectUris.length > 0;
}

const client = { clientId: z.literal(MOBILE_CLIENT_ID) };
const passwordInput = loginInput.extend({ ...client, device: mobileDeviceDetailsInput });
const codeInput = twoFactorCodeInput.extend({ ...client, challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/), device: mobileDeviceDetailsInput });

type Device = z.infer<typeof mobileDeviceDetailsInput>;
type Refusal = "disabled" | "sso_only" | "guests_off";

/**
 * The challenge is stored under a digest that the browser's cookie lookup cannot produce, so a challenge from one flow
 * never completes the other: the browser hashes its cookie, the iPad hashes a server-keyed MAC of its token.
 */
function challengeDigest(req: FastifyRequest, token: string) {
  return hashToken(createHmac("sha256", secretKey(req.server.config.appSecret, "mobile-login-challenge")).update(token).digest("base64url"));
}

/** Only the native app calls these. A browser always sends Origin on a POST, so refuse any request that carries one. */
function nativeOnly(req: FastifyRequest) {
  if (!passwordSignInAvailable(req.server.config)) throw notFound();
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    throw new HttpError(415, "invalid_input", t("error.invalidInput"));
  if (req.headers.origin !== undefined) throw new HttpError(403, "bad_origin", t("error.badOrigin"));
}

function refusal(req: FastifyRequest, user: UserRow): Refusal | undefined {
  if (user.disabled) return "disabled";
  if (!passwordAllowed(req.server, user.role)) return "sso_only";
  if (isGuest(user) && !guestsAllowed(req.server.db)) return "guests_off";
}

function refusalError(reason: Refusal) {
  if (reason === "disabled") return new HttpError(403, "disabled", t("error.accountDisabled"));
  if (reason === "sso_only") return new HttpError(403, "sso_only", ssoOnlyMessage());
  return guestsOff();
}

const badCredentials = () => new HttpError(401, "bad_credentials", t("error.badCredentials"));
const expired = (message = t("twoFactor.expired")) => new HttpError(401, "challenge_expired", message);

/** Issue the device session inside one transaction that re-reads the account, so a change made meanwhile wins. */
function issue(req: FastifyRequest, expected: UserRow, device: Device, method: "password" | "password_2fa", challengeHash?: string) {
  const { db } = req.server;
  const committed = db.transaction(
    (tx) => {
      const now = Date.now();
      const user = tx.select().from(users).where(eq(users.id, expected.id)).get();
      if (challengeHash) {
        const removed = tx.delete(loginChallenges).where(eq(loginChallenges.tokenHash, challengeHash)).returning().get();
        if (!removed) return { error: expired() };
      }
      // A password changed or two-factor turned on while the password was being checked: the attempt no longer holds.
      if (!user || user.passwordHash !== expected.passwordHash || (!challengeHash && user.totpSecret)) return { error: badCredentials() };
      const refused = refusal(req, user);
      if (refused) return { error: refusalError(refused) };
      const { response, notice } = issueDeviceSession(tx, req, user, device, localDeviceApproval(now), now);
      audit(tx, req, { action: "auth.login", actor: user, details: { method, client: MOBILE_CLIENT_ID } }, { atomic: true });
      return { response, notice };
    },
    { behavior: "immediate" },
  );
  if ("error" in committed) throw committed.error;
  req.server.mailer.deviceNoticeLater(committed.notice);
  return committed.response;
}

function startChallenge(req: FastifyRequest, userId: string) {
  const { db } = req.server;
  const token = newToken();
  db.transaction((tx: DbLike) => {
    tx.delete(loginChallenges).where(lt(loginChallenges.expiresAt, new Date())).run();
    tx.insert(loginChallenges)
      .values({ tokenHash: challengeDigest(req, token), userId, expiresAt: new Date(Date.now() + CHALLENGE_MS) })
      .run();
  });
  return { twoFactorRequired: true as const, challenge: token, expiresIn: CHALLENGE_MS / 1000 };
}

export async function passwordSignIn(req: FastifyRequest) {
  nativeOnly(req);
  const { db } = req.server;
  const input = parseBody(passwordInput, req.body);
  const user = db.select().from(users).where(eq(users.email, input.email)).get();
  // No remembered-device cookie here: the iPad draws on the account's shared budget.
  const releaseAttempt = sharedPasswordAttempts(db)(req.ip, input.email, user?.id);
  if (!releaseAttempt) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
  if (!user) await burnPasswordCheck(input.password);
  const matched = !!user && (await verifyPassword(user.passwordHash, input.password));
  if (!matched || !user) {
    audit(db, req, { action: "auth.login_failed", actor: user ?? null, details: { email: input.email, reason: "bad_credentials", client: MOBILE_CLIENT_ID } });
    throw badCredentials();
  }
  releaseAttempt();
  const refused = refusal(req, user);
  if (refused) {
    audit(db, req, { action: "auth.login_failed", actor: user, details: { email: input.email, reason: refused, client: MOBILE_CLIENT_ID } });
    throw refusalError(refused);
  }
  if (user.totpSecret) return startChallenge(req, user.id);
  return issue(req, user, input.device, "password");
}

export function passwordSignInCode(req: FastifyRequest) {
  nativeOnly(req);
  const { db } = req.server;
  const input = parseBody(codeInput, req.body);
  const tokenHash = challengeDigest(req, input.challenge);
  const challenge = db
    .select()
    .from(loginChallenges)
    .where(and(eq(loginChallenges.tokenHash, tokenHash), gt(loginChallenges.expiresAt, new Date())))
    .get();
  if (!challenge) throw expired();
  const user = db.select().from(users).where(eq(users.id, challenge.userId)).get();
  if (!user || user.disabled) {
    db.delete(loginChallenges).where(eq(loginChallenges.tokenHash, tokenHash)).run();
    throw new HttpError(403, "disabled", t("error.accountDisabled"));
  }
  // One budget of wrong codes per account, shared with the browser's two-factor step.
  const releaseCode = user.totpSecret ? sharedTwoFactorAttempts(db)(user.id) : undefined;
  if (user.totpSecret && !releaseCode) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
  // Turned off meanwhile (by an administrator): the password was enough, as in the browser.
  if (user.totpSecret && !useCode(req.server, user, input.code)) {
    const attempts = challenge.attempts + 1;
    audit(db, req, { action: "auth.login_failed", actor: user, details: { email: user.email, reason: "bad_code", client: MOBILE_CLIENT_ID } });
    if (attempts >= CHALLENGE_ATTEMPTS) {
      db.delete(loginChallenges).where(eq(loginChallenges.tokenHash, tokenHash)).run();
      throw expired(t("twoFactor.tooManyAttempts"));
    }
    db.update(loginChallenges).set({ attempts }).where(eq(loginChallenges.tokenHash, tokenHash)).run();
    throw new HttpError(401, "bad_code", t("twoFactor.badCode"));
  }
  releaseCode?.();
  return issue(req, user, input.device, user.totpSecret ? "password_2fa" : "password", tokenHash);
}
