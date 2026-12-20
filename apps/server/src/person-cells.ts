import { atLeast, t, type DatabaseProperty } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { users } from "./db/schema.js";
import { InvalidDatabaseCell } from "./databases.js";
import { notFound } from "./http.js";
import { getChain, isTrashed, roleFromChain, type ChainEntry } from "./permissions.js";
import { pickablePeople } from "./users.js";

/**
 * A person an edit adds to a person cell must be an active account that either the writer's person picker offers
 * (pickablePeople) or that can open the row's database itself (at least view access). The second case keeps what a
 * guest editor's board does: a new card in, or a card dragged into, a member's column names that member, whom a
 * guest's picker never lists. People the cell already names are not judged, so an edit of another person in the same
 * cell still goes through. Every refusal reads the same, whether the account is missing, disabled or without access.
 * The row routes, device commands, API tokens, MCP, buttons and automations share this rule; imports do not use it.
 */
export function assertChoosablePeople(
  db: DbLike,
  userId: string,
  databaseId: string,
  properties: DatabaseProperty[],
  values: Record<string, unknown>,
  current: Record<string, unknown> | null,
) {
  let choosable: Set<string> | undefined;
  let chain: ChainEntry[] | undefined;
  const canOpenDatabase = (personId: string) => {
    const person = db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, personId), eq(users.disabled, false)))
      .get();
    if (!person) return false;
    chain ??= getChain(db, databaseId);
    return chain.length > 0 && !isTrashed(chain) && atLeast(roleFromChain(db, personId, chain), "viewer");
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
      choosable = new Set(pickablePeople(db, user).map(({ id }) => id));
    }
    if (added.some((id) => !choosable!.has(id) && !canOpenDatabase(id)))
      throw new InvalidDatabaseCell(prop.id, "person_unavailable", t("error.personUnavailable", { name: prop.name }));
  }
}
