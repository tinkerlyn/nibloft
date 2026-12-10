import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { ssoSettingsInput, t } from "@nibloft/shared";
import { hashToken } from "../auth/tokens.js";
import { invitations, users } from "../db/schema.js";
import { parseBody, requireAdmin } from "../http.js";
import { requestLocale } from "../i18n.js";
import type { SsoIdentity } from "../sso.js";
import { grantInvitedPage, guestInvitationUsable, guestsAllowed, isGuest } from "../guests.js";
import { createUser, type UserRow } from "../users.js";
import { stepUpSsoStart } from "../mobile/parity/account-admin/step-up.js";
import { startSession } from "./session-cookie.js";
import { audit, changedKeys, settingsTarget } from "../audit.js";

const STATE_COOKIE = "nibloft_sso";
const STATE_PATH = "/api/auth/sso";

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
  app.post("/scim-token", async (req) => {
    requireAdmin(req);
    const token = sso.newScimToken();
    audit(app.db, req, { action: "sso.scim_token_created" });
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
  const secure = app.config.appUrl.startsWith("https://");
  const back = (reply: FastifyReply, error: string) =>
    reply.redirect(`/login?sso_error=${error}`);

  app.get<{ Querystring: { next?: string; invite?: string } }>(
    "/start",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const next = safeNext(req.query.next);
      const freshSince = stepUpSsoStart(req, next) ? Date.now() : undefined;
      const { url, state, nonce, verifier } = await sso.begin(freshSince !== undefined);
      const invite =
        typeof req.query.invite === "string"
          ? req.query.invite.slice(0, 200)
          : undefined;
      reply.setCookie(
        STATE_COOKIE,
        JSON.stringify({ state, nonce, verifier, next, invite, freshSince }),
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
      const raw = req.cookies[STATE_COOKIE];
      reply.clearCookie(STATE_COOKIE, { path: STATE_PATH });
      const unsigned = raw ? req.unsignCookie(raw) : null;
      let saved: {
        state: string;
        nonce: string;
        verifier: string;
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
      if (!saved || !req.query.code || req.query.state !== saved.state)
        return back(reply, "expired");
      const provider = sso.config();
      if (!provider) return back(reply, "failed");
      const sameProvider = () => {
        const current = sso.config();
        return current?.issuer === provider.issuer && current.clientId === provider.clientId;
      };
      let who: SsoIdentity;
      try {
        who = await sso.finish(req.query.code, saved.nonce, saved.verifier, saved.freshSince);
      } catch (err) {
        req.log.warn({ err }, "SSO sign-in failed");
        return back(reply, "failed");
      }
      if (!sameProvider()) return back(reply, "failed");
      const found = await account(who, saved.invite, requestLocale(req), req);
      if (typeof found === "string") {
        audit(db, req, { action: "auth.login_failed", actor: null, details: { email: who.email ?? null, method: "sso", reason: found } });
        return back(reply, found);
      }
      if (!sameProvider()) return back(reply, "failed");
      startSession(app, reply, found.id, sso.config()!.sessionHours * 3600_000, provider.issuer, stepUpSsoStart(req, saved.next) ? saved.freshSince : undefined);
      audit(db, req, { action: "auth.login", actor: found, details: { method: "sso" } });
      return reply.redirect(saved.next);
    },
  );

  /** The account for whoever signed in: already linked, found by address, invited, or made. */
  async function account(
    who: SsoIdentity,
    inviteToken: string | undefined,
    locale: ReturnType<typeof requestLocale>,
    req: FastifyRequest,
  ): Promise<UserRow | "no_account" | "disabled" | "no_email" | "unverified_email" | "not_linked"> {
    const c = sso.config()!;
    const disabled = (user: UserRow) => user.disabled || (isGuest(user) && !guestsAllowed(db));
    const linked = db.select().from(users).where(eq(users.ssoSubject, who.subject)).get();
    if (linked) return disabled(linked) ? "disabled" : linked;
    if (!who.email) return "no_email";
    if (who.emailVerified !== true && !(who.emailVerified === null && c.trustProviderEmail)) return "unverified_email";
    const existing = db.select().from(users).where(sql`lower(${users.email}) = ${who.email}`).get();
    if (existing) {
      if (!c.linkByEmail || !existing.emailVerified) return "not_linked";
      if (existing.ssoSubject) return "no_account";
      if (disabled(existing)) return "disabled";
      return db.update(users).set({ ssoSubject: who.subject }).where(eq(users.id, existing.id)).returning().get();
    }

    // An invitation: the link followed, or one sent to this address.
    const now = new Date();
    const open = and(
      isNull(invitations.usedAt),
      gt(invitations.expiresAt, now),
    );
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
    const usable =
      inv &&
      (!inv.email || inv.email.toLowerCase() === who.email) &&
      guestInvitationUsable(db, inv)
        ? inv
        : undefined;
    const domain = who.email.split("@")[1]!;
    const allowed =
      !!usable ||
      c.signup === "anyone" ||
      (c.signup === "domains" && c.domains.includes(domain));
    if (!allowed) return "no_account";
    // Without an invitation, people arrive as the administrator chose: members, or guests who see nothing yet.
    const role = usable?.role ?? c.signupRole;
    if (role === "guest" && !guestsAllowed(db)) return "no_account";
    if (usable) {
      const claimed = db
        .update(invitations)
        .set({ usedAt: now })
        .where(and(eq(invitations.id, usable.id), isNull(invitations.usedAt)))
        .run();
      if (claimed.changes === 0) return "no_account";
    }
    // No password anyone knows: this account signs in through the provider.
    const created = await createUser(db, {
      name: who.name ?? who.email.split("@")[0]!,
      email: who.email,
      emailVerified: true,
      password: randomBytes(32).toString("hex"),
      role,
      locale,
      ssoSubject: who.subject,
    });
    if (usable) {
      db.update(invitations)
        .set({ usedBy: created.id })
        .where(eq(invitations.id, usable.id))
        .run();
      grantInvitedPage(db, usable, created.id);
    }
    audit(db, req, { action: "account.created", actor: created, details: { via: "sso", role, invited: !!usable } });
    return created;
  }
};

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
