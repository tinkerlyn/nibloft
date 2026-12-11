import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { MOBILE_CLIENT_ID, mobileAuthorizationInput, mobileIssuerSchema, t } from "@nibloft/shared";
import { z } from "zod";
import { audit } from "../../audit.js";
import { browserSessionCredential, SESSION_COOKIE } from "../../auth/sessions.js";
import { hashToken, newToken } from "../../auth/tokens.js";
import type { DbLike } from "../../db/index.js";
import { users } from "../../db/schema.js";
import type { UserRow } from "../../users.js";
import { HttpError, notFound, parseBody } from "../../http.js";
import type { DeviceNotice } from "../../mail.js";
import { OauthError, s256 } from "../../oauth.js";
import { mobileClient } from "./client.js";
import { deviceAuthorizationCodes, deviceRefreshTokens, deviceSessions } from "./schema.js";
import {
  ABSOLUTE_MS,
  ACCESS_SECONDS,
  IDLE_MS,
  MOBILE_ACCESS_PREFIX,
  MOBILE_CODE_PREFIX,
  MOBILE_REFRESH_PREFIX,
  deletionReason,
  deviceRequestDetails,
  deviceTerminalError,
  eligibleDeviceUser,
  revokeDevices,
  revokeReusedDevice,
} from "./store.js";

export const CODE_MS = 5 * 60_000;
export const RECOVERY_MS = 30_000;

type GrantError = "invalid_code" | "code_reused" | "unknown_refresh_token" | "session_expired" | "session_revoked" | "refresh_reused";

export class DeviceGrantError extends OauthError {
  constructor(
    readonly reason: GrantError,
    readonly deletion?: "account_deleted",
  ) {
    super(
      "invalid_grant",
      {
        invalid_code: "Unknown, expired or mismatched authorization code.",
        code_reused: "The authorization code was already exchanged and its device session was revoked.",
        unknown_refresh_token: "Unknown refresh token.",
        session_expired: "The device session expired.",
        session_revoked: "The device session was revoked.",
        refresh_reused: "A rotated refresh token was reused and its device session was revoked.",
      }[reason],
    );
  }
}

export function localDeviceApproval(now: number) {
  return { ssoIssuer: null, ssoAuthenticatedAt: null, absoluteExpiresAt: now + ABSOLUTE_MS };
}

function deviceApproval(req: FastifyRequest, browser: NonNullable<ReturnType<typeof browserSessionCredential>>, now: number) {
  const { authSource, user, authenticatedAt } = browser;
  if (authSource === null && user.ssoSubject) return null;
  if (!authSource || authSource === "local") return localDeviceApproval(now);
  const sso = req.server.sso.config();
  if (sso?.issuer !== authSource) return null;
  const ssoAuthenticatedAt = authenticatedAt.getTime();
  const absoluteExpiresAt = ssoAuthenticatedAt + (sso.deviceSessionHours ?? sso.sessionHours) * 3600_000;
  return absoluteExpiresAt > now ? { ssoIssuer: authSource, ssoAuthenticatedAt, absoluteExpiresAt } : null;
}

const approvalInput = mobileAuthorizationInput.extend({ decision: z.enum(["allow", "deny"]) });

export function authorizeDevice(req: FastifyRequest) {
  const { db, config } = req.server;
  const input = parseBody(approvalInput, req.body);
  if (!mobileIssuerSchema.safeParse(config.appUrl).success || !mobileClient(config).redirectUris.includes(input.redirectUri)) throw notFound();
  const cookie = req.cookies[SESSION_COOKIE];
  if (!cookie || req.mobilePrincipal || req.tokenScope) throw new HttpError(401, "unauthorized", t("error.unauthorized"));
  const browserSessionHash = hashToken(cookie);
  const redirect = new URL(input.redirectUri);
  redirect.searchParams.set("state", input.state);
  redirect.searchParams.set("iss", config.appUrl);
  return db.transaction(
    (tx) => {
      const browser = browserSessionCredential(tx, browserSessionHash);
      if (!browser || !eligibleDeviceUser(tx, browser.user)) throw new HttpError(401, "unauthorized", t("error.unauthorized"));
      if (input.decision === "allow" && !deviceApproval(req, browser, Date.now()))
        throw new HttpError(409, "browser_sign_in_required", t("oauth.mobile.browserSignInRequired"));
      if (input.decision === "deny") {
        redirect.searchParams.set("error", "access_denied");
      } else {
        const code = MOBILE_CODE_PREFIX + newToken();
        tx.insert(deviceAuthorizationCodes)
          .values({
            codeHash: hashToken(code),
            userId: browser.user.id,
            browserSessionHash,
            redirectUri: input.redirectUri,
            codeChallenge: input.codeChallenge,
            deviceName: input.deviceName,
            platform: input.platform,
            appVersion: input.appVersion,
            expiresAt: Date.now() + CODE_MS,
          })
          .run();
        redirect.searchParams.set("code", code);
      }
      return { redirectUrl: redirect.href };
    },
    { behavior: "immediate" },
  );
}

