import { randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, sql, type SQL } from "drizzle-orm";
import { hashToken } from "./auth/tokens.js";
import type { DbLike } from "./db/index.js";
import {
  teamApprovalReceipts,
  teamInvitations,
  teamMemberApprovals,
  teamMemberRequests,
  teamMembers,
  teamMembershipEpisodes,
  teamPlaces,
  users,
} from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { mobileGeneration } from "./mobile/commands/generation.js";
import { readPolicy } from "./policy.js";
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

const approvals = teamMemberApprovals;
type Approval = typeof approvals.$inferSelect;
export type ApprovalInput = { waitingId: string; role: MemberRole; validMinutes: number } & ({ accountId: string } | { invitationId: string });

const receipts = teamApprovalReceipts;
/** One request for an approval: who sent it, with which reference of their own (the Idempotency-Key), and what for. */
export type Issuance = { writerId: string; reference: string; input: ApprovalInput };

/** An optional policy of the team: nobody becomes active without an approval, whether or not there is a place. */
const asksForApproval = (db: DbLike, teamId: string) => readPolicy(db, { kind: "team", id: teamId }).features.memberApproval === true;

const usableApproval = (db: DbLike, now: Date) =>
  and(isNull(approvals.activatedAt), gt(approvals.expiresAt, now), eq(approvals.incarnation, mobileGeneration(db)));

/** What keeps someone from becoming active, if anything, or the approval that lets them, for `recordActivation`. */
export type Admission = { refused?: "full" | "approval"; approval?: Approval };

/** Whether someone can become active now, with exactly this request and role. Read it in the transaction that adds the member. */
export function admission(db: DbLike, teamId: string, who: { accountId: string; role: MemberRole; waitingId?: string | null }, now: Date): Admission {
  const { limit, active } = readPlaces(db, teamId);
  if (limit !== null && active >= limit) return { refused: "full" };
  if (!asksForApproval(db, teamId)) return {};
  if (!who.waitingId) return { refused: "approval" };
  const approval = db
    .select()
    .from(approvals)
    .where(
      and(
        eq(approvals.waitingId, who.waitingId),
        eq(approvals.teamId, teamId),
        eq(approvals.accountId, who.accountId),
        eq(approvals.role, who.role),
        usableApproval(db, now),
      ),
    )
    .get();
  return approval ? { approval } : { refused: "approval" };
}

/** One code for both, which clients know. Why it was refused is a separate field only where `extra` is given: for the team's administration. */
export function joinRefused(refused: NonNullable<Admission["refused"]>, extra?: { waiting?: WaitingEntry }) {
  const full = refused === "full";
  const message = full ? policyMessage("team_member_limit") : t("policy.teamMemberApproval");
  return new HttpError(409, "team_member_limit", message, extra && !full ? { reason: "approval_required", ...extra } : extra);
}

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

/** Removes the team's requests and unused approvals that ran out, so the team revision changes with both lists. */
export function expireMemberRequests(db: DbLike, teamId: string, now: Date) {
  db.delete(request)
    .where(and(eq(request.teamId, teamId), lte(request.expiresAt, now)))
    .run();
  const ofTeam = eq(approvals.teamId, teamId);
  endApprovals(db, and(ofTeam, lte(approvals.expiresAt, now))!, "expired", now);
  endApprovals(db, and(ofTeam, ne(approvals.incarnation, mobileGeneration(db)))!, "ended", now);
}

/**
 * Removes the unused ones of these approvals and notes why in their receipts. Nothing can use an approval that is gone, not
 * even if the clock goes back, so only its removal ends it. A trigger notes any other removal as "ended".
 */
