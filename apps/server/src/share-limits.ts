import { atLeast, maxRole, t, type PageRole } from "@nibloft/shared";
import { roleOnItems } from "@nibloft/shared/project-sharing";
import type { DbLike } from "./db/index.js";
import { HttpError } from "./http.js";
import type { PageMeta } from "./pages.js";
import { databasesFollowing, getPageRole, givenByProject } from "./permissions.js";

/**
 * Nobody gives more than they have. Full access to a page is enough to share it, but a project takes its items along: somebody may
 * have full access to the projects, or to one, and none to the items. So every place that writes a share of a page asks
 * here, and an invitation is judged once more when it is used, by what its sender has then.
 */

type Page = Pick<PageMeta, "id" | "kind" | "parentId"> & { template: boolean | number };

/** The most somebody may give on the items in a database by sharing this project: what they have on all of them, or by full access to the project itself. */
export const mostOnItems = (db: DbLike, userId: string, databaseId: string, projectId: string): PageRole | null => {
  // Also of a database in the trash: the share would count once it is back.
  const whole = getPageRole(db, userId, databaseId, { includeTrashed: true });
  return maxRole(whole && roleOnItems(whole), givenByProject(db, userId, projectId));
};

/** The databases whose items come along with this page, and the most this person may give on them. None for a page that is no project. */
export const itemsGivenWith = (db: DbLike, userId: string, page: Page) =>
  page.kind === "row" && page.parentId && !page.template
    ? databasesFollowing(db, page.parentId).map((column) => ({ ...column, most: mostOnItems(db, userId, column.databaseId, page.id) }))
    : [];

/** Whether somebody may share a page with this role, as far as what comes along with it goes. */
export const mayGive = (db: DbLike, userId: string, page: Page, role: PageRole): boolean =>
  itemsGivenWith(db, userId, page).every(({ most }) => atLeast(most, roleOnItems(role)));

/**
 * `had`: the share there is already. Leaving it or making it less gives nothing. Full access is more than an editor's here, though it
 * is the same on the items: with it somebody can share the project themselves.
 */
export function assertMayGive(db: DbLike, userId: string, page: Page, role: PageRole, had?: PageRole) {
  if ((had && atLeast(had, role)) || mayGive(db, userId, page, role)) return;
  const none = itemsGivenWith(db, userId, page).some(({ most }) => !most);
  throw new HttpError(403, "share_beyond_own", t(none ? "error.shareNeedsItems" : "error.shareBeyondOwn"));
}
