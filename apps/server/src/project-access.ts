import { createHash } from "node:crypto";
import { atLeast, type PageRole } from "@nibloft/shared";
import type { ProjectAccess } from "@nibloft/shared/tracker-adopt";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { columnsAsSent } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { groups, invitations, pageGroupPermissions, pagePermissions, pages, users } from "./db/schema.js";
import { numberedRow } from "./item-keys.js";
import { getPageRole } from "./permissions.js";

/**
 * Who gets access to the rows of a database if access follows one of its relations (`setAccessColumn`): the list to show before
 * that is switched on, for somebody with `full` on both databases. It says who a project itself is shared with. Whoever can
 * do as much with every row already isn't named: nothing changes for them. Somebody who can only read them all, and gets to write in
 * those of a project, is. `joining`: how many items more each project is about to get.
 */
export function projectAccess(
  db: DbLike,
  userId: string,
  databaseId: string,
  column: { id: string; databaseId: string },
  joining: Record<string, number> = {},
): ProjectAccess {
  // What a share of a project gives on its items: never more than an editor's.
  const given = (role: PageRole) => (atLeast(role, "editor") ? ("editor" as const) : role);
  const live = and(numberedRow(column.databaseId), isNull(pages.deletedAt));
  const people = db
    .select({ id: pages.id, userId: users.id, name: users.name, role: pagePermissions.role })
    .from(pagePermissions)
    .innerJoin(pages, eq(pages.id, pagePermissions.pageId))
    .innerJoin(users, eq(users.id, pagePermissions.userId))
    .where(live)
    .orderBy(users.name, users.id)
    .all()
    .filter((share) => {
      const now = getPageRole(db, share.userId, databaseId);
      return !now || !atLeast(now, given(share.role));
    });
  // By name: whoever joins one later gets access as well.
  const shared = db
    .select({ id: pages.id, groupId: groups.id, name: groups.name, role: pageGroupPermissions.role })
    .from(pageGroupPermissions)
    .innerJoin(pages, eq(pages.id, pageGroupPermissions.pageId))
    .innerJoin(groups, eq(groups.id, pageGroupPermissions.groupId))
    .where(live)
    .orderBy(groups.name, groups.id)
    .all();
  const invited = db
    .select({ id: pages.id, invitationId: invitations.id })
    .from(invitations)
    .innerJoin(pages, eq(pages.id, invitations.pageId))
    .where(and(live, isNull(invitations.usedAt), gt(invitations.expiresAt, new Date())))
    .all();
  const concerned = new Set([...people, ...shared, ...invited].map(({ id }) => id));
  const path = `$."${column.id}"`;
  const items = new Map(
    db
      .select({ project: sql<string>`json_extract(${pages.props}, ${`${path}[0]`})`, count: sql<number>`count(*)` })
      .from(pages)
      .where(and(numberedRow(databaseId), isNull(pages.deletedAt), sql`json_array_length(${pages.props}, ${path}) = 1`))
      .groupBy(sql`1`)
      .all()
      .map(({ project, count }) => [project, count]),
  );
  const projects = db
    .select({ id: pages.id, title: pages.title })
    .from(pages)
    .where(live)
    .orderBy(pages.position, pages.id)
    .all()
    .flatMap(({ id, title }) => {
      if (!concerned.has(id)) return [];
      const of = <T extends { id: string; name: string; role: PageRole }>(all: T[]) =>
        all.filter((share) => share.id === id).map(({ name, role }) => ({ name, role: given(role) }));
      return [
        {
          id,
          title,
          items: (items.get(id) ?? 0) + (joining[id] ?? 0),
          people: of(people),
          groups: of(shared),
          invitations: invited.filter((one) => one.id === id).length,
        },
      ];
    });
  const columns = columnsAsSent(db, userId, databaseId).map(({ name }) => name);
  // What somebody agrees to is who gets access through which project. Names, items and columns come and go meanwhile.
  const agreed = [
    ...people.map(({ id, userId, role }) => [id, "person", userId, role]),
    ...shared.map(({ id, groupId, role }) => [id, "group", groupId, role]),
    ...invited.map(({ id, invitationId }) => [id, "invitation", invitationId]),
  ]
    .map((share) => share.join(" "))
    .sort();
  return { projects, columns, fingerprint: createHash("sha256").update(JSON.stringify(agreed)).digest("hex") };
}
