import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { t, twoFactorCodeInput, twoFactorPasswordInput, type SsoLinkStatus } from "@nibloft/shared";
import { z } from "zod";
import { audit } from "../audit.js";
import { verifyPassword } from "../auth/password.js";
import { sharedPasswordAttempts, sharedTwoFactorAttempts } from "../auth/password-attempts.js";
import { browserSessionCredential, SESSION_COOKIE } from "../auth/sessions.js";
import { hashToken, newToken } from "../auth/tokens.js";
import type { DbLike } from "../db/index.js";
import { ssoIdentities } from "../db/sso-schema.js";
import { guestsAllowed, isGuest } from "../guests.js";
import { HttpError, parseBody, unauthorized } from "../http.js";
import type { Sso, SsoIdentity } from "../sso.js";
import type { UserRow } from "../users.js";
import { useCode } from "./two-factor.js";

const LINK_MS = 5 * 60_000;
const MAX_PENDING = 1000;
const startInput = twoFactorPasswordInput.extend({
  code: twoFactorCodeInput.shape.code.optional(),
  revision: z.string().min(1).max(100),
}).strict();
const reviewInput = z.object({ confirmation: z.string().length(43), accept: z.boolean() }).strict();
type CallbackRequest = FastifyRequest<{ Querystring: { code?: string; state?: string; error?: string } }>;
type Flow = {
  userId: string;
  credentials: string;
  revision: string;
  expiresAt: number;
  step:
    | { kind: "starting" }
    | { kind: "authorize"; request: Awaited<ReturnType<Sso["begin"]>>; freshSince: number }
    | { kind: "exchanging" }
    | { kind: "review"; confirmation: string; identity: SsoIdentity };
};

const expired = () => new HttpError(409, "sso_link_expired", t("sso.link.expired"));
const conflict = () => new HttpError(409, "sso_link_conflict", t("sso.link.conflict"));
const slowDown = () => new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
const credentialVersion = (user: UserRow) => hashToken(JSON.stringify([user.passwordHash, user.totpSecret, user.role]));

