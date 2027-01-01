import { and, eq, isNull, max, placeholder, sql } from "drizzle-orm";
import { resolvePageType, type PageDetail, type PageRole, type PageSummary } from "@nibloft/shared";
import type { Db, DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { catalogReorder } from "./mobile/catalog/reorder.js";
import { hasItemAlone, type ChainEntry } from "./permissions.js";

export type PageRow = typeof pages.$inferSelect;

export function toSummary(p: Pick<PageRow, "id" | "kind" | "pageType" | "workspaceId" | "parentId" | "title" | "icon" | "position">): PageSummary {
  return {
    id: p.id,
    kind: p.kind,
    pageType: resolvePageType(p.kind, p.pageType),
    workspaceId: p.workspaceId,
    parentId: p.parentId,
    title: p.title,
    icon: p.icon,
    position: p.position,
  };
}

/** `toSummary` for one person: of an item they have by itself, without its place among the others. */
export function summaryFor(db: DbLike, userId: string) {
  const alone = new Map<string, boolean>();
  return (page: Parameters<typeof toSummary>[0]): PageSummary => {
    if (page.kind !== "row" || page.parentId === null) return toSummary(page);
    let answer = alone.get(page.parentId);
    if (answer === undefined) alone.set(page.parentId, (answer = hasItemAlone(db, userId, page)));
    return { ...toSummary(page), ...(answer && { position: 0 }) };
  };
}

export function toDetail(p: PageMeta, role: PageRole, breadcrumb: PageDetail["breadcrumb"], home = false): PageDetail {
  return {
    ...toSummary(p),
    role,
    breadcrumb,
    description: p.description,
    fullWidth: p.fullWidth,
    propertiesView: p.propertiesView,
    cover: p.cover,
    coverPosition: p.coverPosition,
    coverCredit: p.coverCredit ?? null,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    home,
    template: p.template,
    locked: p.locked,
  };
}

/**
 * Drops pages that are in the trash, directly or through an ancestor.
 * `rows` must contain every page of the subtrees involved (typically a whole workspace).
 */
export function withoutTrashed<T extends { id: string; parentId: string | null; deletedAt: Date | null }>(rows: T[]): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const memo = new Map<string, boolean>();
  const trashed = (id: string, seen = new Set<string>()): boolean => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const row = byId.get(id);
    let result = false;
    if (row) {
      if (row.deletedAt) result = true;
      else if (row.parentId && !seen.has(row.parentId)) {
        seen.add(id);
        result = trashed(row.parentId, seen);
      }
    }
    memo.set(id, result);
    return result;
  };
  return rows.filter((r) => !trashed(r.id));
}

export function sortPages<T extends { position: number; createdAt: Date }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime());
}

/** Page columns without the (possibly large) content. */
export const pageMeta = {
  id: pages.id,
  workspaceId: pages.workspaceId,
  parentId: pages.parentId,
  kind: pages.kind,
  pageType: pages.pageType,
  title: pages.title,
  icon: pages.icon,
  description: pages.description,
  fullWidth: pages.fullWidth,
  propertiesView: pages.propertiesView,
  cover: pages.cover,
  coverPosition: pages.coverPosition,
  coverCredit: pages.coverCredit,
  position: pages.position,
  createdBy: pages.createdBy,
  createdAt: pages.createdAt,
  updatedAt: pages.updatedAt,
  deletedAt: pages.deletedAt,
  deletedBy: pages.deletedBy,
  template: pages.template,
  defaultTemplateId: pages.defaultTemplateId,
  locked: pages.locked,
};
export type PageMeta = Omit<PageRow, "contentState" | "contentJson" | "contentText" | "cellsText" | "props" | "syncClock" | "fieldClock" | "updatedBy">;

/**
 * Pages listed in page trees. Database rows are pages too, but they are listed inside their database; the content of a
 * synced block is a hidden page, shown only where the block is.
 */
export const inTree = <T extends { kind: string }>(p: T) => p.kind !== "row" && p.kind !== "block";

/**
 * The pages of a list that belong in its tree: without rows and synced blocks, and without the pages below them (a
 * database inside a row is shown in that row, not as a page of its own at the top of the tree).
 */
export function treePages<T extends { id: string; kind: string; parentId: string | null }>(list: T[]): T[] {
  const byId = new Map(list.map((p) => [p.id, p]));
  const hidden = new Map<string, boolean>();
  const isHidden = (p: T): boolean => {
    const known = hidden.get(p.id);
    if (known !== undefined) return known;
    hidden.set(p.id, false); // a loop in the parents ends here
    const parent = p.parentId ? byId.get(p.parentId) : undefined;
    const result = !inTree(p) || (parent ? isHidden(parent) : false);
    hidden.set(p.id, result);
    return result;
  };
  return list.filter((p) => !isHidden(p));
}

