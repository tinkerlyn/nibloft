import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { AVATAR_MAX_BYTES, confirmEmailInput, deleteMeInput, loginInput, sidebarInput, t, tIn, updateMeInput } from "@nibloft/shared";
import { and, eq, gt } from "drizzle-orm";
import { hasVerifiedMailbox, verifyAccountMailbox } from "../auth/account-mailbox.js";
import { loginDevice, rememberLoginDevice } from "../auth/login-device.js";
import { burnPasswordCheck, hashPassword, verifyPassword } from "../auth/password.js";
import { sharedPasswordAttempts } from "../auth/password-attempts.js";
import { browserSessionCredential, deleteSession, deleteUserSessions, SESSION_COOKIE } from "../auth/sessions.js";
import { hashToken, newToken } from "../auth/tokens.js";
import { emailChanges, teamMembers, users } from "../db/schema.js";
import { HttpError, parseBody, requireUser, unauthorized } from "../http.js";
import { assertEmailAvailable, revokeAccountLinks, toPublicUser } from "../users.js";
import { imageExtension } from "../images.js";
import { shrinkPicture } from "../image-variants.js";
import { changeLocalImage } from "../image-storage.js";
import { clearSessionCookie, startSession } from "./session-cookie.js";
import { guestsAllowed, guestsOff, isGuest } from "../guests.js";
import { passwordAllowed, ssoOnlyMessage } from "./sso.js";
import { EMAIL_LINK_MS } from "./sso-mailbox.js";
import { startTwoFactorChallenge } from "./two-factor.js";
import { recheckMobileAccess } from "../mobile/access.js";
import { deleteAccount } from "../mobile/parity/account-admin/delete-account.js";
import { mobileProfileInput } from "../mobile/parity/account-admin/inputs.js";
import { normalizeSidebar } from "../mobile/parity/account-admin/preferences.js";
import { audit } from "../audit.js";
import { clientPolicyRoutes } from "../client-policy.js";
import { endMemberInvitation } from "../team-invitations.js";
import { browserTeamInvitationRoutes } from "./team-invitations.js";
import { browserTeamDiscoveryRoutes } from "./team-discovery.js";

