import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { AVATAR_MAX_BYTES, confirmEmailInput, deleteMeInput, loginInput, sidebarInput, t, tIn, updateMeInput } from "@nibloft/shared";
import { and, count, countDistinct, eq, gt, inArray, ne } from "drizzle-orm";
import { loginDevice, rememberLoginDevice } from "../auth/login-device.js";
import { burnPasswordCheck, hashPassword, verifyPassword } from "../auth/password.js";
import { passwordAttemptLimiter } from "../auth/password-attempts.js";
import { deleteSession, deleteUserSessions, SESSION_COOKIE } from "../auth/sessions.js";
import { hashToken, newToken } from "../auth/tokens.js";
import { effectiveWorkspaceMembers, emailChanges, users, workspaceMembers, workspaces } from "../db/schema.js";
import { HttpError, parseBody, requireUser, unauthorized } from "../http.js";
import { assertEmailAvailable, avatarsDir, revokeAccountLinks, toPublicUser } from "../users.js";
import { imageExtension } from "../images.js";
import { clearSessionCookie, startSession } from "./session-cookie.js";
import { guestsAllowed, guestsOff, isGuest } from "../guests.js";
import { passwordAllowed, ssoOnlyMessage } from "./sso.js";
import { startTwoFactorChallenge } from "./two-factor.js";
import { audit } from "../audit.js";

const EMAIL_CHANGE_TTL_MS = 60 * 60_000;

export const authRoutes: FastifyPluginAsync = async (app) => {
  const startAttempt = passwordAttemptLimiter();

  app.post("/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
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
    startSession(app, reply, user.id);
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
    if (!req.cookies[SESSION_COOKIE] || req.tokenScope || req.mobilePrincipal) throw unauthorized();
    app.db.transaction((tx) => {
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
    const updated = app.db.update(users).set({ sidebarHidden: [...new Set(hidden)] }).where(eq(users.id, user.id)).returning().get();
    return { user: toPublicUser(updated) };
  });

  app.patch("/me", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(updateMeInput, req.body);
    const mailEnabled = app.mailer.enabled();
    const confirmingCurrentEmail = mailEnabled && !user.emailVerified;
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
      const current = tx.select().from(users).where(eq(users.id, user.id)).get();
      if (!current || current.disabled) throw new HttpError(403, "disabled", t("error.accountDisabled"));
      if ((email || input.newPassword) && (current.email !== user.email || current.passwordHash !== user.passwordHash)) {
        throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
      }
      if (set.email) assertEmailAvailable(tx, user.id, set.email);
      if (set.email || set.passwordHash) revokeAccountLinks(tx, user.id);
      if (email && token) {
        const values = { email, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + EMAIL_CHANGE_TTL_MS) };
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
    const { token } = parseBody(confirmEmailInput, req.body);
    const { db } = app;
    const email = db.transaction((tx) => {
      // The recipient must be signed in to the account that requested the change.
      const pending = tx
        .select()
        .from(emailChanges)
        .where(and(eq(emailChanges.userId, user.id), eq(emailChanges.tokenHash, hashToken(token)), gt(emailChanges.expiresAt, new Date())))
        .get();
      if (!pending) throw new HttpError(404, "invalid_link", t("account.emailLinkInvalid"));
      assertEmailAvailable(tx, user.id, pending.email);
      revokeAccountLinks(tx, user.id);
      tx.update(users).set({ email: pending.email, emailVerified: true }).where(eq(users.id, user.id)).run();
      return pending.email;
    });
    audit(db, req, { action: "account.email_changed", details: { from: user.email, to: email } });
    return { ok: true };
  });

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
    const data = Buffer.concat(chunks);
    // The type comes from the file content, not from what the browser claims.
    const ext = imageExtension(data);
    if (!ext) throw new HttpError(400, "bad_image", t("error.imageFormat"));
    const dir = avatarsDir(app.config.dataDir);
    fs.mkdirSync(dir, { recursive: true });
    const name = `${user.id}-${randomBytes(6).toString("hex")}${ext}`;
    fs.writeFileSync(path.join(dir, name), data);
    removeAvatarFile(user.avatar);
    const updated = app.db.update(users).set({ avatar: name }).where(eq(users.id, user.id)).returning().get();
    return { user: toPublicUser(updated) };
  });

  app.delete("/me/avatar", async (req) => {
    const user = requireUser(req);
    removeAvatarFile(user.avatar);
    const updated = app.db.update(users).set({ avatar: null }).where(eq(users.id, user.id)).returning().get();
    return { user: toPublicUser(updated) };
  });

  // Deletes the account and everything only it had: its personal space, and the shared spaces nobody else is in.
  app.delete("/me", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(deleteMeInput, req.body);
    if (!(await verifyPassword(user.passwordHash, input.password))) throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
    const db = app.db;
    const others = db.select({ n: count() }).from(users).where(ne(users.id, user.id)).get()?.n ?? 0;
    if (user.role === "admin" && others > 0) {
      const otherAdmins = db.select({ n: count() }).from(users).where(and(eq(users.role, "admin"), eq(users.disabled, false), ne(users.id, user.id))).get()?.n ?? 0;
      if (otherAdmins === 0) throw new HttpError(409, "last_admin", t("error.lastAdminDelete"));
    }

    const mine = db
      .select({ id: workspaces.id, name: workspaces.name, kind: workspaces.kind, role: workspaceMembers.role })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
      .where(eq(workspaceMembers.userId, user.id))
      .all();
    // Others in the space, by themselves or through a group.
    const members = (workspaceId: string, role?: "owner") =>
      db
        .select({ n: countDistinct(effectiveWorkspaceMembers.userId) })
        .from(effectiveWorkspaceMembers)
        .where(
          and(
            eq(effectiveWorkspaceMembers.workspaceId, workspaceId),
            ne(effectiveWorkspaceMembers.userId, user.id),
            ...(role ? [eq(effectiveWorkspaceMembers.role, role)] : []),
          ),
        )
        .get()?.n ?? 0;
    const toDelete: string[] = [];
    const blocking: string[] = [];
    for (const ws of mine) {
      if (ws.kind === "personal" || members(ws.id) === 0) toDelete.push(ws.id);
      // Others work in it: someone has to own it first.
      else if (ws.role === "owner" && members(ws.id, "owner") === 0) blocking.push(ws.name);
    }
    if (blocking.length) throw new HttpError(409, "sole_owner", t("error.soleOwner", { names: blocking.join(", ") }));

    // Written before the account goes: the line keeps the person's name.
    audit(db, req, { action: "account.deleted", details: { spacesDeleted: toDelete.length } });
    db.transaction((tx) => {
      if (toDelete.length) tx.delete(workspaces).where(inArray(workspaces.id, toDelete)).run();
      deleteUserSessions(tx, user.id, req, "account_deleted");
      // Sessions, memberships and shares go with the account; what it wrote in shared spaces stays.
      tx.delete(users).where(eq(users.id, user.id)).run();
    });
    removeAvatarFile(user.avatar);
    clearSessionCookie(app, reply);
    return { ok: true };
  });

  function removeAvatarFile(name: string | null) {
    if (name) fs.rmSync(path.join(avatarsDir(app.config.dataDir), path.basename(name)), { force: true });
  }
};
