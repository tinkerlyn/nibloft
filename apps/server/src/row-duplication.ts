import type { CellValue } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import { eq } from "drizzle-orm";
import type { Collab } from "./collab.js";
import { listProperties, listsOfOwnedRows, syncTwin } from "./databases.js";
import type { Db, DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { notFound } from "./http.js";
import { isOwnToRow, settleKeys } from "./item-keys.js";
import { nextPosition } from "./pages.js";
import { inaccessibleRelations, requireDatabase, requireRow } from "./row-creation.js";
import { placeRow } from "./row-order.js";
import { copyTree, type CopyTarget } from "./templates.js";

export function requireRowDuplicate(db: DbLike, userId: string, databaseId: string, rowId: string) {
  const { page: database } = requireDatabase(db, userId, databaseId, "editor");
  const { page: source } = requireRow(db, userId, database.id, rowId, "viewer");
  if (source.template) throw notFound();
  return database;
}

export function duplicateRow(
  db: Db,
  collab: Collab,
  dataDir: string,
  change: ChangeContext,
  userId: string,
  databaseId: string,
  rowId: string,
  options: Pick<CopyTarget, "rootId" | "commitCopy" | "onFilesCopied"> = {},
) {
  const database = requireRowDuplicate(db, userId, databaseId, rowId);
  return copyTree(db, collab, dataDir, rowId, {
    ...options,
    change,
    workspaceId: database.workspaceId,
    parentId: databaseId,
    position: nextPosition(db, database.workspaceId, databaseId),
    userId,
    beforeCommit: (tx) => requireRowDuplicate(tx, userId, databaseId, rowId),
    onCreate(tx, id) {
      const properties = listProperties(tx, databaseId);
      const props = (tx.select({ props: pages.props }).from(pages).where(eq(pages.id, id)).get()?.props ?? {}) as Record<string, CellValue>;
      // The copy gets its own number. Rows that belong to one row at a time (sub-items, a project's items) stay with the original.
      const omitted = [...properties.filter(isOwnToRow), ...listsOfOwnedRows(tx, properties)].filter((p) => p.id in props);
      omitted.push(...inaccessibleRelations(tx, userId, properties, props));
      if (omitted.length) {
        for (const p of omitted) delete props[p.id];
        tx.update(pages).set({ props }).where(eq(pages.id, id)).run();
      }
      for (const p of properties) {
        const targets = props[p.id];
        if (p.type === "relation" && Array.isArray(targets)) syncTwin(tx, p, id, [], targets as string[]);
      }
      placeRow(tx, databaseId, id, { after: rowId });
      settleKeys(tx, databaseId, [id]);
    },
  });
}
