import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { teamMembers, users, workspaceOwnership } from "./db/schema.js";
import { notFound } from "./http.js";

/** The role of someone who takes part in the team now: not a disabled or guest account, nor someone waiting for a place. */
export function activeTeamRole(db: DbLike, teamId: string, userId: string) {
  return db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(
      and(
        eq(teamMembers.teamId, teamId),
        eq(teamMembers.userId, userId),
        isNull(teamMembers.waitingId),
        eq(users.disabled, false),
        sql`${users.role} <> 'guest'`,
      ),
    )
    .get()?.role;
}

export function grantRestrictedTeam(db: DbLike, workspaceId: string) {
  return db
    .select({ teamId: workspaceOwnership.teamId })
    .from(workspaceOwnership)
    .where(and(eq(workspaceOwnership.workspaceId, workspaceId), eq(workspaceOwnership.teamGrantsOnly, true)))
    .get()?.teamId;
}

export function requireTeamPageShareRecipient(
  db: DbLike,
  workspaceId: string,
  target: Pick<typeof users.$inferSelect, "id" | "role" | "disabled"> | undefined,
) {
  const teamId = grantRestrictedTeam(db, workspaceId);
  if (teamId && (!target || target.disabled || (target.role !== "guest" && !activeTeamRole(db, teamId, target.id)))) throw notFound();
}

export function groupScopeForWorkspace(db: DbLike, workspaceId: string) {
  const owner = db.select({ teamId: workspaceOwnership.teamId, restricted: workspaceOwnership.teamGrantsOnly })
    .from(workspaceOwnership).where(eq(workspaceOwnership.workspaceId, workspaceId)).get();
  return { teamId: owner?.teamId ?? null, restricted: owner?.restricted ?? false };
}