export const authRoutes: FastifyPluginAsync = async (app) => {
  await app.register(clientPolicyRoutes);
  await app.register(browserTeamInvitationRoutes);
  await app.register(browserTeamDiscoveryRoutes);
  const startAttempt = sharedPasswordAttempts(app.db);

  app.post("/login", { preHandler: app.passwordLoginLimit }, async (req, reply) => {
    const authenticationStartedAt = Date.now();
    const input = parseBody(loginInput, req.body);
    const user = app.db.select().from(users).where(eq(users.email, input.email)).get();
    const device = user && loginDevice(app, req, user.id);
    const releaseAttempt = startAttempt(req.ip, input.email, user?.id, device);
    if (!releaseAttempt) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    if (!user) await burnPasswordCheck(input.password);
    const matched = !!user && (await verifyPassword(user.passwordHash, input.password));
    if (!matched || !user) {
      audit(app.db, req, { action: "auth.login_failed", actor: user ?? null, details: { email: input.email, reason: "bad_credentials" } });
      throw new HttpError(401, "bad_credentials", t("error.badCredentials"));
    }
    releaseAttempt();
    const refused = (reason: string) => audit(app.db, req, { action: "auth.login_failed", actor: user, details: { email: input.email, reason } });
    if (user.disabled) {
      refused("disabled");
      throw new HttpError(403, "disabled", t("error.accountDisabled"));
    }
    if (!passwordAllowed(app, user.role)) {
      refused("sso_only");
      throw new HttpError(403, "sso_only", ssoOnlyMessage());
    }
    if (isGuest(user) && !guestsAllowed(app.db)) {
      refused("guests_off");
      throw guestsOff();
    }
    // The password alone is not enough: the code from the authenticator app comes next (POST /login/2fa).
    if (user.totpSecret) {
      startTwoFactorChallenge(app, reply, user.id);
      return { twoFactorRequired: true };
    }
    startSession(app, reply, user.id, undefined, "local", authenticationStartedAt);
    rememberLoginDevice(app, req, reply, user.id);
    audit(app.db, req, { action: "auth.login", actor: user, details: { method: "password" } });
    return { user: toPublicUser(user) };
  });

  app.post("/logout", async (req, reply) => {
    if (req.user) audit(app.db, req, { action: "auth.logout" });
    const token = req.cookies[SESSION_COOKIE];
    if (token) deleteSession(app.db, token);
    clearSessionCookie(app, reply);
    return { ok: true };
  });

  app.post("/logout-everywhere", async (req, reply) => {
    const user = requireUser(req);
    if (!req.mobilePrincipal && (!req.cookies[SESSION_COOKIE] || req.tokenScope)) throw unauthorized();
    app.db.transaction((tx) => {
      if (req.mobilePrincipal) recheckMobileAccess(tx, req);
      deleteUserSessions(tx, user.id, req, "signed_out_everywhere");
      audit(tx, req, { action: "auth.logout", details: { everywhere: true } }, { atomic: true });
    }, { behavior: "immediate" });
    clearSessionCookie(app, reply);
    app.collab.closeEndedSessions(user.id);
    return { ok: true };
  });

  app.get("/me", async (req) => ({ user: toPublicUser(requireUser(req)) }));

  /** Items to hide from one's sidebar (My account › Appearance). */
  app.put("/me/sidebar", async (req) => {
    const user = requireUser(req);
    const { hidden } = parseBody(sidebarInput, req.body);
    const updated = app.db.update(users).set({ sidebarHidden: normalizeSidebar(hidden) }).where(eq(users.id, user.id)).returning().get();
    return { user: toPublicUser(updated) };
  });

  app.patch("/me", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody<ReturnType<typeof updateMeInput.parse>>(req.mobilePrincipal ? mobileProfileInput : updateMeInput, req.body);
    const mailEnabled = app.mailer.enabled();
    const confirmingCurrentEmail = mailEnabled && (!user.emailVerified || (input.currentPassword && !hasVerifiedMailbox(app.db, user)));
    const email = input.email === user.email && !confirmingCurrentEmail ? undefined : input.email;
    if (email || input.newPassword) {
      if (!input.currentPassword || !(await verifyPassword(user.passwordHash, input.currentPassword))) {
        throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
      }
    }
    const set: Partial<typeof users.$inferInsert> = {};
    if (input.name !== undefined) set.name = input.name;
    if (input.locale !== undefined) set.locale = input.locale;
    if (input.dateOrder !== undefined) set.dateOrder = input.dateOrder;
    if (input.newPassword) set.passwordHash = await hashPassword(input.newPassword);
    const db = app.db;
    if (email) assertEmailAvailable(db, user.id, email);
    const token = email && mailEnabled ? newToken() : undefined;
    if (email && token) {
      const locale = input.locale ?? toPublicUser(user).locale;
      await app.mailer.send({
        to: email,
        subject: tIn(locale, "mail.confirmEmailSubject"),
        text: tIn(locale, "mail.confirmEmailBody"),
        action: { label: tIn(locale, "account.confirmEmail"), url: `${app.config.appUrl}/confirm-email#${token}` },
        footer: tIn(locale, "mail.confirmEmailFooter"),
      });
    } else if (email) {
      set.email = email;
      set.emailVerified = false;
    }

    const updated = db.transaction((tx) => {
      if (req.mobilePrincipal) recheckMobileAccess(tx, req);
      const current = tx.select().from(users).where(eq(users.id, user.id)).get();
      if (!current || current.disabled) throw new HttpError(403, "disabled", t("error.accountDisabled"));
      if ((email || input.newPassword) && (current.email !== user.email || current.passwordHash !== user.passwordHash)) {
        throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
      }
      if (set.email) assertEmailAvailable(tx, user.id, set.email);
      if (set.email || set.passwordHash) revokeAccountLinks(tx, user.id);
      if (email && token) {
        const values = { email, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + EMAIL_LINK_MS), confirmOnly: false };
        tx.insert(emailChanges).values({ userId: user.id, ...values }).onConflictDoUpdate({ target: emailChanges.userId, set: values }).run();
      }
      if (set.passwordHash) deleteUserSessions(tx, user.id, req, "password_changed");
      return Object.keys(set).length ? tx.update(users).set(set).where(eq(users.id, user.id)).returning().get() : current;
    });
    if (set.email) audit(db, req, { action: "account.email_changed", details: { from: user.email, to: set.email } });
    if (input.newPassword) audit(app.db, req, { action: "account.password_changed" });
    if (input.newPassword) {
      // Signs out every other device; this one gets a fresh session.
      startSession(app, reply, user.id);
    }
    return { user: toPublicUser(updated), ...(token ? { emailConfirmationPending: true } : {}) };
  });

  app.post("/confirm-email", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const user = requireUser(req);
    const cookie = req.cookies[SESSION_COOKIE];
    if (!cookie || req.tokenScope || req.mobilePrincipal) throw unauthorized();
    const { token } = parseBody(confirmEmailInput, req.body);
    const { db } = app;
    const invalid = () => new HttpError(404, "invalid_link", t("account.emailLinkInvalid"));
    const { email, confirmOnly } = db.transaction((tx) => {
      const account = browserSessionCredential(tx, hashToken(cookie))?.user;
      if (account?.id !== user.id) throw unauthorized();
      // The recipient must be signed in to the account that requested the change.
      const pending = tx
        .select()
        .from(emailChanges)
        .where(and(eq(emailChanges.userId, user.id), eq(emailChanges.tokenHash, hashToken(token)), gt(emailChanges.expiresAt, new Date())))
        .get();
      if (!pending) throw invalid();
      if (pending.confirmOnly && pending.email !== account.email) throw invalid();
      assertEmailAvailable(tx, user.id, pending.email);
      if (pending.confirmOnly) {
        // Requested through single sign-on: it proves the mailbox and leaves the address, and other links, as they are.
        tx.delete(emailChanges).where(eq(emailChanges.userId, user.id)).run();
        tx.update(users).set({ emailVerified: true }).where(eq(users.id, user.id)).run();
      } else {
        revokeAccountLinks(tx, user.id);
        tx.update(users).set({ email: pending.email, emailVerified: true }).where(eq(users.id, user.id)).run();
      }
      const { email } = pending;
      const now = new Date();
      for (const member of tx.select().from(teamMembers).where(eq(teamMembers.userId, user.id)).all()) {
        endMemberInvitation(tx, req, { ...member, email }, now);
      }
      verifyAccountMailbox(tx, user.id, email);
      return pending;
    }, { behavior: "immediate" });
    audit(
      db,
      req,
      confirmOnly
        ? { action: "account.email_confirmed", details: { email } }
        : { action: "account.email_changed", details: { from: user.email, to: email } },
    );
    return { ok: true };
  });

  function updateAvatar(req: FastifyRequest, userId: string, upload: { file: string; data: Buffer } | null) {
    const updated = changeLocalImage(
      app.db,
      app.config.dataDir,
      "avatars",
      upload && { ...upload, accountId: userId },
      (tx) => {
        if (req.mobilePrincipal) recheckMobileAccess(tx, req);
        const user = tx.select({ avatar: users.avatar, bytes: users.avatarBytes, disabled: users.disabled }).from(users).where(eq(users.id, userId)).get();
        if (!user || user.disabled) throw unauthorized();
        return {
          previous: user.avatar ? { file: user.avatar, bytes: user.bytes } : undefined,
          publish: () =>
            tx
              .update(users)
              .set({ avatar: upload?.file ?? null, avatarBytes: upload?.data.length ?? null })
              .where(eq(users.id, userId))
              .returning()
              .get(),
        };
      },
      (err) => req.log.warn({ err }, "Could not remove a superseded or unpublished avatar"),
    );
    return { user: toPublicUser(updated) };
  }

  app.post("/me/avatar", async (req) => {
    const user = requireUser(req);
    const file = await req.file();
    if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of file.file) {
      size += chunk.length;
      if (size > AVATAR_MAX_BYTES) throw new HttpError(413, "too_large", t("error.imageTooLarge"));
      chunks.push(chunk);
    }
    const original = Buffer.concat(chunks);
    // The type comes from the file content, not from what the browser claims.
    if (!imageExtension(original)) throw new HttpError(400, "bad_image", t("error.imageFormat"));
    const data = await shrinkPicture(original, true);
    const ext = imageExtension(data)!;
    const name = `${user.id}-${randomBytes(6).toString("hex")}${ext}`;
    return updateAvatar(req, user.id, { file: name, data });
  });

  app.delete("/me/avatar", async (req) => {
    const user = requireUser(req);
    return updateAvatar(req, user.id, null);
  });

  // Deletes the account and everything only it had: its private space, and the spaces nobody else is in.
  app.delete("/me", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(deleteMeInput, req.body);
    if (!(await verifyPassword(user.passwordHash, input.password))) throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
    deleteAccount(req, user);
    clearSessionCookie(app, reply);
    return { ok: true };
  });
};