const tokenInput = z.discriminatedUnion("grant_type", [
  z.object({
    grant_type: z.literal("authorization_code"),
    code: z.string().min(1).max(200),
    redirect_uri: z.string().min(1).max(2000),
    code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  }),
  z.object({
    grant_type: z.literal("refresh_token"),
    refresh_token: z.string().min(1).max(200),
    refresh_request_id: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
  }),
]);

export function isDeviceGrant(body: unknown) {
  const data = body as { client_id?: unknown; code?: unknown; refresh_token?: unknown } | null;
  return (
    data?.client_id === MOBILE_CLIENT_ID ||
    (typeof data?.code === "string" && data.code.length === MOBILE_CODE_PREFIX.length + 43 && data.code.startsWith(MOBILE_CODE_PREFIX)) ||
    (typeof data?.refresh_token === "string" &&
      data.refresh_token.length === MOBILE_REFRESH_PREFIX.length + 43 &&
      data.refresh_token.startsWith(MOBILE_REFRESH_PREFIX))
  );
}

export function deviceGrant(req: FastifyRequest) {
  const data = req.body as { client_id?: unknown; client_secret?: unknown; grant_type?: unknown };
  if (data.client_id !== MOBILE_CLIENT_ID) throw new OauthError("invalid_client", "Unknown client for the supplied credential.", 401);
  if (data.client_secret !== undefined || req.headers.authorization) throw new OauthError("invalid_request", "This public client has no client secret.");
  if (data.grant_type !== "authorization_code" && data.grant_type !== "refresh_token")
    throw new OauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  const input = tokenInput.safeParse(data);
  if (!input.success) throw new OauthError("invalid_request", "Missing or malformed device token parameters.");

  const committed = input.data.grant_type === "authorization_code" ? exchangeDeviceCode(req, input.data) : rotateDeviceToken(req, input.data);
  let result: TokenResponse | GrantError | DeletedGrant;
  if (typeof committed !== "string" && "notice" in committed) {
    req.server.mailer.deviceNoticeLater(committed.notice);
    result = committed.response;
  } else {
    result = committed;
  }
  // Return errors from the transaction so a replay's revocation commits before sending the OAuth response.
  if (typeof result === "string") throw new DeviceGrantError(result);
  if ("deletion" in result) throw new DeviceGrantError("session_revoked", result.deletion);
  return result;
}

function tokenResponse(access: string, refresh: string, accessExpiry: number, now: number) {
  return { access_token: access, token_type: "Bearer" as const, expires_in: Math.floor((accessExpiry - now) / 1000), refresh_token: refresh };
}

type TokenResponse = ReturnType<typeof tokenResponse>;
type DeletedGrant = { deletion: "account_deleted" };
type GrantResult = TokenResponse | GrantError | DeletedGrant | { response: TokenResponse | "code_reused" | "refresh_reused"; notice: DeviceNotice };

function exchangeDeviceCode(req: FastifyRequest, input: { code: string; redirect_uri: string; code_verifier: string }) {
  const { db, config } = req.server;
  if (!mobileClient(config).redirectUris.includes(input.redirect_uri)) return "invalid_code" as const;
  const codeHash = hashToken(input.code);
  const challenge = Buffer.from(s256(input.code_verifier));
  return db.transaction(
    (tx): GrantResult => {
      const now = Date.now();
      const row = tx.select().from(deviceAuthorizationCodes).where(eq(deviceAuthorizationCodes.codeHash, codeHash)).get();
      if (!row || row.redirectUri !== input.redirect_uri || !timingSafeEqual(challenge, Buffer.from(row.codeChallenge))) return "invalid_code";
      if (row.sessionId) {
        const auditId = revokeReusedDevice(tx, req, { userId: row.userId, sessionId: row.sessionId }, "code_reused", now);
        if (!auditId) return "code_reused";
        return { response: "code_reused", notice: { kind: "code_reused", auditId, userId: row.userId, deviceName: row.deviceName } };
      }
      if (row.expiresAt <= now) return "invalid_code";
      const browser = browserSessionCredential(tx, row.browserSessionHash);
      if (!browser || browser.user.id !== row.userId || !eligibleDeviceUser(tx, browser.user)) return "session_revoked";
      const { user } = browser;
      const policy = deviceApproval(req, browser, now);
      if (!policy) return "session_expired";
      const { id, response, notice } = issueDeviceSession(tx, req, user, row, policy, now);
      tx.update(deviceAuthorizationCodes).set({ sessionId: id }).where(eq(deviceAuthorizationCodes.codeHash, codeHash)).run();
      return { response, notice };
    },
    { behavior: "immediate" },
  );
}

