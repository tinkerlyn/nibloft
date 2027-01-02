import { createHash } from "node:crypto";
import { atLeast, t, type DatabaseProperty } from "@nibloft/shared";
import { ACCESS_CHANGED, type AccessColumnInput, type AccessPreview, type AccessProblem, type AccessSetting } from "@nibloft/shared/project-sharing";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { audit } from "./audit.js";
import type { DbLike } from "./db/index.js";
import { listProperties } from "./databases.js";
import { accessColumns, rowScopes, users } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { getPageMeta, listDescendants, type PageMeta } from "./pages.js";
import { accessColumnOf, getPageRole, partialDatabases } from "./permissions.js";
import { projectAccess } from "./project-access.js";
import { requireDatabase, requireRow } from "./row-creation.js";

/** Whether access can follow a relation on this server: single projects can be shared then. */
export const canShareProjects = () => partialDatabases.on;

/** Who did it, for the log: also where a change was made in several steps and no request is at hand. */
const actorOf = (db: DbLike, userId: string) =>
  db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.id, userId)).get() ?? null;

/** Why access to the rows of a database can't follow one of its relations, for this person. Undefined: it can. */
function problemOf(db: DbLike, userId: string, database: PageMeta, { type, config }: DatabaseProperty): AccessProblem | undefined {
  if (type !== "relation" || !config.databaseId || config.databaseId === database.id) return "unfit";
  // First, so that nothing is said of a database they can't open.
  if (getPageRole(db, userId, config.databaseId) !== "full") return "rights";
  const scope = getPageMeta(db, config.databaseId)!;
  if (scope.kind !== "database" || scope.workspaceId !== database.workspaceId) return "unfit";
  return holdsOne({ type, config }) ? undefined : "one_entry";
}

/** The setting of a database, for who may change its columns; and what it could be, for who may share the database. */
export function accessSetting(db: DbLike, userId: string, databaseId: string): AccessSetting {
  if (!partialDatabases.on) throw notFound();
  const { page, role } = requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const propertyId = accessColumnOf(db, databaseId);
  if (role !== "full") return { propertyId };
  const columns = listProperties(db, databaseId).flatMap((property) => {
    if (property.type !== "relation" || property.config.databaseId === databaseId) return [];
    const problem = problemOf(db, userId, page, property);
    return [{ id: property.id, ...(problem && { problem }) }];
  });
  return { propertyId, columns };
}

/** What another setting would do, and the word that agrees to exactly that. Needs the same rights as setting it. */
function previewAccess(db: DbLike, userId: string, databaseId: string, propertyId: string | null): AccessPreview {
  const { page } = requireDatabase(db, userId, databaseId, "full", { structure: true });
  const columnId = propertyId ?? accessColumnOf(db, databaseId);
  const column = listProperties(db, databaseId).find(({ id }) => id === columnId);
  const problem = column && problemOf(db, userId, page, column);
  if (propertyId !== null && (!column || problem)) throw notFound();
  const access = column && !problem ? projectAccess(db, userId, databaseId, { id: column.id, databaseId: column.config.databaseId! }) : null;
  // The names they would see belong to what somebody agrees to: a column made meanwhile is on the next list.
  const names =
    propertyId && access
      ? createHash("sha256")
          .update(JSON.stringify([access.columns, access.options]))
          .digest("hex")
          .slice(0, 16)
      : "";
  // It is for this change alone: another column with the same projects has other items.
  return { access, confirm: `${access?.fingerprint ?? ""}${names}.${propertyId ? "to" : "off"}.${columnId}` };
}

/**
 * Carries out what somebody asked for the access column of a database, in one transaction: nothing but the list of whom it concerns
 * until they agreed to that list, as it still is now.
 */
export function changeAccess(tx: DbLike, req: FastifyRequest, userId: string, databaseId: string, input: AccessColumnInput): AccessPreview | { done: true } {
  if (!partialDatabases.on) throw notFound();
  const { propertyId, confirm, earlierHistory } = input;
  const follows = accessColumnOf(tx, databaseId);
  // First off, which says who loses what, then on with another one.
  if (propertyId !== null && follows && follows !== propertyId) {
    requireDatabase(tx, userId, databaseId, "full", { structure: true });
    assertKeepsOne(
      tx,
      databaseId,
      listProperties(tx, databaseId).find(({ id }) => id === follows)!,
    );
  }
  const preview = previewAccess(tx, userId, databaseId, propertyId);
  if (confirm === undefined) return preview;
  if (confirm !== preview.confirm) throw new HttpError(409, ACCESS_CHANGED, t("error.accessChanged"), { ...preview });
  setAccessColumn(tx, userId, databaseId, propertyId, { earlierHistory, req });
  return { done: true };
}

