import { createHmac } from "node:crypto";
import type { MobileDatabasePeople } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { notFound } from "../../http.js";
import { requireDatabase, requireRow } from "../../row-creation.js";
import { pickablePeople } from "../../users.js";
import type { MobilePrincipal } from "../sessions/store.js";

/**
 * The people a device may offer in the person cells of a database: exactly the browser person picker's list for the
 * same account (`GET /api/users`, see pickablePeople), names only, as the picker shows them. Only an account that can
 * edit the database, or the one shared row, reads it: a viewer is offered no picker in the browser either.
 */
export function databasePeople(
  tx: DbLike,
  { user, sessionId }: MobilePrincipal,
  { databaseId, rowId }: { databaseId: string; rowId?: string },
  secret: string,
): MobileDatabasePeople {
  if (rowId) {
    const { page } = requireRow(tx, user.id, databaseId, rowId, "editor");
    if (page.template) throw notFound();
  } else requireDatabase(tx, user.id, databaseId, "editor");
  const people = pickablePeople(tx, user).map(({ id, name }) => ({ id, name }));
  const revision = createHmac("sha256", secret)
    .update(JSON.stringify(["database-people", sessionId, user.id, user.role, databaseId, rowId ?? null, people]))
    .digest("base64url");
  return { revision, users: people };
}
