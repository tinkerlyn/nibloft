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
import { requireRow } from "./row-creation.js";
import { keepOwnLinks, needsProject, projectIn, requireRowMaker, type RowMaker } from "./row-rights.js";
import { placeRow } from "./row-order.js";
import { copyTree, type CopyTarget } from "./templates.js";

/** A copy needs a project of theirs. */
function requireOwnProject({ within }: RowMaker, props: Record<string, unknown> | null | undefined) {
  if (!within) return;
  const project = projectIn(within.column, props);
  if (project === null || !within.projects.has(project)) throw needsProject(within.column);
}

/** The database, if this person may copy a row of it. A copy is a new row: it needs a project of theirs, that of the original. `whole`: see `requireRowMaker`. */
export function requireRowDuplicate(db: DbLike, userId: string, databaseId: string, rowId: string, whole = false) {
  const maker = requireRowMaker(db, userId, databaseId, whole);
  const { page: source } = requireRow(db, userId, maker.page.id, rowId, "viewer");
  if (source.template) throw notFound();
  requireOwnProject(maker, db.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()?.props);
  return maker.page;
}

export function duplicateRow(
  db: Db,
  collab: Collab,
  dataDir: string,
  change: ChangeContext,
  userId: string,
  databaseId: string,
  rowId: string,
  { whole, ...options }: Pick<CopyTarget, "rootId" | "commitCopy" | "onFilesCopied"> & { whole?: boolean } = {},
) {
  const database = requireRowDuplicate(db, userId, databaseId, rowId, whole);
  return copyTree(db, collab, dataDir, rowId, {
    ...options,
    change,
    workspaceId: database.workspaceId,
    parentId: databaseId,
    position: nextPosition(db, database.workspaceId, databaseId),
    userId,
    requireParent: (tx) => requireRowDuplicate(tx, userId, databaseId, rowId, whole),
    onCreate(tx, id) {
      const properties = listProperties(tx, databaseId);
      const props = (tx.select({ props: pages.props }).from(pages).where(eq(pages.id, id)).get()?.props ?? {}) as Record<string, CellValue>;
      // The copy gets its own number. Rows that belong to one row at a time (sub-items, a project's items) stay with the original.
      const omitted = [...properties.filter(isOwnToRow), ...listsOfOwnedRows(tx, properties)].filter((p) => p.id in props);
      for (const p of omitted) delete props[p.id];
      const cut = keepOwnLinks(tx, userId, databaseId, properties, props);
      // Its cells were read before its files were copied: the original can have changed projects since.
      requireOwnProject(requireRowMaker(tx, userId, databaseId, whole), props);
      if (omitted.length || cut.length) {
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
