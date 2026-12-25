import fs from "node:fs";
import path from "node:path";
import { t, type AccountDeletionInfo, type deleteUserInput } from "@nibloft/shared";
import { and, asc, count, countDistinct, eq, inArray, isNull, ne } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import { deleteUserSessions } from "../../../auth/sessions.js";
import type { DbLike } from "../../../db/index.js";
import {
  effectivePagePermissions,
  effectiveWorkspaceMembers,
  pages,
  teamMembers,
  teams,
  users,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../../../db/schema.js";
import { audit, personTarget } from "../../../audit.js";
import { HttpError, notFound, requireAdmin, unauthorized } from "../../../http.js";
import { avatarsDir, type UserRow } from "../../../users.js";

type Named = { id: string; name: string };
type TeamPlan = AccountDeletionInfo["teams"][number];

const names = (list: Named[]) => list.map(({ name }) => name).join(", ");

/** Deletes the signed-in person's own account. Both routes for it use the same safeguards and transaction. */
export function deleteAccount(req: FastifyRequest, authenticated: UserRow, authorize?: (tx: DbLike) => void) {
  const avatar = req.server.db.transaction(
    (tx) => {
      authorize?.(tx);
      const user = findUser(tx, authenticated.id);
      if (!user || user.disabled) throw unauthorized();
      if (!req.mobilePrincipal && user.passwordHash !== authenticated.passwordHash) {
        throw new HttpError(400, "bad_password", t("error.badCurrentPassword"));
      }
      keepAnAdministrator(tx, user, t("error.lastAdminDelete"));

      const { ownSpaces, blockingSpaces, teams: affected } = planDeletion(tx, user.id);
      const ownedTeams = affected.filter(({ needsOwner }) => needsOwner);
      if (ownedTeams.length) {
        // Only an administrator can name a team's next owner. Without spaces to list, the iPad app shows this message.
        throw new HttpError(409, "sole_owner", t("error.soleTeamOwner", { names: names(ownedTeams) }), req.mobilePrincipal ? { spaces: [] } : undefined);
      }
      const blocking = [...blockingSpaces, ...affected.flatMap(({ spaces }) => spaces)];
      if (blocking.length) {
        throw new HttpError(409, "sole_owner", t("error.soleOwner", { names: names(blocking) }), req.mobilePrincipal ? { spaces: blocking } : undefined);
      }

      // Written before the account goes: the line keeps the person's name.
      audit(tx, req, { action: "account.deleted", details: { spacesDeleted: ownSpaces.length } }, { atomic: !!req.mobilePrincipal });
      return removeAccount(tx, req, user, ownSpaces);
    },
    { behavior: "immediate" },
  );
  forgetAvatar(req, avatar);
}

/** What deleting this account takes along and what has to be decided first, for the administrator's confirmation. */
export function describeAccountDeletion(db: DbLike, userId: string): AccountDeletionInfo {
  if (!findUser(db, userId)) throw notFound();
  const { ownSpaces, blockingSpaces, teams: affected } = planDeletion(db, userId);
  // The hidden space behind Home isn't one the person knows as a space.
  return { spaceCount: ownSpaces.filter(({ kind }) => kind !== "account").length, blockingSpaces, teams: affected };
}

/** Deletes someone else's account, whatever its state, once every team it would leave without an owner is decided on. */
export function deleteAccountAsAdministrator(req: FastifyRequest, userId: string, input: z.output<typeof deleteUserInput>) {
  const avatar = req.server.db.transaction(
    (tx) => {
      // The body arrived after the session was read: two administrators may be deleting each other.
      const admin = findUser(tx, requireAdmin(req).id);
      if (!admin || admin.disabled || admin.role !== "admin") throw unauthorized();
      const user = findUser(tx, userId);
      if (!user) throw notFound();
      if (user.id === admin.id) throw new HttpError(409, "self_delete", t("error.selfDelete"));
      if (user.email.toLowerCase() !== input.email) throw new HttpError(400, "confirmation_mismatch", t("error.deleteConfirmation"));
      keepAnAdministrator(tx, user, t("error.lastAdmin"));

      const { ownSpaces, blockingSpaces, teams: affected } = planDeletion(tx, user.id);
      if (blockingSpaces.length) {
        const message = t("error.deleteSoleOwner", { name: user.name, names: names(blockingSpaces) });
        throw new HttpError(409, "sole_owner", message, { spaces: blockingSpaces });
      }
      const outcome = settleTeams(tx, req, affected, input.teams);
      const details = {
        spacesDeleted: ownSpaces.length + outcome.spacesDeleted,
        ...(outcome.newOwners.length && { newOwners: outcome.newOwners }),
        ...(outcome.teamsDeleted.length && { teamsDeleted: outcome.teamsDeleted }),
      };
      audit(tx, req, { action: "account.deleted", target: personTarget(tx, user.id), details }, { atomic: true });
      return removeAccount(tx, req, user, ownSpaces);
    },
    { behavior: "immediate" },
  );
  forgetAvatar(req, avatar);
  // Live editing is rechecked after the response (ACCESS_CHANGES). This ends the open event streams.
  req.server.liveEvents.accessChanged(userId);
}

const findUser = (db: DbLike, id: string) => db.select().from(users).where(eq(users.id, id)).get();

function keepAnAdministrator(db: DbLike, user: UserRow, message: string) {
  if (user.role !== "admin" || user.disabled) return;
  const others = db.select({ role: users.role, disabled: users.disabled }).from(users).where(ne(users.id, user.id)).all();
  // The last person on the server can still leave.
  if (others.length && !others.some(({ role, disabled }) => role === "admin" && !disabled)) throw new HttpError(409, "last_admin", message);
}

/** Read in the transaction that deletes the account, so that what is decided is what is deleted. */
function planDeletion(db: DbLike, userId: string) {
  const mine = db
    .select({ id: workspaces.id, name: workspaces.name, kind: workspaces.kind, role: workspaceMembers.role, teamId: workspaceOwnership.teamId })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .leftJoin(workspaceOwnership, eq(workspaceOwnership.workspaceId, workspaces.id))
    .where(eq(workspaceMembers.userId, userId))
    .all();
  // Others in the space, by themselves or through a group.
  const others = (workspaceId: string, role?: "owner") => {
    const member = effectiveWorkspaceMembers;
    const scope = and(eq(member.workspaceId, workspaceId), ne(member.userId, userId), role && eq(member.role, role));
    return (
      db
        .select({ n: countDistinct(member.userId) })
        .from(member)
        .where(scope)
        .get()?.n ?? 0
    );
  };
  const ownSpaces: typeof mine = [];
  const blockingSpaces: Named[] = [];
  const teamSpaces = new Map<string, Named[]>();
  for (const { id, name, role, teamId, ...rest } of mine) {
    if (!teamId && others(id) === 0) ownSpaces.push({ id, name, role, teamId, ...rest });
    else if (role !== "owner" || others(id, "owner") > 0) continue;
    // A team space belongs to the team even when only one person holds a grant.
    else if (teamId) teamSpaces.set(teamId, [...(teamSpaces.get(teamId) ?? []), { id, name }]);
    else blockingSpaces.push({ id, name });
  }

  const memberships = db
    .select({ id: teams.id, name: teams.name, role: teamMembers.role })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(eq(teamMembers.userId, userId))
    .orderBy(asc(teams.name), asc(teams.id))
    .all();
  // A team space can also be owned by someone who isn't in its team.
  const foreign = [...teamSpaces.keys()].filter((id) => !memberships.some((team) => team.id === id));
  const outside = foreign.length ? db.select({ id: teams.id, name: teams.name }).from(teams).where(inArray(teams.id, foreign)).all() : [];
  const affected = [...memberships, ...outside.map((team) => ({ ...team, role: null }))].flatMap(({ role, ...team }): TeamPlan[] => {
    const members = otherMembers(db, team.id, userId);
    const needsOwner = role === "owner" && !members.some((member) => member.active && member.role === "owner");
    const owned = teamSpaces.get(team.id) ?? [];
    if (!needsOwner && !owned.length) return [];
    const nextOwners = members.filter(({ active }) => active).map(({ id, name, email }) => ({ id, name, email }));
    if (nextOwners.length) return [{ ...team, needsOwner, spaces: owned, nextOwners, keptBecause: null }];
    const spaces = db
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaceOwnership)
      .innerJoin(workspaces, eq(workspaces.id, workspaceOwnership.workspaceId))
      .where(eq(workspaceOwnership.teamId, team.id))
      .orderBy(asc(workspaces.name), asc(workspaces.id))
      .all();
    const shared = spaces.some(({ id }) => others(id) > 0 || sharedPages(db, id, userId));
    return [{ ...team, needsOwner, spaces, nextOwners, keptBecause: members.length ? "members" : shared ? "shared" : null }];
  });
  return { ownSpaces, blockingSpaces, teams: affected };
}