/** Mint the same device credentials for OAuth approval and the first administrator. */
export function issueDeviceSession(
  tx: DbLike,
  req: FastifyRequest,
  user: UserRow,
  device: { deviceName: string; platform?: string | null; appVersion?: string | null },
  policy: NonNullable<ReturnType<typeof deviceApproval>>,
  now: number,
): { id: string; response: TokenResponse; notice: DeviceNotice } {
  const expiresAt = Math.min(now + IDLE_MS, policy.absoluteExpiresAt);

  const id = randomUUID();
  const access = MOBILE_ACCESS_PREFIX + newToken();
  const refresh = MOBILE_REFRESH_PREFIX + newToken();
  const accessExpiresAt = Math.min(now + ACCESS_SECONDS * 1000, expiresAt);
  const requestDetails = deviceRequestDetails(req);
  tx.insert(deviceSessions)
    .values({
      id,
      userId: user.id,
      clientId: MOBILE_CLIENT_ID,
      ...policy,
      deviceName: device.deviceName,
      platform: device.platform,
      appVersion: device.appVersion,
      createdAt: now,
      lastUsedAt: now,
      ...requestDetails,
      expiresAt,
      accessHash: hashToken(access),
      accessExpiresAt,
    })
    .run();
  tx.insert(deviceRefreshTokens)
    .values({ tokenHash: hashToken(refresh), sessionId: id, generation: 0 })
    .run();
  const auditId = audit(tx, req, { action: "account.device_session_created", actor: user, target: { type: "session", id } }, { atomic: true });
  return {
    id,
    response: tokenResponse(access, refresh, accessExpiresAt, now),
    notice: { kind: "signed_in", auditId, userId: user.id, deviceName: device.deviceName, at: now, ip: requestDetails.lastIp },
  };
}

function rotateDeviceToken(req: FastifyRequest, input: { refresh_token: string; refresh_request_id: string }) {
  const { db, config } = req.server;
  const tokenHash = hashToken(input.refresh_token);
  const requestIdHash = hashToken(input.refresh_request_id);
  // Use the server secret so a holder of the preceding credentials cannot derive a successor offline.
  const successor = (kind: "access" | "refresh") =>
    createHmac("sha256", config.appSecret).update(`nibloft:mobile:${kind}:v1\0${input.refresh_token}\0${input.refresh_request_id}`).digest("base64url");
  return db.transaction(
    (tx): GrantResult => {
      const now = Date.now();
      const row = tx
        .select({ token: deviceRefreshTokens, session: deviceSessions, user: users })
        .from(deviceRefreshTokens)
        .innerJoin(deviceSessions, eq(deviceRefreshTokens.sessionId, deviceSessions.id))
        .innerJoin(users, eq(deviceSessions.userId, users.id))
        .where(eq(deviceRefreshTokens.tokenHash, tokenHash))
        .get();
      if (!row) {
        const terminal = deviceTerminalError(tx, tokenHash, now);
        return terminal?.reason && terminal.error === "session_revoked" ? { deletion: terminal.reason } : (terminal?.error ?? "unknown_refresh_token");
      }
      if (row.session.clientId !== MOBILE_CLIENT_ID) return "unknown_refresh_token";
      const { token, session, user } = row;
      if (session.revokedAt !== null || !eligibleDeviceUser(tx, user)) {
        const deletion = deletionReason(session);
        return deletion ? { deletion } : "session_revoked";
      }
      if (session.expiresAt <= now || session.absoluteExpiresAt <= now) return "session_expired";

      const access = MOBILE_ACCESS_PREFIX + successor("access");
      const refresh = MOBILE_REFRESH_PREFIX + successor("refresh");
      const selector = { userId: user.id, sessionId: session.id };
      if (token.rotatedAt !== null) {
        if (
          token.generation !== session.generation - 1 ||
          now < token.rotatedAt ||
          token.recoveryDeadline === null ||
          now >= token.recoveryDeadline ||
          token.requestIdHash !== requestIdHash
        ) {
          // The session was verified live in this same transaction, so the revocation writes an audit event.
          const auditId = revokeReusedDevice(tx, req, selector, "refresh_reused", now)!;
          return { response: "refresh_reused", notice: { kind: "refresh_reused", auditId, userId: user.id, deviceName: session.deviceName } };
        }
        if (session.accessHash !== hashToken(access)) {
          // The server secret changed since rotation. No successful recovery response can be reproduced.
          revokeDevices(tx, req, selector, "refresh_recovery_unavailable", now);
          return "session_revoked";
        }
        return tokenResponse(access, refresh, session.accessExpiresAt, now);
      }

      const generation = session.generation + 1;
      const expiresAt = Math.min(now + IDLE_MS, session.absoluteExpiresAt);
      const accessExpiresAt = Math.min(now + ACCESS_SECONDS * 1000, expiresAt);
      tx.update(deviceRefreshTokens)
        .set({ rotatedAt: now, recoveryDeadline: now + RECOVERY_MS, requestIdHash })
        .where(eq(deviceRefreshTokens.tokenHash, tokenHash))
        .run();
      tx.insert(deviceRefreshTokens)
        .values({ tokenHash: hashToken(refresh), sessionId: session.id, generation })
        .run();
      tx.update(deviceSessions)
        .set({
          generation,
          expiresAt,
          accessExpiresAt,
          accessHash: hashToken(access),
          lastUsedAt: now,
          ...deviceRequestDetails(req),
        })
        .where(eq(deviceSessions.id, session.id))
        .run();
      req.server.collab.mobileAccess.deviceSessionsChanged([session.id]);
      return tokenResponse(access, refresh, accessExpiresAt, now);
    },
    { behavior: "immediate" },
  );
}