/**
 * Lets access to the rows of a database follow one of its relations: whoever has a share of the row a relation points to
 * gets access to the rows that point there (`effective_page_access`). With null, access no longer follows any.
 *
 * The relation takes one entry only: a row that points to two gives access through neither.
 *
 * The only function that writes `access_columns`: a copy, an import or a restored export of a database never has one.
 * Give it a transaction. Everything that follows from the row it writes is done by the triggers of db/row-scopes.ts.
 * Whom it concerns is for the caller to show first (`changeAccess`).
 *
 * People who get access see the past of a row from now on, or with `earlierHistory` all of it.
 */
export function setAccessColumn(
  tx: DbLike,
  userId: string,
  databaseId: string,
  propertyId: string | null,
  { earlierHistory = false, req = null }: { earlierHistory?: boolean; req?: FastifyRequest | null } = {},
) {
  if (!partialDatabases.on) throw notFound();
  const { page: database } = requireDatabase(tx, userId, databaseId, "full", { structure: true });
  const ofDatabase = eq(accessColumns.databaseId, databaseId);
  const present = tx.select().from(accessColumns).where(ofDatabase).get();
  if ((present?.propertyId ?? null) === propertyId) return;
  const properties = listProperties(tx, databaseId);
  const log = (action: "database.access_set" | "database.access_removed", columnId: string) =>
    audit(
      tx,
      req,
      {
        action,
        actor: actorOf(tx, userId),
        target: { type: "page", id: databaseId, label: database.title },
        details: { column: properties.find(({ id }) => id === columnId)?.name ?? "", ...(earlierHistory && { earlierHistory }) },
      },
      { atomic: true },
    );
  // Taking access away asks nothing of the other database, which may be in the trash.
  if (propertyId === null) {
    tx.delete(accessColumns).where(ofDatabase).run();
    log("database.access_removed", present!.propertyId);
    return;
  }
  const property = properties.find((p) => p.id === propertyId);
  if (!property || problemOf(tx, userId, database, property)) throw notFound();
  tx.delete(accessColumns).where(ofDatabase).run();
  tx.insert(accessColumns).values({ databaseId, propertyId, scopeDatabaseId: property.config.databaseId! }).run();
  if (earlierHistory) tx.update(rowScopes).set({ since: 0 }).where(eq(rowScopes.databaseId, databaseId)).run();
  log("database.access_set", propertyId);
}

/** While access follows it, a relation keeps to one entry: with two, a row would leave everybody who reads it by its project. */
export function assertKeepsOne(db: DbLike, databaseId: string, property: Pick<DatabaseProperty, "id" | "name">) {
  if (accessColumnOf(db, databaseId) === property.id) throw new HttpError(409, "access_follows", t("error.accessFollows", { name: property.name }));
}

/** Whether access follows a column in one of these pages or below: in a copy of them it doesn't (docs/TRACKER_CONTRACTS.md, "Access to rows"). */
export const copyLosesAccess = (db: DbLike, page: Pick<PageMeta, "id" | "kind">) =>
  partialDatabases.on && [page, ...listDescendants(db, page.id)].some(({ id, kind }) => kind === "database" && accessColumnOf(db, id));

/**
 * For who may show them more: from when on people who have only the project of an item see its past, if that isn't all of it
 * (`historyStart`).
 */
export function projectHistory(db: DbLike, userId: string, rowId: string): { projectSince?: string } {
  if (!partialDatabases.on) return {};
  const scope = db.select({ databaseId: rowScopes.databaseId, since: rowScopes.since }).from(rowScopes).where(eq(rowScopes.rowId, rowId)).get();
  if (!scope?.since || !atLeast(getPageRole(db, userId, scope.databaseId), "editor")) return {};
  return { projectSince: new Date(scope.since).toISOString() };
}

/** Shows people who have only the project of an item all of its past: versions, comments and activity. In a transaction. */
export function showEarlierHistory(tx: DbLike, userId: string, databaseId: string, rowId: string, req: FastifyRequest | null = null) {
  if (!partialDatabases.on) throw notFound();
  requireDatabase(tx, userId, databaseId, "editor");
  const { page } = requireRow(tx, userId, databaseId, rowId, "editor");
  const { changes } = tx
    .update(rowScopes)
    .set({ since: 0 })
    .where(sql`${rowScopes.rowId} = ${rowId} AND ${rowScopes.since} <> 0`)
    .run();
  if (!changes) return;
  // An iPad asks for its comments and notices again only when this has moved.
  tx.run(sql`UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1`);
  audit(
    tx,
    req,
    { action: "page.earlier_history_shown", actor: actorOf(tx, userId), target: { type: "page", id: rowId, label: page.title } },
    { atomic: true },
  );
}