/** Everyone else in the team. Active ones aren't disabled, guests or waiting for a place, as in `activeTeamRole`. */
function otherMembers(db: DbLike, teamId: string, userId: string) {
  return db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: teamMembers.role,
      disabled: users.disabled,
      accountRole: users.role,
      waitingId: teamMembers.waitingId,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, teamId), ne(teamMembers.userId, userId)))
    .orderBy(asc(users.name), asc(users.id))
    .all()
    .map(({ disabled, accountRole, waitingId, ...member }) => ({ ...member, active: !disabled && accountRole !== "guest" && waitingId === null }));
}

/** Whether pages of the space are shared with someone else, such as a guest. */
function sharedPages(db: DbLike, workspaceId: string, userId: string) {
  const share = effectivePagePermissions;
  return !!db
    .select({ n: count() })
    .from(share)
    .innerJoin(pages, eq(pages.id, share.pageId))
    .where(and(eq(pages.workspaceId, workspaceId), isNull(pages.deletedAt), ne(share.userId, userId)))
    .get()?.n;
}

/** Carries out the administrator's decision for each team. Anything missing, extra or out of date is refused, and nothing changes. */
function settleTeams(tx: DbLike, req: FastifyRequest, affected: TeamPlan[], decisions: z.output<typeof deleteUserInput>["teams"]) {
  const outcome = { newOwners: [] as string[], teamsDeleted: [] as string[], spacesDeleted: 0 };
  for (const team of affected) {
    const decision = decisions.find(({ teamId }) => teamId === team.id);
    if (!team.nextOwners.length && team.keptBecause) {
      const key = team.keptBecause === "members" ? "error.deleteTeamMembers" : "error.deleteTeamShared";
      throw new HttpError(409, "team_not_deletable", t(key, { team: team.name }));
    }
    if (!decision) throw new HttpError(409, "team_decision_required", t("error.deleteTeamDecision", { team: team.name }));
    if ("deleteTeam" in decision) {
      if (team.nextOwners.length) throw new HttpError(409, "team_not_deletable", t("error.deleteTeamMembers", { team: team.name }));
      const ids = team.spaces.map(({ id }) => id);
      // A team can't go before its spaces do. Everything else about it goes with it.
      if (ids.length) tx.delete(workspaces).where(inArray(workspaces.id, ids)).run();
      tx.delete(teams).where(eq(teams.id, team.id)).run();
      outcome.teamsDeleted.push(team.name);
      outcome.spacesDeleted += ids.length;
      continue;
    }
    const next = team.nextOwners.find(({ id }) => id === decision.nextOwnerId);
    if (!next) throw new HttpError(409, "team_owner_unavailable", t("error.deleteNextOwner", { team: team.name }));
    const member = `${next.name} <${next.email}>`;
    if (team.needsOwner) {
      tx.update(teamMembers)
        .set({ role: "owner" })
        .where(and(eq(teamMembers.teamId, team.id), eq(teamMembers.userId, next.id)))
        .run();
      outcome.newOwners.push(`${team.name}: ${member}`);
    }
    for (const { id, name } of team.spaces) {
      tx.insert(workspaceMembers)
        .values({ workspaceId: id, userId: next.id, role: "owner" })
        .onConflictDoUpdate({ target: [workspaceMembers.workspaceId, workspaceMembers.userId], set: { role: "owner" } })
        .run();
      audit(tx, req, { action: "workspace.member_set", target: { type: "workspace", id, label: name }, details: { member, role: "owner" } }, { atomic: true });
    }
  }
  if (decisions.length !== affected.length) throw new HttpError(409, "deletion_changed", t("error.deletionChanged"));
  return outcome;
}

/** The last step, once nothing speaks against it. Gives the profile picture to remove after the commit. */
function removeAccount(tx: DbLike, req: FastifyRequest, user: UserRow, ownSpaces: Named[]) {
  const ids = ownSpaces.map(({ id }) => id);
  if (ids.length) tx.delete(workspaces).where(inArray(workspaces.id, ids)).run();
  deleteUserSessions(tx, user.id, req, "account_deleted");
  // Sessions, memberships and shares go with the account; what it wrote in shared spaces stays.
  tx.delete(users).where(eq(users.id, user.id)).run();
  return user.avatar;
}

/** The account is gone by now, so a picture that can't be removed is no failure of the request. */
function forgetAvatar(req: FastifyRequest, avatar: string | null) {
  try {
    removeAvatar(req.server.config.dataDir, avatar);
  } catch (error) {
    req.log.warn({ err: error }, "Could not remove the deleted account's avatar");
  }
}

export function removeAvatar(dataDir: string, name: string | null) {
  if (name) fs.rmSync(path.join(avatarsDir(dataDir), path.basename(name)), { force: true });
}
