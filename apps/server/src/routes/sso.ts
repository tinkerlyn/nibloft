import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, or, sql } from "drizzle-orm";
import { ssoSettingsInput, t, type SsoSettingsInput } from "@nibloft/shared";
import { hashToken } from "../auth/tokens.js";
import { hashPassword } from "../auth/password.js";
import { invitations, users } from "../db/schema.js";
import { ssoIdentities } from "../db/sso-schema.js";
import type { DbLike } from "../db/index.js";
import { browserNeedsSetup } from "../first-run.js";
import { parseBody, requireAdmin } from "../http.js";
import { requestLocale } from "../i18n.js";
import { SSO_LINK_STATE_PREFIX, SSO_MAILBOX_STATE_PREFIX, type SsoIdentity } from "../sso.js";
import { guestsAllowed, isGuest } from "../guests.js";
import { invitationAcceptanceStatus, openInvitation, redeemInvitation } from "../invitations.js";
import { insertUser, type UserRow } from "../users.js";
import { stepUpSsoStart } from "../mobile/parity/account-admin/step-up.js";
import { startSession } from "./session-cookie.js";
import { audit, changedKeys, settingsTarget } from "../audit.js";
import { invitedTo } from "../project-sharing.js";
import { registerSsoLinkRoutes } from "./sso-link.js";
import { registerSsoMailboxRoutes } from "./sso-mailbox.js";

const STATE_COOKIE = "nibloft_sso";
const STATE_PATH = "/api/auth/sso";
/** The query can hold an invitation's token, which works until someone signs up with it: it stays out of the logs. */
const withoutQuery = {
  req: (req: FastifyRequest) => ({
    method: req.method,
    url: req.url.split("?", 1)[0],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  }),
};
type LoginFailure = "no_account" | "disabled" | "no_email" | "unverified_email" | "not_linked" | "failed";
type NewAccount = {
  input: Omit<Parameters<typeof insertUser>[1], "passwordHash" | "role">;
  role: UserRow["role"];
  invitationId?: string;
};

/** SSO settings, for administrators. */
export const ssoAdminRoutes: FastifyPluginAsync = async (app) => {
  const { sso } = app;

  app.get("/", async (req) => {
    requireAdmin(req);
    return { settings: sso.get() };
  });

  app.put("/", async (req) => {
    requireAdmin(req);
    const before = sso.get();
    const settings = sso.save(parseBody(ssoSettingsInput, req.body));
    audit(app.db, req, { action: "settings.changed", target: settingsTarget("sso"), details: { keys: changedKeys(before, settings) } });
    return { settings };
  });

  app.delete("/", async (req) => {
    requireAdmin(req);
    sso.remove();
    audit(app.db, req, { action: "settings.changed", target: settingsTarget("sso"), details: { removed: true } });
    return { ok: true };
  });

  // A new SCIM token replaces the old one; it is shown only now.
  app.post("/scim-token", async (req, reply) => {
    requireAdmin(req);
    const token = sso.newScimToken();
    audit(app.db, req, { action: "sso.scim_token_created" });
    if (req.mobilePrincipal) reply.header("nibloft-show-once", "token");
    return { token };
  });

  app.delete("/scim-token", async (req) => {
    requireAdmin(req);
    sso.removeScimToken();
    audit(app.db, req, { action: "sso.scim_token_removed" });
    return { ok: true };
  });
};

