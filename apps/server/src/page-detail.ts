import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./db/index.js";
import { effectivePagePermissions } from "./db/schema.js";
import { homePageOf } from "./home.js";
import { breadcrumbFor, toDetail } from "./pages.js";
import { getWorkspaceRole, requirePageRole } from "./permissions.js";

export function readablePageDetail(db: Db, userId: string, pageId: string) {
  const { page, chain, role } = requirePageRole(db, userId, pageId, "viewer");
  const isMember = getWorkspaceRole(db, userId, page.workspaceId) !== null;
  let visibleFrom = chain.length; // ancestors at index < visibleFrom are visible
  if (!isMember) {
    const shared = new Set(
      db
        .select({ id: effectivePagePermissions.pageId })
        .from(effectivePagePermissions)
        .where(
          and(
            eq(effectivePagePermissions.userId, userId),
            inArray(
              effectivePagePermissions.pageId,
              chain.map((c) => c.id),
            ),
          ),
        )
        .all()
        .map((r) => r.id),
    );
    visibleFrom = Math.max(...chain.map((c, i) => (shared.has(c.id) ? i + 1 : 0)));
  }
  const breadcrumb = breadcrumbFor(chain, (c) => chain.indexOf(c) < visibleFrom);
  return toDetail(page, role, breadcrumb, homePageOf(db, userId) === page.id);
}
