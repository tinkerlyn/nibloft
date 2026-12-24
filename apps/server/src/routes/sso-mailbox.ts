import { and, eq, gt } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { t, tIn, type SsoMailboxStatus } from "@nibloft/shared";
import { z } from "zod";
import { hasVerifiedMailbox } from "../auth/account-mailbox.js";
import { mailboxRequestLimiter } from "../auth/password-attempts.js";
import { browserSessionCredential, SESSION_COOKIE } from "../auth/sessions.js";
import { hashToken, newToken } from "../auth/tokens.js";
import type { DbLike } from "../db/index.js";
import { emailChanges } from "../db/schema.js";
import { ssoIdentities } from "../db/sso-schema.js";
import { guestsAllowed, isGuest } from "../guests.js";
import { HttpError, parseBody, unauthorized } from "../http.js";
import { SSO_MAILBOX_STATE_PREFIX, type Sso } from "../sso.js";
import { toPublicUser } from "../users.js";

const FLOW_MS = 5 * 60_000;
export const EMAIL_LINK_MS = 60 * 60_000;
const MAX_PENDING = 1000;
const startInput = z.strictObject({ revision: z.string().min(1).max(100) });
type CallbackRequest = FastifyRequest<{ Querystring: { code?: string; state?: string; error?: string } }>;
type Failure = "failed" | "other_identity" | "mail_failed";
type Flow = {
  userId: string;
  email: string;
  issuer: string;
  subject: string;
  revision: string;
  expiresAt: number;
  /** Set once the provider's address is known, and taken by the first callback. */
  request?: Awaited<ReturnType<Sso["begin"]>> & { freshSince: number };
};

/**
 * Someone without a password of their own proves their mailbox: a fresh sign-in at the provider, as the identity this
 * account already has, stands in for the password. Then a link goes to the account's current address, and only following
 * that link proves the mailbox (`POST /api/auth/confirm-email`). What the provider says about the address counts for nothing.
 *
 * A request belongs to one browser session and one server process. A restart discards it.
 */
