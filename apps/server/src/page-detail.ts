import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./db/index.js";
import { effectivePageAccess } from "./db/schema.js";
import { homePageOf } from "./home.js";
import { breadcrumbFor, summaryFor, toDetail } from "./pages.js";
import { getWorkspaceRole, hasProjectsIn, pageReader, requirePageRole, requiresLocalPageShares, type ChainEntry } from "./permissions.js";
import { featureSetting } from "./sharing-policy.js";
import { isWatching } from "./watching.js";

export function readablePageDetail(db: Db, userId: string, pageId: string) {
  const { page, chain, role } = requirePageRole(db, userId, pageId, "viewer");
  const isMember = getWorkspaceRole(db, userId, page.workspaceId) !== null;
  const localOnly = chain.length > 1 && requiresLocalPageShares(db, userId, page.workspaceId);
  let visibleFrom = chain.length; // ancestors at index < visibleFrom are visible
  if (!isMember) {
    const shared = new Map(
      db
        .select({ id: effectivePageAccess.pageId, localOnly: sql<number>`min(${effectivePageAccess.localOnly})` })
        .from(effectivePageAccess)
        .where(
          and(
            eq(effectivePageAccess.userId, userId),
            inArray(
              effectivePageAccess.pageId,
              chain.map((c) => c.id),
            ),
          ),
        )
        .groupBy(effectivePageAccess.pageId)
        .all()
        .map((r) => [r.id, r.localOnly]),
    );
    visibleFrom = Math.max(...chain.map((c, i) => (shared.has(c.id) && (c.workspaceId === page.workspaceId || (!localOnly && shared.get(c.id) === 0)) ? i + 1 : 0)));
  }
  const ancestors = chain.slice(1);
  const canReadOutside = pageReader(
    db,
    userId,
    ancestors.filter((c) => c.workspaceId !== page.workspaceId).map((c) => c.id),
  );
  const canSee = (c: ChainEntry) => (c.workspaceId === page.workspaceId ? chain.indexOf(c) < visibleFrom : canReadOutside(c.id));
  const breadcrumb = breadcrumbFor(chain, canSee);
  const parent = ancestors[0];
  // An unconfigured direct share historically returned its same-space parent ID without a breadcrumb.
  const legacyParent = !localOnly && parent?.workspaceId === page.workspaceId && visibleFrom === 1 && featureSetting(db, page.workspaceId, "guests") === undefined;
  // Whoever has the items of a project works with the part of the database that is theirs, by its id. The path has no title of it.
  const opens = () => page.kind === "row" && hasProjectsIn(db, userId, page.parentId!);
  const parentId = parent && (canSee(parent) || legacyParent || opens()) ? page.parentId : null;
  const { position } = summaryFor(db, userId)(page);
  return { ...toDetail({ ...page, parentId, position }, role, breadcrumb, homePageOf(db, userId) === page.id), watching: isWatching(db, userId, page.id) };
}
