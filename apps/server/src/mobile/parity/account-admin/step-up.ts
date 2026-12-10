import { timingSafeEqual } from "node:crypto";
import {
  MOBILE_STEP_UP_DECLINED,
  mobileAuthorizationInput,
  mobileIssuerSchema,
  mobileStepUpActionClass,
  t,
  type MobileStepUpActionClass,
} from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { browserSessionCredential, SESSION_COOKIE } from "../../../auth/sessions.js";
import { hashToken, newToken } from "../../../auth/tokens.js";
import type { DbLike } from "../../../db/index.js";
import { HttpError, notFound, parseBody, requireAdmin, unauthorized } from "../../../http.js";
import { s256 } from "../../../oauth.js";
import { mobileClient } from "../../sessions/client.js";
import type { MobilePrincipal } from "../../sessions/store.js";

const STEP_UP_MS = 5 * 60_000;
export const STEP_UP_PAGE = "/oauth/mobile-step-up";
export function stepUpRequestHasFlow(path: string, url: string) {
  if (path === STEP_UP_PAGE) return true;
  if (path !== "/api/auth/sso/start") return false;
  const query = url.slice(url.indexOf("?") + 1);
  return new URLSearchParams(query).getAll("next").some((next) => {
    try {
      return new URL(next, "http://nibloft.invalid").pathname === STEP_UP_PAGE;
    } catch {
      return false;
    }
  });
}

const API = "/api/mobile/v1/account/step-up";
const FLOW_COOKIE = "nibloft_step_up_flow";
const PROOF_COOKIE = "nibloft_step_up_proof";
const token = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const startInput = mobileAuthorizationInput
  .pick({ redirectUri: true, codeChallenge: true, codeChallengeMethod: true, state: true })
  .extend({ actionClass: mobileStepUpActionClass })
  .strict();
const exchangeInput = z.strictObject({
  code: token,
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  redirectUri: startInput.shape.redirectUri,
});
const browserInput = z.strictObject({ flow: token, action: z.enum(["details", "sign-in", "approve", "cancel"]) });
type Flow = {
  session_id: string;
  user_id: string;
  flow_hash: string;
  action_class: MobileStepUpActionClass;
  code_hash: string | null;
  redirect_uri: string;
  state: string;
  challenge: string;
  started_at: number;
  expires_at: number;
};

const stepUpRequired = (actionClass: MobileStepUpActionClass) => new HttpError(403, "step_up_required", t("error.mobileStepUpRequired"), { actionClass });
const invalidProof = () => new HttpError(400, "invalid_step_up", t("error.mobileStepUpInvalid"));

function acceptableCallback(req: FastifyRequest, redirectUri: string) {
  return mobileIssuerSchema.safeParse(req.server.config.appUrl).success && mobileClient(req.server.config).redirectUris.includes(redirectUri);
}

export function requireStepUp(db: DbLike, { sessionId, user }: MobilePrincipal, actionClass: MobileStepUpActionClass) {
  const now = Date.now();
  if (
    !db.get(sql`
    SELECT 1 FROM mobile_step_up_grants
    WHERE session_id = ${sessionId} AND user_id = ${user.id} AND action_class = ${actionClass} AND authenticated_at <= ${now} AND expires_at > ${now}
  `)
  )
    throw stepUpRequired(actionClass);
}

export function startStepUp(req: FastifyRequest, db: DbLike, { sessionId, user }: MobilePrincipal) {
  const input = parseBody(startInput, req.body);
  if (!acceptableCallback(req, input.redirectUri)) throw invalidProof();
  if (input.actionClass === "administration-users" || input.actionClass === "administration-settings") requireAdmin(req);
  const flow = newToken();
  const now = Date.now();
  const expiresAt = now + STEP_UP_MS;
  db.run(sql`DELETE FROM mobile_step_up_flows WHERE expires_at <= ${now} OR session_id = ${sessionId}`);
  db.run(sql`
    INSERT INTO mobile_step_up_flows (session_id, user_id, action_class, flow_hash, redirect_uri, state, challenge, started_at, expires_at)
    VALUES (${sessionId}, ${user.id}, ${input.actionClass}, ${hashToken(flow)}, ${input.redirectUri}, ${input.state}, ${input.codeChallenge}, ${now}, ${expiresAt})
  `);
  const url = new URL(STEP_UP_PAGE, req.server.config.appUrl);
  url.searchParams.set("flow", flow);
  return { authorizationUrl: url.href, expiresAt: new Date(expiresAt).toISOString() };
}

function signedCookie(req: FastifyRequest, name: string) {
  const raw = req.cookies[name];
  const cookie = raw && req.unsignCookie(raw);
  return cookie && cookie.valid ? cookie.value : undefined;
}

function readFlow(db: DbLike, flow: string, now: number) {
  return db.get<Flow & { device_name: string }>(sql`
    SELECT flow.*, session.device_name
    FROM mobile_step_up_flows flow
    JOIN mobile_device_sessions session ON session.id = flow.session_id
    WHERE flow.flow_hash = ${hashToken(flow)} AND flow.started_at <= ${now} AND flow.expires_at > ${now}
  `);
}

function setCookie(req: FastifyRequest, reply: FastifyReply, name: string, value: string, path: string, expiresAt: number) {
  reply.setCookie(name, value, {
    path,
    httpOnly: true,
    signed: true,
    sameSite: "lax",
    secure: req.server.config.appUrl.startsWith("https://"),
    expires: new Date(expiresAt),
  });
}

