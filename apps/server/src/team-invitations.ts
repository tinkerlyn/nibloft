import { and, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { audit } from "./audit.js";
import type { DbLike } from "./db/index.js";
import { teamInvitations, type teamMembers } from "./db/schema.js";

export const openTeamInvitation = (now = new Date()) => and(eq(teamInvitations.status, "pending"), gt(teamInvitations.expiresAt, now));
export const addressedTeamInvitation = (email: string) => sql`lower(${teamInvitations.email}) = ${email.toLowerCase()}`;

/** Record expiry in the same revision stream as other changes to the pending set. */
export function expireTeamInvitations(db: DbLike, scope: SQL, now: Date) {
  db.update(teamInvitations)
    .set({ status: "expired" })
    .where(and(scope, eq(teamInvitations.status, "pending"), lte(teamInvitations.expiresAt, now)))
    .run();
}

/**
 * Ends the open invitation of someone who is in the team another way: by being added, or by proving its address as a member.
 * They keep the role they have, so what it offered instead is recorded. The caller has checked the mailbox proof, and joins
 * them or records the proof in the same transaction. Triggers end the invitation for any other write, without a record.
 */
export function endMemberInvitation(
  db: DbLike,
  req: FastifyRequest,
  member: Pick<typeof teamMembers.$inferSelect, "teamId" | "userId" | "role"> & { email: string },
  now: Date,
  details?: Record<string, unknown>,
) {
  const { teamId, userId, role: memberRole } = member;
  const invitation = and(eq(teamInvitations.teamId, teamId), addressedTeamInvitation(member.email))!;
  expireTeamInvitations(db, invitation, now);
  const ended = db
    .update(teamInvitations)
    .set({ status: "revoked" })
    .where(and(invitation, openTeamInvitation(now)))
    .returning({ id: teamInvitations.id, role: teamInvitations.role })
    .get();
  if (!ended) return;
  audit(
    db,
    req,
    {
      action: "team_invitation.closed",
      target: { type: "invitation", id: ended.id },
      details: { teamId, role: ended.role, reason: "joined", userId, memberRole, ...details },
    },
    { atomic: true },
  );
  return ended;
}
