import { randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbLike } from "./db/index.js";
import { groupMembers, groups, teamMembers, users } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { activeTeamRole } from "./team-workspaces.js";

export const teamGroupNameInput = z.strictObject({ name: z.string().trim().min(1).max(100) });

const names = { id: groups.id, name: groups.name };
const groupIn = (teamId: string, groupId: string) => and(eq(groups.teamId, teamId), eq(groups.id, groupId));
type TeamGroup = { id: string; name: string };
export type TeamGroupChange = "group.created" | "group.renamed" | "group.deleted" | "group.member_added" | "group.member_removed";

export interface TeamGroupResult {
  status: 200 | 201 | 204;
  groupId: string;
  body?: { group: TeamGroup };
  change?: TeamGroupChange;
  memberId?: string;
  revoked?: string[];
}

function readTeamGroup(db: DbLike, teamId: string, groupId: string): TeamGroup {
  const group = db.select(names).from(groups).where(groupIn(teamId, groupId)).get();
  if (!group) throw notFound();
  return group;
}

function checkName(db: DbLike, teamId: string, name: string, exceptId?: string) {
  const taken = db
    .select({ id: groups.id })
    .from(groups)
    .where(and(eq(groups.teamId, teamId), sql`lower(${groups.name}) = lower(${name})`, exceptId ? ne(groups.id, exceptId) : undefined))
    .get();
  if (taken) throw new HttpError(409, "group_name_taken", t("error.groupNameTaken"));
}

export function teamDirectory(db: DbLike, teamId: string) {
  const members = db
    .select({ id: users.id, name: users.name })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, teamId), isNull(teamMembers.waitingId), eq(users.disabled, false), ne(users.role, "guest")))
    .orderBy(sql`lower(${users.name})`, users.id)
    .all();
  return { members, groups: teamGroupNames(db, teamId) };
}

function teamGroupNames(db: DbLike, teamId: string) {
  return db
    .select(names)
    .from(groups)
    .where(eq(groups.teamId, teamId))
    .orderBy(sql`lower(${groups.name})`, groups.id)
    .all();
}

export function listTeamGroups(db: DbLike, teamId: string) {
  const members = db
    .select({ groupId: groups.id, userId: groupMembers.userId })
    .from(groups)
    .innerJoin(groupMembers, eq(groupMembers.groupId, groups.id))
    .where(eq(groups.teamId, teamId))
    .orderBy(groupMembers.userId)
    .all();
  const byGroup = new Map<string, string[]>();
  for (const { groupId, userId } of members) {
    const ids = byGroup.get(groupId);
    if (ids) ids.push(userId);
    else byGroup.set(groupId, [userId]);
  }
  return { groups: teamGroupNames(db, teamId).map((group) => ({ ...group, memberIds: byGroup.get(group.id) ?? [] })) };
}

export function createTeamGroup(db: DbLike, teamId: string, name: string): TeamGroupResult {
  checkName(db, teamId, name);
  const group = { id: randomUUID(), name };
  db.insert(groups)
    .values({ ...group, teamId })
    .run();
  return { status: 201, groupId: group.id, body: { group }, change: "group.created" };
}

export function renameTeamGroup(db: DbLike, teamId: string, groupId: string, name: string): TeamGroupResult {
  const group = readTeamGroup(db, teamId, groupId);
  if (group.name === name) return { status: 200, groupId, body: { group } };
  checkName(db, teamId, name, groupId);
  db.update(groups).set({ name }).where(groupIn(teamId, groupId)).run();
  return { status: 200, groupId, body: { group: { id: groupId, name } }, change: "group.renamed" };
}

export function deleteTeamGroup(db: DbLike, teamId: string, groupId: string): TeamGroupResult {
  readTeamGroup(db, teamId, groupId);
  const revoked = db
    .select({ id: groupMembers.userId })
    .from(groupMembers)
    .where(eq(groupMembers.groupId, groupId))
    .all()
    .map(({ id }) => id);
  db.delete(groups).where(groupIn(teamId, groupId)).run();
  return { status: 204, groupId, change: "group.deleted", revoked };
}

export function setTeamGroupMember(db: DbLike, teamId: string, groupId: string, memberId: string, add: boolean): TeamGroupResult {
  readTeamGroup(db, teamId, groupId);
  const result = { status: 204 as const, groupId, memberId };
  if (add) {
    if (!activeTeamRole(db, teamId, memberId)) throw notFound();
    const { changes } = db.insert(groupMembers).values({ groupId, userId: memberId }).onConflictDoNothing().run();
    return changes ? { ...result, change: "group.member_added" } : result;
  }
  const { changes } = db
    .delete(groupMembers)
    .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.userId, memberId)))
    .run();
  if (!changes) throw notFound();
  return { ...result, change: "group.member_removed", revoked: [memberId] };
}
