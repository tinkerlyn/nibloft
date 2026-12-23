import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { teamInvitations, teamMemberRequests, teamMembers, teamPlaces, users } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { policyMessage } from "./policy-messages.js";
import { openTeamInvitation } from "./team-invitations.js";

/** How long an addition the team had no place for is kept: as long as an invitation. */
const REQUEST_TTL_MS = 7 * 86_400_000;

type MemberRole = (typeof teamMembers.$inferSelect)["role"];

/**
 * Someone who can become active once the team has a place. `id` stands for exactly this request: asking for another
 * role, withdrawing and asking again, or a changed offer gives a new one, so an approval never applies to a later request.
 */
export type WaitingEntry = { id: string; role: MemberRole; since: string; expiresAt: string | null } & (
  { kind: "addition" | "membership"; accountId: string } | { kind: "invitation"; invitationId: string }
);

/** The team's limit on active members (null without one) and how many it has. */
function readPlaces(db: DbLike, teamId: string) {
  const row = db.select().from(teamPlaces).where(eq(teamPlaces.teamId, teamId)).get();
  if (!row) throw notFound();
  return { limit: row.memberLimit, active: row.activeMembers };
}

/** Read it in the transaction that adds the member. */
export function teamIsFull(db: DbLike, teamId: string): boolean {
  const { limit, active } = readPlaces(db, teamId);
  return limit !== null && active >= limit;
}

export const teamFull = (extra?: { waiting: WaitingEntry }) => new HttpError(409, "team_member_limit", policyMessage("team_member_limit"), extra);

const request = teamMemberRequests;
const requestOf = (teamId: string, accountId: string) => and(eq(request.teamId, teamId), eq(request.accountId, accountId));
const openRequest = (now: Date) => gt(request.expiresAt, now);

const additionEntry = (row: typeof request.$inferSelect): WaitingEntry => ({
  kind: "addition",
  id: row.id,
  accountId: row.accountId,
  role: row.role,
  since: row.createdAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
});

/** Removes the team's requests that ran out, so the team revision changes with the waiting list. */
export function expireMemberRequests(db: DbLike, teamId: string, now: Date) {
  db.delete(request)
    .where(and(eq(request.teamId, teamId), lte(request.expiresAt, now)))
    .run();
}

export function memberRequest(db: DbLike, teamId: string, accountId: string, now: Date) {
  return db
    .select()
    .from(request)
    .where(and(requestOf(teamId, accountId), openRequest(now)))
    .get();
}

/** Keeps what was asked for a full team. Asking the same again changes nothing, and another role doesn't add time. */
export function keepMemberRequest(db: DbLike, teamId: string, accountId: string, role: "admin" | "member", now: Date) {
  const current = memberRequest(db, teamId, accountId, now);
  if (current?.role === role) return { entry: additionEntry(current), changed: false };
  const row = current
    ? db.update(request).set({ id: randomUUID(), role }).where(eq(request.id, current.id)).returning().get()!
    : db
        .insert(request)
        .values({ id: randomUUID(), teamId, accountId, role, createdAt: now, expiresAt: new Date(now.getTime() + REQUEST_TTL_MS) })
        .returning()
        .get();
  return { entry: additionEntry(row), changed: true };
}

export function withdrawMemberRequest(db: DbLike, teamId: string, accountId: string) {
  return db.delete(request).where(requestOf(teamId, accountId)).returning().get();
}

/** The teams in which someone has a membership but waits for a place, after a change to their account. */
export function teamsWaitedFor(db: DbLike, accountId: string): string[] {
  return db
    .select({ id: teamMembers.teamId })
    .from(teamMembers)
    .where(and(eq(teamMembers.userId, accountId), isNotNull(teamMembers.waitingId)))
    .orderBy(asc(teamMembers.teamId))
    .all()
    .map(({ id }) => id);
}

export function membershipEntry(row: Pick<typeof teamMembers.$inferSelect, "userId" | "role" | "waitingId" | "waitingSince">): WaitingEntry {
  return { kind: "membership", id: row.waitingId!, accountId: row.userId, role: row.role, since: row.waitingSince!.toISOString(), expiresAt: null };
}

/** Ends the wait of an existing member. The caller has checked for a place, the account and who asks. */
export function returnWaitingMember(db: DbLike, teamId: string, accountId: string, role: MemberRole) {
  db.update(teamMembers)
    .set({ role, waitingId: null, waitingSince: null })
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, accountId)))
    .run();
  // Their grants stayed as they were, so only this tells their devices that the team's workspaces are open again.
  db.run(sql`INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('user_grants', ${accountId})`);
}

/**
 * The capacity snapshot for the team's administration. IDs only: no names, addresses or other teams. It is served at the
 * team revision, so it holds nothing that can change without it, such as the policy's revision.
 */
export function memberCapacity(db: DbLike, teamId: string, now: Date) {
  const { limit, active } = readPlaces(db, teamId);
  const additions = db
    .select()
    .from(request)
    .where(and(eq(request.teamId, teamId), openRequest(now)))
    .all()
    .map(additionEntry);
  const invitations = db
    .select()
    .from(teamInvitations)
    .where(and(eq(teamInvitations.teamId, teamId), openTeamInvitation(now), isNotNull(teamInvitations.waitingId)))
    .all()
    .map((row): WaitingEntry => ({
      kind: "invitation",
      id: row.waitingId!,
      invitationId: row.id,
      role: row.role,
      since: row.waitingSince!.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    }));
  const memberships = db
    .select({ userId: teamMembers.userId, role: teamMembers.role, waitingId: teamMembers.waitingId, waitingSince: teamMembers.waitingSince })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, teamId), isNotNull(teamMembers.waitingId), eq(users.disabled, false), ne(users.role, "guest")))
    .all()
    .map(membershipEntry);
  return {
    limit,
    active,
    available: limit === null ? null : Math.max(0, limit - active),
    waiting: [...additions, ...invitations, ...memberships].sort((a, b) => (a.since === b.since ? (a.id < b.id ? -1 : 1) : a.since < b.since ? -1 : 1)),
  };
}

/** Records that the invited person accepted while the team was full. True the first time for this version of the offer. */
export function keepAcceptance(db: DbLike, invitationId: string, now: Date): boolean {
  const { changes } = db
    .update(teamInvitations)
    .set({ waitingId: randomUUID(), waitingSince: now })
    .where(and(eq(teamInvitations.id, invitationId), isNull(teamInvitations.waitingId)))
    .run();
  return changes > 0;
}
