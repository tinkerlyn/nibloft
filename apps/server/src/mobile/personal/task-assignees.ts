import { createHash } from "node:crypto";
import { isNull } from "drizzle-orm";
import type { MobileTaskAssignees } from "@nibloft/shared";
import type { ProseMirrorNode } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { groups } from "../../db/schema.js";
import { guestRefused, isGuest } from "../../guests.js";
import { pickablePeople, type UserRow } from "../../users.js";

type Assignee = { kind: "user" | "group"; id: string };
const GROUP_PREFIX = "group:";

export function taskAssignees(mentions: string[]): MobileTaskAssignees {
  const userIds = new Set<string>();
  const groupIds = new Set<string>();
  for (const mention of mentions) {
    if (mention.startsWith(GROUP_PREFIX)) groupIds.add(mention.slice(GROUP_PREFIX.length));
    else userIds.add(mention);
  }
  return { userIds: [...userIds].sort(), groupIds: [...groupIds].sort() };
}

export function explicitAssignees({ userId, groupId }: Record<string, unknown> = {}): Assignee[] {
  const result: Assignee[] = [];
  if (typeof userId === "string" && userId) result.push({ kind: "user", id: userId });
  if (typeof groupId === "string" && groupId) result.push({ kind: "group", id: groupId });
  return result;
}

/** Match the editor's @ picker, which uses the account directory and the instance groups list. */
export function taskMentionDirectory(db: DbLike, user: Pick<UserRow, "id" | "role">) {
  // The person picker's people (GET /api/users), in a stable order for the directory stamp.
  const people = pickablePeople(db, user)
    .map(({ id, name }) => ({ id, name }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const groupList =
    isGuest(user) && guestRefused("GET", "/api/groups") ? [] : db.select({ id: groups.id, name: groups.name }).from(groups).where(isNull(groups.teamId)).orderBy(groups.id).all();
  const byUser = new Map(people.map(({ id, name }) => [id, name]));
  const byGroup = new Map(groupList.map(({ id, name }) => [id, name]));
  return {
    people,
    groups: groupList,
    name: ({ kind, id }: Assignee) => (kind === "user" ? byUser : byGroup).get(id),
    canShowMention: (attrs: ProseMirrorNode["attrs"]) =>
      explicitAssignees(attrs).every(({ kind, id }) => (kind === "user" ? byUser : byGroup).has(id)),
    stamp: createHash("sha256")
      .update(JSON.stringify([[...byUser.keys()], [...byGroup.keys()]]))
      .digest("base64url"),
  };
}

export type TaskMentionDirectory = ReturnType<typeof taskMentionDirectory>;
