import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { createInvitationInput, deleteUserInput, tIn, updateUserInput, type InvitationInfo, type Locale } from "@nibloft/shared";
import { and, count, desc, eq, isNull, ne } from "drizzle-orm";
import { deleteUserSessions } from "../auth/sessions.js";
import { hashToken, newToken } from "../auth/tokens.js";
import { invitations, pagePermissions, pages, users } from "../db/schema.js";
import { accountSpace, createStarterSpace } from "../own-space.js";
import { HttpError, notFound, parseBody, requireAdmin } from "../http.js";
import { administrativeProvisioningState, assertEmailAvailable, revokeAccountLinks, toPublicUser } from "../users.js";
import { deleteAccountAsAdministrator, describeAccountDeletion } from "../mobile/parity/account-admin/delete-account.js";
import { mobileMembershipInput } from "../mobile/parity/account-admin/inputs.js";
import { clearTwoFactor } from "./two-factor.js";
import { audit, personTarget } from "../audit.js";
import { t } from "@nibloft/shared";
import { teamsWaitedFor } from "../team-places.js";

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function toInvitationInfo(i: typeof invitations.$inferSelect, pageTitle?: string | null): InvitationInfo {
  return {
    id: i.id,
    email: i.email,
    role: i.role,
    page: i.pageId ? { id: i.pageId, title: pageTitle ?? "" } : null,
    expiresAt: i.expiresAt.toISOString(),
    usedAt: i.usedAt?.toISOString() ?? null,
    createdAt: i.createdAt.toISOString(),
  };
}

function operatorUser(row: typeof users.$inferSelect) {
  const { id, name, email, avatarUrl, role, disabled, createdAt } = toPublicUser(row);
  return { id, name, email, avatarUrl, role, disabled, createdAt };
}

function browserAdminUser(row: typeof users.$inferSelect) {
  const user = toPublicUser(row);
  if (row.role === "member" && row.disabled && row.provisioningState === "staged") return { ...user, pendingActivation: true };
  return user;
}

