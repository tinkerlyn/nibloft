import type { FastifyPluginAsync } from "fastify";
import { acceptInvitationInput, t } from "@nibloft/shared";
import { and, eq, or } from "drizzle-orm";
import { hashPassword } from "../auth/password.js";
import { hashToken } from "../auth/tokens.js";
import { invitations, pages, users } from "../db/schema.js";
import { guestInvitationStatus } from "../guests.js";
import { invitedTo } from "../project-sharing.js";
import { HttpError, parseBody } from "../http.js";
import { requestLocale } from "../i18n.js";
import { invitationAcceptanceStatus, openInvitation, redeemInvitation } from "../invitations.js";
import { toPublicUser } from "../users.js";
import { startSession } from "./session-cookie.js";
import { audit } from "../audit.js";
import { passwordAllowed, ssoOnlyMessage } from "./sso.js";

export const invitationRoutes: FastifyPluginAsync = async (app) => {
  const findValid = (token: string) => {
    const hash = hashToken(token);
    return app.db
      .select()
      .from(invitations)
      .where(and(or(eq(invitations.tokenHash, hash), eq(invitations.emailTokenHash, hash)), openInvitation()))
      .get();
  };

  const invalid = () => new HttpError(404, "invalid_invitation", t("error.invalidInvitation"));

  app.get<{ Params: { token: string } }>("/:token", async (req) => {
    const inv = findValid(req.params.token);
    if (!inv || guestInvitationStatus(app.db, inv) !== "usable") throw invalid();
    const page = inv.pageId ? app.db.select({ title: pages.title }).from(pages).where(eq(pages.id, inv.pageId)).get() : undefined;
    return { email: inv.email, sso: app.sso.info(), guest: inv.role === "guest", pageTitle: page ? page.title : null };
  });

  app.post<{ Params: { token: string } }>(
    "/:token/accept",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { password, ...input } = parseBody(acceptInvitationInput, req.body);
      const inv = findValid(req.params.token);
      if (!inv || app.db.transaction((tx) => invitationAcceptanceStatus(tx, inv), { behavior: "immediate" }) !== "usable") throw invalid();
      if (!passwordAllowed(app, inv.role)) throw new HttpError(403, "sso_only", ssoOnlyMessage());
      if (inv.email && inv.email !== input.email) {
        throw new HttpError(400, "email_mismatch", t("error.invitationEmail"));
      }
      if (app.db.select({ id: users.id }).from(users).where(eq(users.email, input.email)).get()) {
        throw new HttpError(409, "email_taken", t("error.accountExists"));
      }
      const tokenHash = hashToken(req.params.token);
      const emailVerified = inv.email === input.email && inv.emailTokenHash === tokenHash;
      const passwordHash = await hashPassword(password);
      const user = redeemInvitation(app.db, inv.id, { ...input, passwordHash, emailVerified, locale: input.locale ?? requestLocale(req) }, tokenHash);
      if (!user) throw invalid();
      startSession(app, reply, user.id);
      audit(app.db, req, { action: "account.created", actor: user, details: { via: "invitation", role: inv.role } });
      return { user: toPublicUser(user), ...invitedTo(app.db, inv) };
    },
  );
};
