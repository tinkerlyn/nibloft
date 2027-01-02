import type { FavoriteView, ViewType } from "@nibloft/shared";
import { and, asc, eq, max } from "drizzle-orm";
import { readPart, viewOfPart } from "./database-part.js";
import type { DbLike } from "./db/index.js";
import { favoriteViews } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { databaseAccess, type DatabaseAccess } from "./permissions.js";
import { viewPlace } from "./view-watching.js";

/**
 * The saved views somebody starred, shown below their favorite pages. Starring one gives no right: what is listed is what
 * they may open now, so a view is gone with the access to it and back with the access, and so with a database in the trash.
 */

type Part = Extract<DatabaseAccess, { kind: "part" }>;

/** One question for each database, however many of its views are asked about. */
function asking(db: DbLike, userId: string) {
  const accesses = new Map<string, DatabaseAccess | null>();
  const parts = new Map<string, ReturnType<typeof readPart>>();
  return {
    access(databaseId: string) {
      if (!accesses.has(databaseId)) accesses.set(databaseId, databaseAccess(db, userId, databaseId));
      return accesses.get(databaseId)!;
    },
    part(access: Part) {
      let part = parts.get(access.page.id);
      if (!part) parts.set(access.page.id, (part = readPart(db, userId, access)));
      return part;
    },
  };
}

/** Whether somebody with a part of a database is told of this view: one on a page that they can read, and that names nothing hidden. */
function toldOf(part: ReturnType<typeof readPart>, viewId: string) {
  try {
    viewOfPart(part, viewId);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 404) return false;
    throw error;
  }
}

/** A view as this person may open it by its address now, or null. */
function openable(db: DbLike, userId: string, viewId: string, asked = asking(db, userId)): FavoriteView | null {
  const found = viewPlace(db, userId, viewId, (databaseId) => asked.access(databaseId));
  if (!found) return null;
  const { view, access, host } = found;
  // Nobody opens the page that holds a synced block.
  if (host?.kind === "block") return null;
  // A part of a database opens with no view of the database's own.
  if (access.kind === "part" && !(host && access.opens && toldOf(asked.part(access), viewId))) return null;
  const { id, title, icon } = access.page;
  return {
    id: view.id,
    name: view.name,
    type: view.type as ViewType,
    database: { id, title, icon, workspaceId: access.page.workspaceId },
    page: host && { id: host.id, title: host.title, workspaceId: host.workspaceId },
  };
}

/** Somebody's favorite views that they can open, in their order. */
export function listFavoriteViews(db: DbLike, userId: string): FavoriteView[] {
  const asked = asking(db, userId);
  return db
    .select({ viewId: favoriteViews.viewId })
    .from(favoriteViews)
    .where(eq(favoriteViews.userId, userId))
    .orderBy(asc(favoriteViews.position), asc(favoriteViews.createdAt), asc(favoriteViews.viewId))
    .all()
    .flatMap(({ viewId }) => openable(db, userId, viewId, asked) ?? []);
}

/** Stars a view, after the others. One they can't open is answered like one that doesn't exist. */
export function addFavoriteView(db: DbLike, userId: string, viewId: string) {
  if (!openable(db, userId, viewId)) throw notFound();
  const last = db.select({ n: max(favoriteViews.position) }).from(favoriteViews).where(eq(favoriteViews.userId, userId)).get()?.n ?? -1;
  db.insert(favoriteViews)
    .values({ userId, viewId, position: last + 1 })
    .onConflictDoNothing()
    .run();
}

/** Needs no right: only one's own star goes. */
export function removeFavoriteView(db: DbLike, userId: string, viewId: string) {
  db.delete(favoriteViews)
    .where(and(eq(favoriteViews.userId, userId), eq(favoriteViews.viewId, viewId)))
    .run();
}

/** Only one's own stars move; an id that isn't one of them says and does nothing. */
export function reorderFavoriteViews(db: DbLike, userId: string, viewIds: string[]) {
  viewIds.forEach((viewId, position) =>
    db
      .update(favoriteViews)
      .set({ position })
      .where(and(eq(favoriteViews.userId, userId), eq(favoriteViews.viewId, viewId)))
      .run(),
  );
}