export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", async (req) => {
    requireAdmin(req);
  });

  app.get("/users", async (req) => ({
    users: app.db.select().from(users).orderBy(users.createdAt).all().map(req.mobilePrincipal ? operatorUser : browserAdminUser),
  }));

  // Guests, in their own list: with the pages shared with them.
  app.get("/guests", async (req) => {
    const shared = app.db
      .select({ userId: pagePermissions.userId, id: pages.id, title: pages.title, role: pagePermissions.role })
      .from(pagePermissions)
      .innerJoin(pages, eq(pages.id, pagePermissions.pageId))
      .innerJoin(users, eq(users.id, pagePermissions.userId))
      .where(and(eq(users.role, "guest"), isNull(pages.deletedAt)))
      .orderBy(pages.title)
      .all();
    const guests = app.db
      .select()
      .from(users)
      .where(eq(users.role, "guest"))
      .orderBy(users.name)
      .all()
      .map((u) => ({
        ...(req.mobilePrincipal ? operatorUser(u) : toPublicUser(u)),
        pages: shared.filter((p) => p.userId === u.id).map(({ id, title, role }) => ({ id, title, role })),
      }));
    return { guests };
  });

  app.patch<{ Params: { id: string } }>("/users/:id", async (req) => {
    const admin = requireAdmin(req);
    const input = parseBody<ReturnType<typeof updateUserInput.parse>>(req.mobilePrincipal ? mobileMembershipInput : updateUserInput, req.body);
    const { target, updated, waitingTeamIds } = app.db.transaction((tx) => {
      const target = tx.select().from(users).where(eq(users.id, req.params.id)).get();
      if (!target) throw notFound();

      const losesAdmin = target.role === "admin" && (input.role === "member" || input.disabled === true);
      if (losesAdmin) {
        const otherAdmins =
          tx.select({ n: count() }).from(users)
            .where(and(eq(users.role, "admin"), eq(users.disabled, false), ne(users.id, target.id)))
            .get()?.n ?? 0;
        if (otherAdmins === 0) throw new HttpError(409, "last_admin", t("error.lastAdmin"));
      }
      if (target.id === admin.id && input.disabled) throw new HttpError(409, "self_disable", t("error.selfDisable"));
      if (target.id === admin.id && input.email) throw new HttpError(400, "self_email_change", t("admin.emailOwn"));

      const identityChanged = (input.role !== undefined && input.role !== target.role) || input.email !== undefined;
      const provisioningState = administrativeProvisioningState(target, input.disabled, identityChanged);
      // A guest made a member (or an administrator) gets a starter space and keeps their shared pages.
      if (target.role === "guest" && input.role) {
        tx.update(users).set({ role: input.role }).where(eq(users.id, target.id)).run();
        accountSpace(tx, target.id);
        createStarterSpace(tx, target.id, target.locale);
      }
      if (input.email) {
        assertEmailAvailable(tx, target.id, input.email);
        revokeAccountLinks(tx, target.id);
      }
      if (input.disabled) deleteUserSessions(tx, target.id, req, "account_disabled");
      const updated = tx.update(users).set({ ...input, provisioningState, ...(input.email ? { emailVerified: true } : {}) }).where(eq(users.id, target.id)).returning().get();
      // The account changes in any case; in a team that filled up meanwhile, the membership waits for a place.
      const returns = !updated.disabled && (target.disabled || (target.role === "guest" && updated.role !== "guest"));
      return { target, updated, waitingTeamIds: returns ? teamsWaitedFor(tx, target.id) : [] };
    }, { behavior: "immediate" });
    const waiting = waitingTeamIds.length ? { waitingTeamIds } : {};
    // A guest's open pages in a team that has no place for them close now.
    if (waitingTeamIds.length) app.collab.revalidateUser(target.id);
    const who = personTarget(app.db, target.id);
    if (input.email) audit(app.db, req, { action: "account.email_changed", target: who, details: { from: target.email, to: input.email } });
    if (input.role && input.role !== target.role) audit(app.db, req, { action: "user.role_changed", target: who, details: { from: target.role, to: input.role, ...waiting } });
    if (input.disabled !== undefined && (input.disabled !== target.disabled || updated.provisioningState !== target.provisioningState)) {
      audit(app.db, req, { action: input.disabled ? "user.disabled" : "user.enabled", target: who, details: waiting });
    }
    return { user: req.mobilePrincipal ? operatorUser(updated) : toPublicUser(updated) };
  });

  // What goes with an account, and what the administrator has to decide first.
  app.get<{ Params: { id: string } }>("/users/:id/deletion", { exposeHeadRoute: false }, async (req) => ({
    deletion: app.db.transaction((tx) => describeAccountDeletion(tx, req.params.id)),
  }));

  // Deletes someone's account, for example when they ask for it and can't sign in. One's own is deleted under My account.
  app.delete<{ Params: { id: string } }>("/users/:id", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    deleteAccountAsAdministrator(req, req.params.id, parseBody(deleteUserInput, req.body));
    return { ok: true };
  });

  // For someone who lost both their phone and their recovery codes: their password alone signs them in again.
  app.delete<{ Params: { id: string } }>("/users/:id/2fa", async (req) => {
    const target = app.db.select({ id: users.id }).from(users).where(eq(users.id, req.params.id)).get();
    if (!target) throw notFound();
    const updated = clearTwoFactor(app, target.id);
    audit(app.db, req, { action: "user.two_factor_reset", target: personTarget(app.db, target.id) });
    return { user: req.mobilePrincipal ? operatorUser(updated) : toPublicUser(updated) };
  });

  app.get("/invitations", async () => ({
    invitations: app.db
      .select({ invitation: invitations, pageTitle: pages.title })
      .from(invitations)
      .leftJoin(pages, eq(pages.id, invitations.pageId))
      .where(isNull(invitations.usedAt))
      .orderBy(desc(invitations.createdAt))
      .all()
      .map((r) => toInvitationInfo(r.invitation, r.pageTitle)),
  }));

  app.post("/invitations", async (req) => {
    const admin = requireAdmin(req);
    const input = parseBody(createInvitationInput, req.body);
    const token = newToken();
    const emailToken = input.email && app.mailer.enabled() ? newToken() : undefined;
    const invitation = app.db
      .insert(invitations)
      .values({
        id: randomUUID(),
        tokenHash: hashToken(token),
        emailTokenHash: emailToken && hashToken(emailToken),
        email: input.email ?? null,
        role: input.role,
        createdBy: admin.id,
        expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
      })
      .returning()
      .get();
    const url = `${app.config.appUrl}/invite/${token}`;
    // Sent by e-mail when there is an address and a way to send it.
    let emailed = false;
    if (input.email && emailToken) {
      const locale = admin.locale as Locale;
      try {
        await app.mailer.send({
          to: input.email,
          subject: tIn(locale, "mail.inviteSubject", { name: admin.name }),
          text: tIn(locale, "mail.inviteBody", { name: admin.name }),
          action: { label: tIn(locale, "mail.inviteAction"), url: `${app.config.appUrl}/invite/${emailToken}` },
          footer: tIn(locale, "mail.inviteFooter"),
        });
        emailed = true;
      } catch (err) {
        if (req.mobilePrincipal) req.log.warn("Couldn't send an invitation e-mail");
        else req.log.warn({ err }, "Couldn't send an invitation e-mail");
      }
    }
    audit(app.db, req, { action: "user.invited", target: { type: "invitation", id: invitation.id, label: input.email ?? null }, details: { role: input.role } });
    // The token is only shown once: only its hash is stored.
    return { invitation: toInvitationInfo(invitation), url, emailed };
  });

  app.delete<{ Params: { id: string } }>("/invitations/:id", async (req) => {
    const gone = app.db.delete(invitations).where(eq(invitations.id, req.params.id)).returning().get();
    if (gone) audit(app.db, req, { action: "user.invitation_revoked", target: { type: "invitation", id: gone.id, label: gone.email } });
    return { ok: true };
  });
};