/** Signing in through the provider: off to it, and back. */
export const ssoLoginRoutes: FastifyPluginAsync = async (app) => {
  const { db, sso } = app;
  const linkCallback = registerSsoLinkRoutes(app);
  const mailboxCallback = registerSsoMailboxRoutes(app);
  const secure = app.config.appUrl.startsWith("https://");
  const back = (reply: FastifyReply, error: string) =>
    reply.redirect(`/login?sso_error=${error}`);

  app.get<{ Querystring: { next?: string; invite?: string } }>(
    "/start",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } }, logSerializers: withoutQuery },
    async (req, reply) => {
      const next = safeNext(req.query.next);
      const freshSince = stepUpSsoStart(req, next) ? Date.now() : undefined;
      const { url, state, nonce, verifier, revision } = await sso.begin(freshSince !== undefined);
      const invite =
        typeof req.query.invite === "string"
          ? req.query.invite.slice(0, 200)
          : undefined;
      reply.setCookie(
        STATE_COOKIE,
        JSON.stringify({ state, nonce, verifier, revision, next, invite, freshSince }),
        {
          path: STATE_PATH,
          httpOnly: true,
          sameSite: "lax",
          secure,
          signed: true,
          maxAge: 10 * 60,
        },
      );
      return reply.redirect(url);
    },
  );

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>(
    "/callback",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      if (typeof req.query.state === "string" && req.query.state.startsWith(SSO_LINK_STATE_PREFIX)) {
        return linkCallback(req, reply);
      }
      if (typeof req.query.state === "string" && req.query.state.startsWith(SSO_MAILBOX_STATE_PREFIX)) {
        return mailboxCallback(req, reply);
      }
      const raw = req.cookies[STATE_COOKIE];
      reply.clearCookie(STATE_COOKIE, { path: STATE_PATH });
      const unsigned = raw ? req.unsignCookie(raw) : null;
      let saved: {
        state: string;
        nonce: string;
        verifier: string;
        revision: string;
        next: string;
        invite?: string;
        freshSince?: number;
      } | null = null;
      try {
        saved =
          unsigned?.valid && unsigned.value ? JSON.parse(unsigned.value) : null;
      } catch {
        saved = null;
      }
      if (req.query.error) return back(reply, "denied");
      if (!saved || !saved.revision || !req.query.code || req.query.state !== saved.state)
        return back(reply, "expired");
      const { next, revision, invite, freshSince } = saved;
      let who: SsoIdentity;
      try {
        who = await sso.finish(req.query.code, saved);
      } catch (err) {
        req.log.warn({ err }, "SSO sign-in failed");
        return back(reply, "failed");
      }
      const signIn = (found: UserRow, provider: SsoSettingsInput) => {
        startSession(app, reply, found.id, provider.sessionHours * 3600_000, provider.issuer, stepUpSsoStart(req, next) ? freshSince : undefined);
        audit(db, req, { action: "auth.login", actor: found, details: { method: "sso" } });
        return found;
      };
      // Check the settings revision under the same write lock as linking or starting a session.
      let found = db.transaction((tx) => {
        const provider = sso.callbackConfig(revision);
        if (!provider) return "failed";
        const result = account(tx, provider, who, invite, req);
        return typeof result === "string" || "input" in result ? result : signIn(result, provider);
      }, { behavior: "immediate" });
      let landsOn: string | undefined;
      if (typeof found !== "string" && "input" in found) {
        const { input, invitationId, role } = found;
        // Hash outside the transaction, then recheck the account and redeem the same invitation under the write lock.
        const passwordHash = await hashPassword(randomBytes(32).toString("hex"));
        found = db.transaction((tx) => {
          const provider = sso.callbackConfig(revision);
          if (!provider) return "failed";
          if (browserNeedsSetup(tx) || linkedAccount(tx, who) || accountsByEmail(tx, input.email).length) return "no_account";
          if (role === "guest" && !guestsAllowed(tx)) return "no_account";
          // As with a password, the link followed proves the mailbox only if it is the one mailed for this invitation.
          const user = invitationId
            ? redeemInvitation(db, invitationId, { ...input, passwordHash }, invite && hashToken(invite))
            : insertUser(tx, { ...input, passwordHash, role });
          if (!user) return "no_account";
          bindIdentity(tx, user.id, who);
          if (invitationId) landsOn = invitedTo(tx, tx.select().from(invitations).where(eq(invitations.id, invitationId)).get()!).pageId;
          audit(tx, req, { action: "account.created", actor: user, details: { via: "sso", role: user.role, invited: !!invitationId } });
          return signIn(user, provider);
        }, { behavior: "immediate" });
      }
      if (typeof found === "string") {
        audit(db, req, { action: "auth.login_failed", actor: null, details: { email: who.email, method: "sso", reason: found } });
        return back(reply, found);
      }
      return reply.redirect(next === "/" && landsOn ? `/page/${landsOn}` : next);
    },
  );

  /** Resolve or link an existing account, or plan enrollment once a password placeholder is ready. */
  function account(
    db: DbLike,
    c: SsoSettingsInput,
    who: SsoIdentity,
    inviteToken: string | undefined,
    req: FastifyRequest,
  ): UserRow | LoginFailure | NewAccount {
    const disabled = (user: UserRow) => user.disabled || (isGuest(user) && !guestsAllowed(db));
    const linked = linkedAccount(db, who);
    if (linked) return disabled(linked) ? "disabled" : linked;
    if (!who.email) return "no_email";
    if (who.emailVerified !== true && !(who.emailVerified === null && c.trustProviderEmail)) return "unverified_email";
    const [existing, other] = accountsByEmail(db, who.email);
    if (other) return "not_linked";
    if (existing) {
      if (!c.linkByEmail || !existing.emailVerified) return "not_linked";
      if (existing.ssoSubject !== null || db.select().from(ssoIdentities).where(eq(ssoIdentities.userId, existing.id)).get()) return "not_linked";
      if (disabled(existing)) return "disabled";
      bindIdentity(db, existing.id, who);
      return existing;
    }

    // The local first administrator must exist before a provider can enroll an account.
    if (browserNeedsSetup(db)) return "no_account";
    // An invitation: the link followed, or one sent to this address.
    const open = openInvitation();
    const inviteHash = inviteToken && hashToken(inviteToken);
    const inv =
      (inviteHash &&
        db
          .select()
          .from(invitations)
          .where(and(or(eq(invitations.tokenHash, inviteHash), eq(invitations.emailTokenHash, inviteHash)), open))
          .get()) ||
      db
        .select()
        .from(invitations)
        .where(and(sql`lower(${invitations.email}) = ${who.email}`, open))
        .get();
    const matching = inv && (!inv.email || inv.email.toLowerCase() === who.email) ? inv : undefined;
    const status = matching && invitationAcceptanceStatus(db, matching);
    const usable = status === "usable" ? matching : undefined;
    const domain = who.email.split("@")[1]!;
    const allowed =
      !!usable ||
      c.signup === "anyone" ||
      (c.signup === "domains" && c.domains.includes(domain));
    if (!allowed) return "no_account";
    // Without an invitation, people arrive as the administrator chose: members, or guests who see nothing yet.
    const role = usable?.role ?? c.signupRole;
    if (role === "guest" && !guestsAllowed(db)) return "no_account";
    return {
      input: {
        name: who.name ?? who.email.split("@")[0]!,
        email: who.email,
        emailVerified: true,
        locale: requestLocale(req),
      },
      role,
      invitationId: usable?.id,
    };
  }
};