/** Link proofs belong to one browser session and one server process. A restart discards them. */
export function registerSsoLinkRoutes(app: FastifyInstance) {
  const { db, sso } = app;
  const flows = new Map<string, Flow>();
  const passwordAttempt = sharedPasswordAttempts(db);
  const codeAttempt = sharedTwoFactorAttempts(db);

  function browser(req: FastifyRequest) {
    const cookie = req.cookies[SESSION_COOKIE];
    if (!cookie || !req.user || req.headers.authorization || req.tokenScope || req.mobilePrincipal) return null;
    const key = hashToken(cookie);
    const session = browserSessionCredential(db, key);
    if (session?.user.id !== req.user.id) return null;
    return { key, ...session };
  }

  function localUser(store: DbLike, key: string, flow: Flow) {
    const session = browserSessionCredential(store, key);
    if (session?.authSource !== "local" || session.user.id !== flow.userId ||
      credentialVersion(session.user) !== flow.credentials || (isGuest(session.user) && !guestsAllowed(store))) return null;
    return session.user;
  }

  function current(key: string, flow: Flow) {
    return flows.get(key) === flow && flow.expiresAt > Date.now() && !!sso.callbackConfig(flow.revision);
  }

  function binding(store: DbLike, userId: string) {
    return store.select({ userId: ssoIdentities.userId }).from(ssoIdentities).where(eq(ssoIdentities.userId, userId)).get();
  }

  app.get("/link", async (req, reply): Promise<SsoLinkStatus | null> => {
    reply.header("cache-control", "no-store");
    const session = browser(req);
    if (!session) throw unauthorized();
    const provider = sso.linkProvider();
    if (!provider) return null;
    const linked = !!binding(db, session.user.id);
    const flow = flows.get(session.key);
    const step = flow?.step;
    const review = !linked && flow && step?.kind === "review" && current(session.key, flow) && localUser(db, session.key, flow)
      ? {
          confirmation: step.confirmation, issuer: step.identity.issuer, subject: step.identity.subject,
          email: step.identity.email, expiresAt: flow.expiresAt,
        }
      : null;
    return { provider, linked, localSession: session.authSource === "local", twoFactor: !!session.user.totpSecret, review };
  });

  app.post("/link/start", { preHandler: app.passwordLoginLimit }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const session = browser(req);
    if (session?.authSource !== "local") throw unauthorized();
    const { user, key } = session;
    const input = parseBody(startInput, req.body);
    if (sso.linkProvider()?.revision !== input.revision) throw expired();
    if (binding(db, user.id)) throw conflict();
    const now = Date.now();
    for (const [id, flow] of flows) if (flow.expiresAt <= now) flows.delete(id);
    if (flows.size >= MAX_PENDING && !flows.has(key)) throw slowDown();
    const releasePassword = passwordAttempt(req.ip, user.email, user.id);
    if (!releasePassword) throw slowDown();
    const flow: Flow = {
      userId: user.id, credentials: credentialVersion(user), revision: input.revision,
      expiresAt: now + LINK_MS, step: { kind: "starting" },
    };
    flows.set(key, flow);
    try {
      if (!(await verifyPassword(user.passwordHash, input.password))) {
        throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
      }
      releasePassword();
      db.transaction((tx) => {
        const account = localUser(tx, key, flow);
        if (!account || !current(key, flow)) throw expired();
        if (!account.totpSecret) return;
        const releaseCode = codeAttempt(account.id);
        if (!releaseCode) throw slowDown();
        if (!input.code || !useCode(app, account, input.code)) throw new HttpError(400, "bad_code", t("twoFactor.badCode"));
        releaseCode();
      }, { behavior: "immediate" });
      const request = await sso.begin(true, flow.revision);
      if (!current(key, flow) || !localUser(db, key, flow)) throw expired();
      if (!["https:", "http:"].includes(new URL(request.url).protocol)) throw expired();
      flow.step = { kind: "authorize", request, freshSince: Date.now() };
      return { url: request.url };
    } catch (error) {
      if (flows.get(key) === flow) flows.delete(key);
      throw error;
    }
  });

  app.post("/link/confirm", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const session = browser(req);
    if (session?.authSource !== "local") throw unauthorized();
    const { confirmation, accept } = parseBody(reviewInput, req.body);
    const { key } = session;
    const flow = flows.get(key);
    const step = flow?.step;
    if (!flow || step?.kind !== "review" || step.confirmation !== confirmation) throw expired();
    const active = current(key, flow);
    flows.delete(key);
    if (!accept) return { ok: true };
    if (!active) throw expired();
    db.transaction((tx) => {
      const account = localUser(tx, key, flow);
      if (!account || !sso.callbackConfig(flow.revision) || flow.expiresAt <= Date.now()) throw expired();
      const { issuer, subject } = step.identity;
      const result = tx.insert(ssoIdentities).values({ userId: account.id, issuer, subject }).onConflictDoNothing().run();
      if (result.changes !== 1) throw conflict();
      audit(tx, req, { action: "sso.identity_linked", actor: account }, { atomic: true });
    }, { behavior: "immediate" });
    return { ok: true };
  });

  return async (req: CallbackRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const back = (status: "review" | "failed") => reply.redirect(`/account/security?ssoLink=${status}`);
    const session = browser(req);
    if (session?.authSource !== "local") return back("failed");
    const { key } = session;
    const flow = flows.get(key);
    const step = flow?.step;
    if (!flow || step?.kind !== "authorize" || step.request.state !== req.query.state) return back("failed");
    // Consume this authorization before the exchange. A concurrent callback cannot reach the token endpoint.
    flow.step = { kind: "exchanging" };
    try {
      if (req.query.error || typeof req.query.code !== "string" ||
        !current(key, flow) || !localUser(db, key, flow)) return back("failed");
      const identity = await sso.finish(req.query.code, { ...step.request, freshSince: step.freshSince }, 0);
      if (!current(key, flow) || !localUser(db, key, flow)) return back("failed");
      flow.step = { kind: "review", confirmation: newToken(), identity };
      return back("review");
    } catch {
      return back("failed");
    } finally {
      if (flow.step.kind !== "review" && flows.get(key) === flow) flows.delete(key);
    }
  };
}