export function registerSsoMailboxRoutes(app: FastifyInstance) {
  const { db, sso, mailer } = app;
  const flows = new Map<string, Flow>();
  const request = mailboxRequestLimiter();

  function browser(req: FastifyRequest) {
    const cookie = req.cookies[SESSION_COOKIE];
    if (!cookie || !req.user || req.headers.authorization || req.tokenScope || req.mobilePrincipal) return null;
    const key = hashToken(cookie);
    const user = account(db, key);
    return user?.id === req.user.id ? { key, user } : null;
  }

  function account(store: DbLike, key: string) {
    const user = browserSessionCredential(store, key)?.user;
    return user && !(isGuest(user) && !guestsAllowed(store)) ? user : null;
  }

  const identityOf = (store: DbLike, userId: string) => store.select().from(ssoIdentities).where(eq(ssoIdentities.userId, userId)).get();

  /** The account behind this request, while its session, address, identity and the provider's settings are as they were. */
  function current(store: DbLike, key: string, flow: Flow) {
    if (flows.get(key) !== flow || flow.expiresAt <= Date.now() || !sso.callbackConfig(flow.revision)) return null;
    const user = account(store, key);
    if (user?.id !== flow.userId || user.email !== flow.email) return null;
    const identity = identityOf(store, user.id);
    return identity?.issuer === flow.issuer && identity.subject === flow.subject ? user : null;
  }

  app.get("/mailbox", { exposeHeadRoute: false }, async (req, reply): Promise<SsoMailboxStatus | null> => {
    reply.header("cache-control", "no-store");
    const session = browser(req);
    if (!session) throw unauthorized();
    const { user } = session;
    const provider = sso.linkProvider();
    if (!provider || !identityOf(db, user.id)) return null;
    const pending = db
      .select({ userId: emailChanges.userId })
      .from(emailChanges)
      .where(and(eq(emailChanges.userId, user.id), eq(emailChanges.confirmOnly, true), gt(emailChanges.expiresAt, new Date())))
      .get();
    return { provider, email: user.email, verified: hasVerifiedMailbox(db, user), mailEnabled: mailer.enabled(), linkSent: !!pending };
  });

  app.post("/mailbox/start", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    const session = browser(req);
    if (!session) throw unauthorized();
    const { key, user } = session;
    const { revision } = parseBody(startInput, req.body);
    const provider = sso.linkProvider();
    if (!provider) throw new HttpError(404, "sso_off", t("sso.off"));
    if (provider.revision !== revision) throw new HttpError(409, "sso_changed", t("sso.errorExpired"));
    const identity = identityOf(db, user.id);
    if (!identity) throw new HttpError(409, "sso_not_linked", t("sso.mailbox.notLinked"));
    if (!mailer.enabled()) throw new HttpError(400, "mail_off", t("mail.notConfigured"));
    if (hasVerifiedMailbox(db, user)) throw new HttpError(409, "mailbox_verified", t("account.emailConfirmed"));
    const now = Date.now();
    for (const [id, flow] of flows) if (flow.expiresAt <= now) flows.delete(id);
    if ((flows.size >= MAX_PENDING && !flows.has(key)) || !request(user.id)) {
      throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    }
    const { issuer, subject } = identity;
    const flow: Flow = { userId: user.id, email: user.email, issuer, subject, revision, expiresAt: now + FLOW_MS };
    flows.set(key, flow);
    try {
      const started = await sso.begin(true, revision, SSO_MAILBOX_STATE_PREFIX);
      if (!current(db, key, flow) || !["https:", "http:"].includes(new URL(started.url).protocol)) {
        throw new HttpError(409, "sso_changed", t("sso.errorExpired"));
      }
      flow.request = { ...started, freshSince: Date.now() };
      return { url: started.url };
    } catch (error) {
      if (flows.get(key) === flow) flows.delete(key);
      throw error;
    }
  });

  return async (req: CallbackRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const back = (failure?: Failure) => reply.redirect(`/account/profile?confirmMailbox=1${failure ? `&mailbox=${failure}` : ""}`);
    const key = browser(req)?.key;
    const flow = key && flows.get(key);
    const pending = flow && flow.request;
    if (!key || !flow || !pending || pending.state !== req.query.state) return back("failed");
    // Take this authorization before the exchange. A concurrent callback cannot reach the token endpoint or send a message.
    flow.request = undefined;
    try {
      if (req.query.error || typeof req.query.code !== "string" || !current(db, key, flow)) return back("failed");
      const identity = await sso.finish(req.query.code, pending, 0);
      if (identity.issuer !== flow.issuer || identity.subject !== flow.subject) return back("other_identity");
      const user = current(db, key, flow);
      if (!user) return back("failed");
      const token = newToken();
      const { locale } = toPublicUser(user);
      try {
        await mailer.send({
          to: flow.email,
          subject: tIn(locale, "mail.confirmEmailSubject"),
          text: tIn(locale, "mail.confirmEmailBody"),
          action: { label: tIn(locale, "account.confirmEmail"), url: `${app.config.appUrl}/confirm-email#${token}` },
          footer: tIn(locale, "mail.confirmEmailFooter"),
        });
      } catch {
        // The provider can echo the message, including the link, in an error.
        req.log.warn("Couldn't send an e-mail address confirmation");
        return back("mail_failed");
      }
      const stored = db.transaction(
        (tx) => {
          if (!current(tx, key, flow)) return false;
          const values = { email: flow.email, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + EMAIL_LINK_MS), confirmOnly: true };
          tx.insert(emailChanges)
            .values({ userId: flow.userId, ...values })
            .onConflictDoUpdate({ target: emailChanges.userId, set: values })
            .run();
          return true;
        },
        { behavior: "immediate" },
      );
      return back(stored ? undefined : "failed");
    } catch (err) {
      req.log.warn({ err }, "Confirming an e-mail address through SSO failed");
      return back("failed");
    } finally {
      if (flows.get(key) === flow) flows.delete(key);
    }
  };
}