function endApprovals(db: DbLike, which: SQL, endReason: NonNullable<(typeof receipts.$inferSelect)["endReason"]>, now: Date) {
  const unused = and(which, isNull(approvals.activatedAt));
  db.update(receipts)
    .set({ endedAt: now, endReason })
    .where(inArray(receipts.approvalId, db.select({ id: approvals.id }).from(approvals).where(unused)))
    .run();
  db.delete(approvals).where(unused).run();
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

/** Everyone who waits, the longest first. */
function waitingEntries(db: DbLike, teamId: string, now: Date): WaitingEntry[] {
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
  return [...additions, ...invitations, ...memberships].sort((a, b) => (a.since === b.since ? (a.id < b.id ? -1 : 1) : a.since < b.since ? -1 : 1));
}

/**
 * Which of these entries belong to the same account, so that nothing is set aside twice for someone who waits twice. It
 * only repeats the entries' own IDs, which end with their requests: there is no mark of the person to keep or compare
 * elsewhere. An invitation's account is the one recorded with this very acceptance, never one found by address. An
 * acceptance from before the server recorded it can be anyone's, so it is listed as unresolved.
 */
function waitingOverlaps(db: DbLike, teamId: string, waiting: WaitingEntry[]) {
  const accepted = new Map(
    db
      .select({ id: teamInvitations.waitingId, accountId: teamInvitations.waitingAccountId })
      .from(teamInvitations)
      .where(and(eq(teamInvitations.teamId, teamId), isNotNull(teamInvitations.waitingId)))
      .all()
      .map(({ id, accountId }) => [id, accountId] as const),
  );
  const byAccount = new Map<string, string[]>();
  const unresolved: string[] = [];
  for (const entry of waiting) {
    const accountId = entry.kind === "invitation" ? accepted.get(entry.id) : entry.accountId;
    if (accountId) byAccount.set(accountId, [...(byAccount.get(accountId) ?? []), entry.id]);
    else unresolved.push(entry.id);
  }
  return { sameAccount: [...byAccount.values()].filter((ids) => ids.length > 1), unresolved };
}

/**
 * The capacity snapshot for the team's administration. IDs only: no names, addresses or other teams. It is served at the
 * team revision, so it holds nothing that can change without it, such as the policy's revision. `overlaps` tells which
 * account an invited person has when that account also waits another way, so it is only added when asked for.
 */
export function memberCapacity(db: DbLike, teamId: string, now: Date, overlaps = false) {
  const { limit, active } = readPlaces(db, teamId);
  const waiting = waitingEntries(db, teamId, now);
  return {
    limit,
    active,
    available: limit === null ? null : Math.max(0, limit - active),
    waiting,
    ...(overlaps && { overlaps: waitingOverlaps(db, teamId, waiting) }),
  };
}

/** Records that the invited person accepted but can't join yet. True the first time for this person and version of the offer. */
export function keepAcceptance(db: DbLike, invitationId: string, accountId: string, now: Date): boolean {
  const { changes } = db
    .update(teamInvitations)
    .set({ waitingId: randomUUID(), waitingSince: now, waitingAccountId: accountId })
    .where(and(eq(teamInvitations.id, invitationId), sql`(${teamInvitations.waitingId} IS NULL OR ${teamInvitations.waitingAccountId} IS NOT ${accountId})`))
    .run();
  return changes > 0;
}

/** Approvals that can still be used: those whose request still waits. The others only wait to be removed. */
function openApprovals(db: DbLike, teamId: string, now: Date) {
  const waiting = new Set(waitingEntries(db, teamId, now).map(({ id }) => id));
  return db
    .select()
    .from(approvals)
    .where(and(eq(approvals.teamId, teamId), usableApproval(db, now)))
    .orderBy(asc(approvals.approvedAt), asc(approvals.id))
    .all()
    .filter(({ waitingId }) => waiting.has(waitingId));
}

export const toApproval = (row: Approval) => ({
  id: row.id,
  waitingId: row.waitingId,
  kind: row.kind,
  role: row.role,
  // Which account an invited person has is only shown once they are a member.
  ...((row.kind !== "invitation" || row.activatedAt) && { accountId: row.accountId }),
  ...(row.kind === "invitation" && { invitationId: row.invitationId }),
  approvedAt: row.approvedAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
  activatedAt: row.activatedAt?.toISOString() ?? null,
  episodeId: row.episodeId,
});

/** Whether the team asks for approvals, and those that can still be used. */
export function memberApprovals(db: DbLike, teamId: string, now: Date) {
  return { required: asksForApproval(db, teamId), approvals: openApprovals(db, teamId, now).map(toApproval) };
}

/** One approval that can still be used or was used. The latter shows who became active when, also after they left. */
export function readApproval(db: DbLike, teamId: string, id: string, now: Date): Approval {
  const used = and(eq(approvals.id, id), eq(approvals.teamId, teamId), isNotNull(approvals.activatedAt));
  const row = db.select().from(approvals).where(used).get() ?? openApprovals(db, teamId, now).find((open) => open.id === id);
  if (!row) throw notFound();
  return row;
}

/** Takes back an approval that wasn't used. The request keeps waiting. */
export function revokeApproval(db: DbLike, teamId: string, id: string, now: Date): Approval {
  const row = readApproval(db, teamId, id, now);
  if (row.activatedAt) throw notFound();
  endApprovals(db, eq(approvals.id, id), "revoked", now);
  return row;
}

const receiptOf = (db: DbLike, teamId: string, { writerId, reference }: Issuance) =>
  db
    .select()
    .from(receipts)
    .where(and(eq(receipts.teamId, teamId), eq(receipts.writerId, writerId), eq(receipts.referenceHash, hashToken(reference))))
    .get();

const requestHash = (input: ApprovalInput) => {
  const person = "accountId" in input ? { accountId: input.accountId } : { invitationId: input.invitationId };
  return hashToken(JSON.stringify([input.waitingId, input.role, input.validMinutes, person]));
};

/**
 * What became of the approval that was given for exactly this request, for a writer that never got the answer. Only "unused"
 * says that nobody became active with it and nobody can anymore. What this database can't vouch for is "unknown".
 */
export function approvalEvidence(db: DbLike, teamId: string, issuance: Issuance, now: Date) {
  const unknown = { outcome: "unknown" as const };
  const receipt = receiptOf(db, teamId, issuance);
  if (!receipt || receipt.requestHash !== requestHash(issuance.input)) return unknown;
  const { approvalId } = receipt;
  const given = { approvalId, approvedAt: receipt.approvedAt.toISOString() };
  const row = db.select().from(approvals).where(eq(approvals.id, approvalId)).get();
  if (row?.activatedAt) return { outcome: "used" as const, ...given, activatedAt: row.activatedAt.toISOString(), episodeId: row.episodeId };
  // That it was used stays true in a restored copy. That it wasn't doesn't: it can have been used after the copy was made.
  if (receipt.incarnation !== mobileGeneration(db)) return unknown;
  if (row && openApprovals(db, teamId, now).some(({ id }) => id === approvalId)) {
    return { outcome: "open" as const, ...given, expiresAt: row.expiresAt.toISOString() };
  }
  // Its request no longer waits. Removing it now makes that final before anyone is told.
  if (row) endApprovals(db, eq(approvals.id, approvalId), "ended", now);
  const { endedAt, endReason } = receiptOf(db, teamId, issuance)!;
  return endedAt ? { outcome: "unused" as const, ...given, reason: endReason, endedAt: endedAt.toISOString() } : unknown;
}

/**
 * Approves exactly the waiting request the caller read, instead of an earlier approval of it. This makes nobody active:
 * whoever asked, or the invited person themselves, has to ask again before the approval runs out.
 */
export function approveRequest(db: DbLike, teamId: string, issuance: Issuance, now: Date) {
  // A reference stands for one approval, also once its stored answer is gone or the key was rotated.
  if (receiptOf(db, teamId, issuance)) throw new HttpError(422, "idempotency_key_reused", t("error.creationKeyReused"));
  const { input, writerId, reference } = issuance;
  if (!asksForApproval(db, teamId)) throw new HttpError(409, "team_approval_off", t("error.invalidInput"));
  const entry = waitingEntries(db, teamId, now).find(({ id }) => id === input.waitingId);
  if (!entry || entry.role !== input.role) throw notFound();
  const invitationId = entry.kind === "invitation" ? entry.invitationId : null;
  const accountId =
    entry.kind === "invitation"
      ? "invitationId" in input && input.invitationId === invitationId && waitingAccount(db, entry.invitationId)
      : "accountId" in input && input.accountId === entry.accountId && entry.accountId;
  if (!accountId) throw notFound();

  endApprovals(db, eq(approvals.waitingId, entry.id), "superseded", now);
  // Each approved person holds a place until they join or the approval runs out, so nobody is approved without a place.
  const { limit, active } = readPlaces(db, teamId);
  const others = new Set(openApprovals(db, teamId, now).map((open) => open.accountId));
  others.delete(accountId);
  if (limit !== null && active + others.size >= limit) throw joinRefused("full");
  const end = now.getTime() + input.validMinutes * 60_000;
  const approval = db
    .insert(approvals)
    .values({
      id: randomUUID(),
      teamId,
      kind: entry.kind,
      waitingId: entry.id,
      accountId,
      invitationId,
      role: entry.role,
      incarnation: mobileGeneration(db),
      approvedAt: now,
      // Never longer than the request or the invitation itself.
      expiresAt: new Date(entry.expiresAt ? Math.min(end, Date.parse(entry.expiresAt)) : end),
    })
    .returning()
    .get();
  const { id: approvalId, incarnation, approvedAt } = approval;
  db.insert(receipts)
    .values({ approvalId, teamId, writerId, referenceHash: hashToken(reference), requestHash: requestHash(input), incarnation, approvedAt })
    .run();
  return approval;
}

const waitingAccount = (db: DbLike, invitationId: string) =>
  db.select({ id: teamInvitations.waitingAccountId }).from(teamInvitations).where(eq(teamInvitations.id, invitationId)).get()?.id;

/** Marks an approval as used, right after its person became active. */
export function recordActivation(db: DbLike, approval: Approval, now: Date) {
  const episodes = teamMembershipEpisodes;
  const episode = db
    .select()
    .from(episodes)
    .where(and(eq(episodes.teamId, approval.teamId), eq(episodes.accountId, approval.accountId), isNull(episodes.removedAt)))
    .get()!;
  // Someone new is active from when they joined. A member who came back joined earlier.
  const activatedAt = approval.kind === "membership" ? now : episode.joinedAt;
  db.update(approvals).set({ activatedAt, episodeId: episode.id }).where(eq(approvals.id, approval.id)).run();
}
