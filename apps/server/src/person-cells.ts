import { atLeast, t, type DatabaseProperty } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { users } from "./db/schema.js";
import { InvalidDatabaseCell } from "./databases.js";
import { notFound } from "./http.js";
import { withoutTokenScope } from "./api-tokens.js";
import { accessColumnOf, databaseAccess, getPageRole, pageRolesForReaders } from "./permissions.js";
import { projectIn } from "./row-rights.js";
import { pickablePeople } from "./users.js";

/**
 * A person an edit adds to a person cell must be an active account that either the writer's person picker offers
 * (pickablePeople) or that can open the row's database itself (at least view access). The second case keeps what a
 * guest editor's board does: a new card in, or a card dragged into, a member's column names that member, whom a
 * guest's picker never lists. People the cell already names are not judged, so an edit of another person in the same
 * cell still goes through. Every refusal reads the same, whether the account is missing, disabled or without access.
 * The row routes, device commands, API tokens, MCP, buttons and automations share this rule; imports do not use it.
 *
 * Where access follows the project of a row, the second case asks whether they can read the row as the change leaves it (`after`),
 * and an editor of some projects only can name nobody else.
 */
export function assertChoosablePeople(
  db: DbLike,
  userId: string,
  databaseId: string,
  properties: DatabaseProperty[],
  values: Record<string, unknown>,
  current: Record<string, unknown> | null,
  after?: { rowId?: string; values: Record<string, unknown> },
) {
  let choosable: Set<string> | undefined;
  const canOpen = (personId: string) => {
    const person = db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, personId), eq(users.disabled, false)))
      .get();
    return !!person && readsRow(db, personId, databaseId, after);
  };
  for (const prop of properties) {
    const value = values[prop.id];
    if (prop.type !== "person" || !Array.isArray(value) || value.length > 100) continue;
    const saved = current?.[prop.id];
    const kept = new Set(Array.isArray(saved) ? saved : []);
    // Anything but an id is left to validateValues, which refuses it.
    const added = value.filter((id): id is string => typeof id === "string" && !kept.has(id));
    if (!added.length) continue;
    if (!choosable) {
      const user = db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId)).get();
      if (!user) throw notFound();
      const onlyReaders = accessColumnOf(db, databaseId) !== null && !atLeast(getPageRole(db, userId, databaseId), "editor");
      choosable = new Set(onlyReaders ? [] : pickablePeople(db, user).map(({ id }) => id));
    }
    if (added.some((id) => !choosable!.has(id) && !canOpen(id)))
      throw new InvalidDatabaseCell(prop.id, "person_unavailable", t("error.personUnavailable", { name: prop.name }));
  }
}

/** Whether somebody can read a row with these cells: through the database, the project the cells name, or a share of the row itself. */
function readsRow(db: DbLike, personId: string, databaseId: string, { rowId, values }: { rowId?: string; values: Record<string, unknown> } = { values: {} }) {
  const access = databaseAccess(db, personId, databaseId);
  if (!access || access.kind === "whole") return access !== null;
  const column = accessColumnOf(db, databaseId);
  const project = column && projectIn({ id: column }, values);
  return (!!project && access.projects.has(project)) || (!!rowId && access.shared.has(rowId));
}

/** The people somebody is offered for a person cell of a row: those of their directory, and where access follows the project of a row, those of them who can read it. */
export function choosablePeople(db: DbLike, user: Parameters<typeof pickablePeople>[1], databaseId: string, rowId: string): { id: string; name: string }[] {
  const people = pickablePeople(db, user).map(({ id, name }) => ({ id, name }));
  if (accessColumnOf(db, databaseId) === null) return people;
  return withoutTokenScope(() => {
    const role = pageRolesForReaders(
      db,
      people.map(({ id }) => id),
      [rowId],
    );
    return people.filter(({ id }) => role(id, rowId));
  });
}
