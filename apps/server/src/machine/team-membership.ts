import { t } from "@nibloft/shared";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { DbLike } from "../db/index.js";
import { teamMembers, teamMembershipEpisodes, teamRevisions, users } from "../db/schema.js";
import { HttpError, notFound } from "../http.js";

export function teamRevisionTag(db: DbLike, teamId: string): string {
  const row = db.select().from(teamRevisions).where(eq(teamRevisions.teamId, teamId)).get();
  if (!row) throw notFound();
  return `"team-${row.revision}"`;
}

export function teamIfMatch(req: FastifyRequest): string | undefined {
  const value = req.headers["if-match"];
  if (value === undefined) return;
  if (typeof value !== "string" || !/^"team-[a-f0-9]{32}"$/.test(value.trim())) {
    throw new HttpError(400, "invalid_if_match", t("error.invalidInput"));
  }
  return value.trim();
}

export function checkTeamRevision(db: DbLike, teamId: string, expected: string | undefined) {
  if (expected !== undefined && expected !== teamRevisionTag(db, teamId)) {
    throw new HttpError(412, "team_revision_conflict", t("error.revisionConflict"));
  }
}

/** A disabled or guest account can't take a place, so it isn't shown as waiting for one either. */
function memberStatus({ disabled, accountRole, waitingId }: { disabled: boolean; accountRole: string; waitingId: string | null }) {
  if (disabled) return "disabled";
  if (accountRole === "guest") return "guest";
  return waitingId === null ? "active" : "waiting";
}

export function readTeamMembers(db: DbLike, teamId: string, reconciliation: boolean) {
  if (!reconciliation) {
    const members = db
      .select({
        accountId: users.id,
        name: users.name,
        email: users.email,
        disabled: users.disabled,
        role: teamMembers.role,
        joinedAt: teamMembers.createdAt,
        accountRole: users.role,
        waitingId: teamMembers.waitingId,
      })
      .from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(eq(teamMembers.teamId, teamId))
      .orderBy(asc(teamMembers.createdAt), asc(users.id))
      .all();
    return {
      members: members.map(({ accountRole, waitingId, ...row }) => ({
        ...row,
        joinedAt: row.joinedAt.toISOString(),
        ...(memberStatus({ ...row, accountRole, waitingId }) === "waiting" && { waiting: true as const }),
      })),
    };
  }

  const episodes = teamMembershipEpisodes;
  const members = db
    .select({
      accountId: users.id,
      disabled: users.disabled,
      accountRole: users.role,
      role: teamMembers.role,
      joinedAt: episodes.joinedAt,
      episodeId: episodes.id,
      waitingId: teamMembers.waitingId,
    })
    .from(episodes)
    .innerJoin(users, eq(users.id, episodes.accountId))
    .innerJoin(teamMembers, and(eq(teamMembers.teamId, episodes.teamId), eq(teamMembers.userId, episodes.accountId)))
    .where(and(eq(episodes.teamId, teamId), isNull(episodes.removedAt)))
    .orderBy(asc(episodes.joinedAt), asc(episodes.accountId))
    .all();
  const removals = db
    .select({ accountId: episodes.accountId, episodeId: episodes.id, joinedAt: episodes.joinedAt, removedAt: episodes.removedAt })
    .from(episodes)
    .where(and(eq(episodes.teamId, teamId), isNotNull(episodes.removedAt)))
    .orderBy(asc(episodes.removedAt), asc(episodes.id))
    .all();
  return {
    members: members.map(({ accountId, episodeId, joinedAt, role, ...account }) => ({
      accountId,
      episodeId,
      role,
      joinedAt: joinedAt.toISOString(),
      status: memberStatus(account),
    })),
    removals: removals.map((row) => ({ ...row, joinedAt: row.joinedAt.toISOString(), removedAt: row.removedAt!.toISOString() })),
  };
}
