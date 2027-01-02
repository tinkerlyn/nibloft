import { createHash } from "node:crypto";
import { atLeast, hasOptions, type DatabaseProperty, type PageRole } from "@nibloft/shared";
import { narrowDatabase } from "@nibloft/shared/narrow-database";
import { roleOnItems, type NamesShown, type ProjectAccess } from "@nibloft/shared/project-sharing";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { columnsAsSent, listProperties } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { groups, invitations, pageGroupPermissions, pagePermissions, pages, users } from "./db/schema.js";
import { guestInvitationStatus } from "./guests.js";
import { numberedRow } from "./item-keys.js";
import { getPageRole } from "./permissions.js";
import { mostOnItems } from "./share-limits.js";
import { storedPresentation } from "./stored-presentation.js";

/** An item that the access column puts in one project, by the cells of the row. */
const inOneProject = (columnId: string) => sql`json_array_length(${pages.props}, ${`$."${columnId}"`}) = 1`;
const projectOf = (columnId: string) => sql<string>`json_extract(${pages.props}, ${`$."${columnId}"[0]`})`;

/**
 * The names that somebody sees with these projects of a database, each with the role it gives: of the columns, and of the options
 * that their items use or that they may choose. For whoever can read all of it: `userId` is told of no option they aren't sent
 * themselves. New items may bring more.
 */
export function namesShown(
  db: DbLike,
  userId: string,
  column: { id: string; databaseId: string },
  databaseId: string,
  given: ReadonlyMap<string, PageRole>,
): NamesShown {
  const properties = listProperties(db, databaseId);
  const ids = JSON.stringify([...given.keys()]);
  const items = db
    .select({ id: pages.id, project: projectOf(column.id), values: pages.props })
    .from(pages)
    .where(
      and(numberedRow(databaseId), isNull(pages.deletedAt), inOneProject(column.id), sql`${projectOf(column.id)} IN (SELECT value FROM json_each(${ids}))`),
    )
    .all()
    .map((row) => ({ ...row, values: (row.values ?? {}) as Parameters<typeof narrowDatabase>[0]["rows"][number] }));
  const known = new Set([...given.keys(), ...items.map(({ id }) => id)]);
  const mayWrite = (project: string) => atLeast(given.get(project), "editor");
  const part = narrowDatabase(
    {
      properties,
      document: storedPresentation(db, databaseId).document,
      rows: items.map(({ values }) => values),
      choosing: [
        ...items.flatMap(({ project, values }) => (mayWrite(project) ? [values] : [])),
        ...[...given.keys()].filter(mayWrite).map((project) => ({ [column.id]: [project] })),
      ],
    },
    { row: (id) => known.has(id), person: () => true, database: () => false, gone: () => false },
  );
  const sent = new Map(columnsAsSent(db, userId, databaseId).map((property) => [property.id, property]));
  const options = (property: DatabaseProperty | undefined) => property?.config.options ?? [];
  return {
    columns: part.properties.map(({ name }) => name),
    options: part.properties.flatMap((property) => {
      if (!hasOptions(property.type)) return [];
      const told = new Set(options(sent.get(property.id)).map(({ id }) => id));
      const names = [...new Set(options(property).flatMap(({ id, name }) => (told.has(id) ? [name] : [])))];
      return names.length ? [{ column: property.name, names }] : [];
    }),
  };
}

/**
 * Who gets access to the rows of a database if access follows one of its relations (`setAccessColumn`), or loses it when it no
 * longer does: the list to show before that is switched, for somebody with `full` on both databases. It says who a project
 * itself is shared with. Whoever can do as much with every row already isn't named: nothing changes for them. Somebody
 * who can only read them all, and gets to write in those of a project, is. `joining`: how many items more each project is about to get.
 */
