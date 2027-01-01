import { holdsOne } from "@nibloft/shared/property-meanings";
import { atLeast } from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { listProperties } from "./databases.js";
import { accessColumns, rowScopes } from "./db/schema.js";
import { notFound } from "./http.js";
import { getPageRole, partialDatabases, requirePageRole } from "./permissions.js";
import { requireDatabase, requireRow } from "./row-creation.js";

/** Whether access can follow a relation on this server: single projects can be shared then. */
export const canShareProjects = () => partialDatabases.on;

/**
 * Lets access to the rows of a database follow one of its relations: whoever has a share of the row a relation points to
 * gets access to the rows that point there (`effective_page_access`). With null, access no longer follows any.
 *
 * The relation takes one entry only: a row that points to two gives access through neither.
 *
 * The only function that writes `access_columns`: a copy, an import or a restored export of a database never has one.
 * Give it a transaction. Everything that follows from the row it writes is done by the triggers of db/row-scopes.ts.
 *
 * People who get access see the past of a row from now on, or with `earlierHistory` all of it.
 */
export function setAccessColumn(tx: DbLike, userId: string, databaseId: string, propertyId: string | null, { earlierHistory = false } = {}) {
  if (!partialDatabases.on) throw notFound();
  const { page: database } = requireDatabase(tx, userId, databaseId, "full", { structure: true });
  const ofDatabase = eq(accessColumns.databaseId, databaseId);
  const present = tx.select().from(accessColumns).where(ofDatabase).get();
  if ((present?.propertyId ?? null) === propertyId) return;
  // Taking access away asks nothing of the other database, which may be in the trash.
  if (propertyId === null) {
    tx.delete(accessColumns).where(ofDatabase).run();
    return;
  }
  const property = listProperties(tx, databaseId).find((p) => p.id === propertyId);
  const scopeDatabaseId = property?.type === "relation" ? property.config.databaseId : undefined;
  if (!property || !scopeDatabaseId || scopeDatabaseId === databaseId || !holdsOne(property)) throw notFound();
  const { page: scope } = requirePageRole(tx, userId, scopeDatabaseId, "full");
  if (scope.kind !== "database" || scope.workspaceId !== database.workspaceId) throw notFound();
  tx.delete(accessColumns).where(ofDatabase).run();
  tx.insert(accessColumns).values({ databaseId, propertyId, scopeDatabaseId }).run();
  if (earlierHistory) tx.update(rowScopes).set({ since: 0 }).where(eq(rowScopes.databaseId, databaseId)).run();
}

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
export function showEarlierHistory(tx: DbLike, userId: string, databaseId: string, rowId: string) {
  if (!partialDatabases.on) throw notFound();
  requireDatabase(tx, userId, databaseId, "editor");
  requireRow(tx, userId, databaseId, rowId, "editor");
  const { changes } = tx.update(rowScopes).set({ since: 0 }).where(eq(rowScopes.rowId, rowId)).run();
  // An iPad asks for its comments and notices again only when this has moved.
  if (changes) tx.run(sql`UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1`);
}
