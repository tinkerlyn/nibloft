import { t } from "@nibloft/shared";
import { and, asc, eq, isNull, notExists } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit } from "../audit.js";
import { hasVerifiedMailbox } from "../auth/account-mailbox.js";
import { requireTeamSession } from "../auth/team-session.js";
import type { DbLike } from "../db/index.js";
import { teamInvitations, teamMembers, teamMembershipEpisodes, teams } from "../db/schema.js";
import { HttpError, notFound, parseBody } from "../http.js";
import type { MobileRouteScope } from "../mobile/access.js";
import { addressedTeamInvitation, expireTeamInvitations, openTeamInvitation } from "../team-invitations.js";
import { admission, joinRefused, keepAcceptance, recordActivation } from "../team-places.js";

const acceptance = z.strictObject({ invitationId: z.string().min(1).max(64), consent: z.literal(true) });
const inviteTag = (row: Pick<typeof teamInvitations.$inferSelect, "id" | "revision">) =>
  `"team-invitation-${Buffer.from(row.id).toString("base64url")}.${row.revision}"`;

function checkOffer(req: FastifyRequest, offer: typeof teamInvitations.$inferSelect) {
  const value = req.headers["if-match"];
  if (value === undefined) throw new HttpError(428, "precondition_required", t("error.invalidInput"));
  if (typeof value !== "string" || !/^"team-invitation-[A-Za-z0-9_-]+\.\d+"$/.test(value.trim())) {
    throw new HttpError(400, "invalid_if_match", t("error.invalidInput"));
  }
  if (value.trim() !== inviteTag(offer)) throw new HttpError(412, "invitation_revision_conflict", t("error.revisionConflict"));
}

function eligibleInvitations(db: DbLike, userId: string, email: string, now: Date) {
  return and(
    openTeamInvitation(now),
    addressedTeamInvitation(email),
    notExists(
      db
        .select({ id: teamMembers.userId })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamInvitations.teamId), eq(teamMembers.userId, userId))),
    ),
  );
}

function invitationRoutes(path: string, device: boolean): FastifyPluginAsync {
  return async (app) => {
    app.addHook("onSend", async (_req, reply, payload) => {
      reply.header("cache-control", "private, no-store");
      return payload;
    });
    const viewer = {
      credentials: "device",
      kind: "account",
      target: "self",
      guests: false,
      methods: ["GET"],
      minimum: "viewer",
    } as const satisfies MobileRouteScope;
    const editor = { ...viewer, methods: ["POST"], minimum: "editor" } as const satisfies MobileRouteScope;
    app.get(path, { exposeHeadRoute: false, config: device ? { mobileScopes: [viewer] } : {} }, async (req) =>
      app.db.transaction(
        (tx) => {
          const user = requireTeamSession(tx, req);
          if (!hasVerifiedMailbox(tx, user)) return { mailboxVerified: false, invitations: [] };
          const now = new Date();
          expireTeamInvitations(tx, addressedTeamInvitation(user.email), now);
          const rows = tx
            .select({
              id: teamInvitations.id,
              revision: teamInvitations.revision,
              role: teamInvitations.role,
              expiresAt: teamInvitations.expiresAt,
              teamId: teams.id,
              teamName: teams.name,
            })
            .from(teamInvitations)
            .innerJoin(teams, eq(teams.id, teamInvitations.teamId))
            .where(eligibleInvitations(tx, user.id, user.email, now))
            .orderBy(asc(teamInvitations.createdAt), asc(teamInvitations.id))
            .all();
          return {
            mailboxVerified: true,
            invitations: rows.map((row) => ({
              id: row.id,
              teamId: row.teamId,
              teamName: row.teamName,
              role: row.role,
              expiresAt: row.expiresAt.toISOString(),
              etag: inviteTag(row),
            })),
          };
        },
        { behavior: "immediate" },
      ),
    );

    app.post(
      `${path}/accept`,
      {
        bodyLimit: 1024,
        config: { rateLimit: { max: 60, timeWindow: "1 minute" }, ...(device ? { mobileScopes: [editor] } : {}) },
      },
      async (req, reply) => {
        const membership = app.db.transaction(
          (tx) => {
            const user = requireTeamSession(tx, req);
            const { invitationId } = parseBody(acceptance, req.body);
            if (!hasVerifiedMailbox(tx, user)) return;
            const now = new Date();
            expireTeamInvitations(tx, addressedTeamInvitation(user.email), now);
            const offer = tx
              .select()
              .from(teamInvitations)
              .where(and(eq(teamInvitations.id, invitationId), eligibleInvitations(tx, user.id, user.email, now)))
              .get();
            if (!offer) return;
            checkOffer(req, offer);

            const { teamId, role } = offer;
            const { refused, approval } = admission(tx, teamId, { accountId: user.id, role, waitingId: offer.waitingId }, now);
            if (refused) {
              // The team's administration sees that this person waits. The offer stays open, and they accept again later.
              if (keepAcceptance(tx, offer.id, user.id, now)) {
                audit(
                  tx,
                  req,
                  { action: "team_invitation.waiting", actor: user, target: { type: "invitation", id: offer.id }, details: { teamId, role } },
                  { atomic: true },
                );
              }
              return refused;
            }
            tx.update(teamInvitations).set({ status: "accepted" }).where(eq(teamInvitations.id, offer.id)).run();
            tx.insert(teamMembers).values({ teamId, userId: user.id, role, createdAt: now }).run();
            const episode = tx
              .select()
              .from(teamMembershipEpisodes)
              .where(and(eq(teamMembershipEpisodes.teamId, teamId), eq(teamMembershipEpisodes.accountId, user.id), isNull(teamMembershipEpisodes.removedAt)))
              .get()!;
            if (approval) recordActivation(tx, approval, now);
            const details = { teamId, role, ...(approval && { approvalId: approval.id }) };
            audit(tx, req, { action: "team_invitation.accepted", actor: user, target: { type: "invitation", id: offer.id }, details }, { atomic: true });
            return { teamId, role, episodeId: episode.id, joinedAt: episode.joinedAt.toISOString() };
          },
          { behavior: "immediate" },
        );
        if (!membership) throw notFound();
        // Only that they can't join now: how many members the team has or may have is not theirs to know.
        if (typeof membership === "string") throw joinRefused(membership);
        return reply.code(201).send({ membership });
      },
    );
  };
}

export const browserTeamInvitationRoutes = invitationRoutes("/team-invitations", false);
export const deviceTeamInvitationRoutes = invitationRoutes("/v1/account/team-invitations", true);