export function projectAccess(
  db: DbLike,
  userId: string,
  databaseId: string,
  column: { id: string; databaseId: string },
  joining: Record<string, number> = {},
): ProjectAccess {
  const live = and(numberedRow(column.databaseId), isNull(pages.deletedAt));
  const people = db
    .select({ id: pages.id, userId: users.id, name: users.name, role: pagePermissions.role })
    .from(pagePermissions)
    .innerJoin(pages, eq(pages.id, pagePermissions.pageId))
    .innerJoin(users, eq(users.id, pagePermissions.userId))
    .where(live)
    .orderBy(users.name, users.id)
    .all()
    .filter((share) => !atLeast(getPageRole(db, share.userId, databaseId), roleOnItems(share.role)));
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
    .select({ id: pages.id, invitation: invitations })
    .from(invitations)
    .innerJoin(pages, eq(pages.id, invitations.pageId))
    .where(and(live, isNull(invitations.usedAt), gt(invitations.expiresAt, new Date())))
    .orderBy(invitations.email, invitations.id)
    .all()
    .map(({ id, invitation }) => {
      const role = invitation.pageRole ?? "viewer";
      // Judged when it is used: whoever can't open the items can't have given them.
      const ends =
        guestInvitationStatus(db, invitation) === "inviter_lost_access" || !atLeast(mostOnItems(db, invitation.createdBy, databaseId, id), roleOnItems(role));
      return { id, invitationId: invitation.id, email: invitation.email ?? "", role, ends };
    });
  const inProject = and(numberedRow(databaseId), isNull(pages.deletedAt));
  const items = new Map(
    db
      .select({ project: projectOf(column.id), count: sql<number>`count(*)` })
      .from(pages)
      .where(and(inProject, inOneProject(column.id)))
      .groupBy(sql`1`)
      .all()
      .map(({ project, count }) => [project, count]),
  );
  const all = db
    .select({ count: sql<number>`count(*)` })
    .from(pages)
    .where(inProject)
    .get()!.count;
  const placed = [...items.values(), ...Object.values(joining)].reduce((sum, count) => sum + count, 0);
  const given = new Map<string, PageRole>();
  for (const { id, role } of [...people, ...shared, ...invited.filter(({ ends }) => !ends)]) {
    const before = given.get(id);
    if (!before || !atLeast(before, roleOnItems(role))) given.set(id, roleOnItems(role));
  }
  const concerned = new Set([...given.keys(), ...invited.map(({ id }) => id)]);
  const projects = db
    .select({ id: pages.id, title: pages.title })
    .from(pages)
    .where(live)
    .orderBy(pages.position, pages.id)
    .all()
    .flatMap(({ id, title }) => {
      if (!concerned.has(id)) return [];
      const of = <T extends { id: string; name: string; role: PageRole }>(all: T[]) =>
        all.filter((share) => share.id === id).map(({ name, role }) => ({ name, role: roleOnItems(role) }));
      return [
        {
          id,
          title,
          items: (items.get(id) ?? 0) + (joining[id] ?? 0),
          people: of(people),
          groups: of(shared),
          invitations: invited.flatMap(({ id: project, email, role, ends }) =>
            project === id ? [{ email, role: roleOnItems(role), ...(ends && { ends: true as const }) }] : [],
          ),
        },
      ];
    });
  // What somebody agrees to is who gets access through which project. Names, items and columns come and go meanwhile.
  const agreed = [
    ...people.map(({ id, userId, role }) => [id, "person", userId, role]),
    ...shared.map(({ id, groupId, role }) => [id, "group", groupId, role]),
    ...invited.map(({ id, invitationId, ends }) => [id, "invitation", invitationId, ...(ends ? ["ends"] : [])]),
  ]
    .map((share) => share.join(" "))
    .sort();
  return {
    projects,
    ...namesShown(db, userId, column, databaseId, given),
    outside: Math.max(0, all - placed),
    fingerprint: createHash("sha256").update(JSON.stringify(agreed)).digest("hex"),
  };
}