/** A sign-in route can produce proof only after its interactive authentication has succeeded. */
export function markStepUpAuthentication(req: FastifyRequest, reply: FastifyReply, sessionToken: string, authenticationStartedAt: number) {
  const flow = signedCookie(req, FLOW_COOKIE);
  const pending = flow && readFlow(req.server.db, flow, Date.now());
  if (!flow || !pending || authenticationStartedAt < pending.started_at) return;
  setCookie(req, reply, PROOF_COOKIE, `${flow}.${hashToken(sessionToken)}`, API, pending.expires_at);
}

/** Only a browser that started this flow can ask the identity provider for fresh authentication. */
export function stepUpSsoStart(req: FastifyRequest, next: string) {
  const flow = signedCookie(req, FLOW_COOKIE);
  if (!flow) return false;
  const url = new URL(next, req.server.config.appUrl);
  return url.pathname === STEP_UP_PAGE && url.searchParams.get("flow") === flow && !!readFlow(req.server.db, flow, Date.now());
}

export function stepUpBrowser(req: FastifyRequest, reply: FastifyReply) {
  const input = parseBody(browserInput, req.body);
  if (req.headers.authorization || req.tokenScope || req.mobilePrincipal) throw unauthorized();
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
    throw new HttpError(415, "invalid_input", t("error.invalidInput"));
  if (req.headers.origin && req.headers.origin !== req.server.config.appUrl) throw new HttpError(403, "bad_origin", t("error.badOrigin"));
  reply.header("cache-control", "no-store");
  return req.server.db.transaction(
    (tx) => {
      const now = Date.now();
      const flow = readFlow(tx, input.flow, now);
      if (!flow || flow.code_hash || !acceptableCallback(req, flow.redirect_uri)) throw notFound();
      if (input.action === "details") return { deviceName: flow.device_name, actionClass: flow.action_class };
      const callback = new URL(flow.redirect_uri);
      callback.searchParams.set("state", flow.state);
      callback.searchParams.set("iss", req.server.config.appUrl);
      if (input.action === "cancel") {
        tx.run(sql`DELETE FROM mobile_step_up_flows WHERE flow_hash = ${flow.flow_hash}`);
        reply.clearCookie(FLOW_COOKIE, { path: "/api/auth" });
        reply.clearCookie(PROOF_COOKIE, { path: API });
        callback.searchParams.set("error", MOBILE_STEP_UP_DECLINED);
        return { redirectUrl: callback.href };
      }
      if (input.action === "sign-in") {
        setCookie(req, reply, FLOW_COOKIE, input.flow, "/api/auth", flow.expires_at);
        reply.clearCookie(PROOF_COOKIE, { path: API });
        return { ok: true };
      }

      const cookie = req.cookies[SESSION_COOKIE];
      const sessionHash = cookie && hashToken(cookie);
      const browser = sessionHash && browserSessionCredential(tx, sessionHash);
      if (
        !browser ||
        browser.user.id !== flow.user_id ||
        browser.authenticatedAt.getTime() < flow.started_at ||
        signedCookie(req, PROOF_COOKIE) !== `${input.flow}.${sessionHash}`
      )
        throw stepUpRequired(flow.action_class);

      const code = newToken();
      tx.run(sql`UPDATE mobile_step_up_flows SET code_hash = ${hashToken(code)} WHERE flow_hash = ${flow.flow_hash}`);
      reply.clearCookie(FLOW_COOKIE, { path: "/api/auth" });
      reply.clearCookie(PROOF_COOKIE, { path: API });
      callback.searchParams.set("code", code);
      return { redirectUrl: callback.href };
    },
    { behavior: "immediate" },
  );
}

export function exchangeStepUp(req: FastifyRequest, db: DbLike, { sessionId, user }: MobilePrincipal) {
  const input = parseBody(exchangeInput, req.body);
  if (!acceptableCallback(req, input.redirectUri)) throw invalidProof();
  const now = Date.now();
  const flow = db.get<Flow>(sql`SELECT * FROM mobile_step_up_flows WHERE code_hash = ${hashToken(input.code)}`);
  if (
    !flow ||
    flow.session_id !== sessionId ||
    flow.user_id !== user.id ||
    flow.redirect_uri !== input.redirectUri ||
    flow.started_at > now ||
    flow.expires_at <= now ||
    !timingSafeEqual(Buffer.from(s256(input.codeVerifier)), Buffer.from(flow.challenge))
  )
    throw invalidProof();

  // Keep the entire ceremony and grant within five minutes of starting it.
  db.run(sql`DELETE FROM mobile_step_up_flows WHERE flow_hash = ${flow.flow_hash}`);
  db.run(sql`
    INSERT INTO mobile_step_up_grants (session_id, user_id, action_class, authenticated_at, expires_at)
    VALUES (${sessionId}, ${user.id}, ${flow.action_class}, ${now}, ${flow.expires_at})
    ON CONFLICT (session_id, action_class) DO UPDATE SET authenticated_at = excluded.authenticated_at, expires_at = excluded.expires_at
  `);
  return { actionClass: flow.action_class, expiresAt: new Date(flow.expires_at).toISOString() };
}
