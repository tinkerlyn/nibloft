import { holdsOne } from "@nibloft/shared/property-meanings";
import { eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { listProperties } from "./databases.js";
import { accessColumns, rowScopes } from "./db/schema.js";
import { notFound } from "./http.js";
import { partialDatabases, requirePageRole } from "./permissions.js";
import { requireDatabase } from "./row-creation.js";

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