export function getPageMeta(db: DbLike, id: string): PageMeta | undefined {
  return db.select(pageMeta).from(pages).where(eq(pages.id, id)).get();
}

/** Pages and databases, written as in pages_tree_idx: SQLite doesn't use that index for a bound or reworded condition. */
export const treeKinds = sql`${pages.kind} IN ('page', 'database')`;
/** Oldest entry first. The "+" keeps SQLite from choosing a slower index because it is already in this order. */
export const byRowid = sql`+${pages}.rowid`;

export function listWorkspacePages(db: Db, workspaceId: string): PageMeta[] {
  const rows = db.select(pageMeta).from(pages).where(and(eq(pages.workspaceId, workspaceId), treeKinds)).orderBy(byRowid).all();
  // A page can be below a row or a synced block. Those parents are needed too: they hide the pages below them, and one
  // of them, or a page above it, may be in the trash. The "+" has SQLite look them up by id, not read the whole space.
  const known = new Set(rows.map((p) => p.id));
  for (let level = rows; level.length; ) {
    const missing = [...new Set(level.map((p) => p.parentId))].filter((id) => id !== null && !known.has(id));
    if (!missing.length) break;
    level = db
      .select(pageMeta)
      .from(pages)
      .where(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify(missing)})) AND +${pages.workspaceId} = ${workspaceId}`)
      .all();
    for (const parent of level) {
      known.add(parent.id);
      rows.push(parent);
    }
  }
  return treePages(sortPages(withoutTrashed(rows)));
}

/** All live descendants of a page (not including the page itself). */
export function listDescendants(db: DbLike, pageId: string, opts: { includeTrashed?: boolean; scanLimit?: number; onLimit?: () => never } = {}): PageMeta[] {
  const ids = db
    .all<{ id: string }>(
      sql`
      WITH RECURSIVE sub(id, depth) AS (
        SELECT id, 0 FROM pages WHERE parent_id = ${pageId}
        UNION ALL
        SELECT p.id, sub.depth + 1 FROM pages p JOIN sub ON p.parent_id = sub.id WHERE sub.depth < 1000
      )
      SELECT id FROM sub ${opts.scanLimit === undefined ? sql`` : sql`LIMIT ${opts.scanLimit + 1}`}
    `,
    )
    .map((r) => r.id);
  if (opts.scanLimit !== undefined && ids.length > opts.scanLimit) opts.onLimit?.();
  if (ids.length === 0) return [];
  const rows = db
    .select(pageMeta)
    .from(pages)
    .where(sql`${pages.id} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`)
    .all();
  if (opts.includeTrashed) return sortPages(rows);
  // The root itself is live here; drop subtrees that were trashed individually.
  const live = withoutTrashed(rows.map((r) => (r.parentId === pageId ? { ...r, parentId: null } : r)));
  const liveIds = new Set(live.map((r) => r.id));
  return sortPages(rows.filter((r) => liveIds.has(r.id)));
}

export function nextPosition(db: DbLike, workspaceId: string, parentId: string | null): number {
  const row = db
    .select({ max: max(pages.position) })
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), parentId ? eq(pages.parentId, parentId) : isNull(pages.parentId)))
    .get();
  return (row?.max ?? -1) + 1;
}

/** Renumbers live siblings so that `pageId` sits at `index`. */
export function placeAmongSiblings(db: DbLike, page: PageMeta, index: number | undefined): void {
  const siblings = sortPages(
    db
      .select(pageMeta)
      .from(pages)
      .where(
        and(
          eq(pages.workspaceId, page.workspaceId),
          page.parentId ? eq(pages.parentId, page.parentId) : isNull(pages.parentId),
          isNull(pages.deletedAt),
        ),
      )
      .all(),
  ).filter((p) => p.id !== page.id);
  const at = index === undefined ? siblings.length : Math.min(index, siblings.length);
  siblings.splice(at, 0, page);
  catalogReorder(db, (tx) => {
    const setPosition = tx.update(pages).set({ position: sql`${placeholder("position")}` }).where(eq(pages.id, placeholder("id"))).prepare();
    siblings.forEach((p, i) => {
      if (p.position !== i || p.id === page.id) setPosition.run({ id: p.id, position: i });
    });
  });
}

export function breadcrumbFor(chain: ChainEntry[], canSee: (entry: ChainEntry) => boolean): PageDetail["breadcrumb"] {
  // chain = [page, parent, ..., root]; keep visible ancestors, root first.
  return chain
    .slice(1)
    .reverse()
    .filter(canSee)
    .map((c) => ({ id: c.id, kind: c.kind, title: c.title, icon: c.icon }));
}
