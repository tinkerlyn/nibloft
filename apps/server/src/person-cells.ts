import { t, type CellValue, type DatabaseProperty } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { users } from "./db/schema.js";
import { InvalidDatabaseCell } from "./databases.js";
import { notFound } from "./http.js";
import { pickablePeople } from "./users.js";

/**
 * A person cell takes only people the editor's person picker offers (pickablePeople: active accounts of their
 * directory). People the cell already names stay, even once they are disabled or no longer in the directory, so an
 * edit of another person in the same cell still goes through. The browser, devices and API tokens share this rule.
 */
export function assertChoosablePeople(
  db: DbLike,
  userId: string,
  properties: DatabaseProperty[],
  values: Record<string, CellValue>,
  current: Record<string, CellValue> | null,
) {
  let choosable: Set<string> | undefined;
  for (const prop of properties) {
    const value = values[prop.id];
    if (prop.type !== "person" || !Array.isArray(value)) continue;
    const kept = new Set(Array.isArray(current?.[prop.id]) ? (current[prop.id] as string[]) : []);
    const added = (value as string[]).filter((id) => !kept.has(id));
    if (!added.length) continue;
    if (!choosable) {
      const user = db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, userId)).get();
      if (!user) throw notFound();
      choosable = new Set(pickablePeople(db, user).map(({ id }) => id));
    }
    if (added.some((id) => !choosable!.has(id)))
      throw new InvalidDatabaseCell(prop.id, "person_unavailable", t("error.personUnavailable", { name: prop.name }));
  }
}