function linkedAccount(db: DbLike, { issuer, subject }: SsoIdentity) {
  return db.select({ user: users }).from(ssoIdentities)
    .innerJoin(users, eq(users.id, ssoIdentities.userId))
    .where(and(eq(ssoIdentities.issuer, issuer), eq(ssoIdentities.subject, subject)))
    .get()?.user;
}

function accountsByEmail(db: DbLike, email: string) {
  return db.select().from(users).where(sql`lower(${users.email}) = ${email}`).limit(2).all();
}

function bindIdentity(db: DbLike, userId: string, { issuer, subject }: SsoIdentity) {
  db.insert(ssoIdentities).values({ userId, issuer, subject }).run();
}

/** With SSO on and passwords off, only administrators still sign in with one. */
export function passwordAllowed(
  app: { sso: { config(): { passwordLogin: boolean } | null } },
  role: string,
): boolean {
  const c = app.sso.config();
  return !c || c.passwordLogin || role === "admin";
}

export const ssoOnlyMessage = () => t("sso.passwordOff");

/** Where to go after signing in: a path of this site, never another one ("//host" and "/\\host" lead elsewhere). */
export function safeNext(next: unknown): string {
  if (typeof next !== "string" || !/^\/(?![/\\])/.test(next) || /[\\\r\n\t]/.test(next)) return "/";
  try {
    const url = new URL(next, "http://nibloft.invalid");
    return url.origin === "http://nibloft.invalid" ? url.pathname + url.search + url.hash : "/";
  } catch {
    return "/";
  }
}
