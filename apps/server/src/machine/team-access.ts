import { randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbLike } from "../db/index.js";
import {
  apiTokens,
  invitations,
  oauthCodes,
  pagePermissions,
  pages,
  teamAccessRevocations,
  teamDraftRecoveryScopes,
  teamInvitations,
  workspaceMembers,
  workspaceOwnership,
} from "../db/schema.js";
import { HttpError } from "../http.js";

/** Runs inside the membership write, including its audit entry and replay receipt. */
export function revokeTeamAccess(db: DbLike, teamId: string, userId: string, email: string) {
  const spaces = db.select({ id: workspaceOwnership.workspaceId }).from(workspaceOwnership).where(eq(workspaceOwnership.teamId, teamId));
  const teamPages = db.select({ id: pages.id }).from(pages).where(inArray(pages.workspaceId, spaces));

  // Owners are named individually. A disabled owner can be restored through account administration.
  const soleOwner = db.get(sql`
    SELECT 1 FROM workspace_members m
    WHERE m.user_id = ${userId} AND m.role = 'owner' AND m.workspace_id IN (${spaces})
      AND NOT EXISTS (SELECT 1 FROM effective_workspace_members other
        WHERE other.workspace_id = m.workspace_id AND other.role = 'owner' AND other.user_id <> m.user_id)
    LIMIT 1
  `);
  if (soleOwner) throw new HttpError(409, "last_owner", t("error.lastOwner"));

  const recoveryGeneration = randomUUID();
  // Keep only scopes issued to this member while they could edit, with the edit grant still present at removal.
  const scope = teamDraftRecoveryScopes;
  const reader = and(eq(scope.teamId, teamId), eq(scope.userId, userId));
  db.delete(scope)
    .where(and(reader, sql`
      (${scope.revocationGeneration} IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM effective_workspace_members m
        WHERE m.workspace_id = ${scope.workspaceId} AND m.user_id = ${userId} AND m.role IN ('owner', 'editor')
      ))
    `))
    .run();
  db.update(scope).set({ revocationGeneration: recoveryGeneration }).where(reader).run();

  db.delete(workspaceMembers)
    .where(and(eq(workspaceMembers.userId, userId), inArray(workspaceMembers.workspaceId, spaces)))
    .run();
  db.delete(pagePermissions)
    .where(and(eq(pagePermissions.userId, userId), inArray(pagePermissions.pageId, teamPages)))
    .run();
  db.insert(teamAccessRevocations)
    .values({ teamId, userId, recoveryGeneration })
    .onConflictDoUpdate({ target: [teamAccessRevocations.teamId, teamAccessRevocations.userId], set: { recoveryGeneration } })
    .run();
  // Group and inherited access may be the only changes. Advance the same reader journal used for direct grants.
  db.run(sql`INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', ${userId})`);

  db.update(teamInvitations)
    .set({ status: "revoked" })
    .where(and(eq(teamInvitations.teamId, teamId), eq(teamInvitations.status, "pending"), sql`lower(${teamInvitations.email}) = lower(${email})`))
    .run();
  db.delete(invitations)
    .where(
      and(
        isNull(invitations.usedAt),
        inArray(invitations.pageId, teamPages),
        or(eq(invitations.createdBy, userId), sql`lower(${invitations.email}) = lower(${email})`),
      ),
    )
    .run();

  // Scope is a list of workspace IDs on both an issued token and an outstanding OAuth code. Keep the
  // credential and its remaining scopes if it also reaches an independent workspace.
  for (const table of [apiTokens, oauthCodes]) {
    const intersectsTeam = sql`EXISTS (SELECT 1 FROM json_each(${table.workspaceIds}) WHERE value IN (${spaces}))`;
    const remaining = sql`(SELECT json_group_array(value) FROM json_each(${table.workspaceIds}) WHERE value NOT IN (${spaces}))`;
    db.delete(table)
      .where(and(eq(table.userId, userId), intersectsTeam, sql`json_array_length(${remaining}) = 0`))
      .run();
    db.update(table)
      .set({ workspaceIds: remaining })
      .where(and(eq(table.userId, userId), intersectsTeam))
      .run();
  }
}
