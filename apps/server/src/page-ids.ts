import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { retiredPageIds } from "./db/schema.js";

export function reservedPageId(db: DbLike, id: string) {
  return db.select({ id: retiredPageIds.id }).from(retiredPageIds).where(eq(retiredPageIds.id, id)).get();
}

export function newUnreservedPageId(db: DbLike) {
  let id: string;
  do {
    id = randomUUID();
  } while (reservedPageId(db, id));
  return id;
}
