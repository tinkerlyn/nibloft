import type { FastifyPluginAsync } from "fastify";
import { asc, eq } from "drizzle-orm";
import { reorderFavoritesInput, type PageSummary } from "@nibloft/shared";
import { favorites } from "../db/schema.js";
import { parseBody, requireUser } from "../http.js";
import { getPageRole } from "../permissions.js";
import { getPageMeta, toSummary } from "../pages.js";
import { addFavorite, removeFavorite, reorderFavorites } from "../sidebar-actions.js";

/** Each user's starred pages, shown at the top of their sidebar. */
export const favoriteRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  // Pages in the trash, or no longer readable (unshared), are left out but stay starred: they come back with the page.
  // A synced block's hidden page is never listed (sidebar-actions.ts), even if it was starred before that was refused.
  app.get("/", async (req) => {
    const user = requireUser(req);
    const rows = db
      .select()
      .from(favorites)
      .where(eq(favorites.userId, user.id))
      .orderBy(asc(favorites.position), asc(favorites.createdAt), asc(favorites.pageId))
      .all();
    const result: PageSummary[] = [];
    for (const f of rows) {
      if (!getPageRole(db, user.id, f.pageId)) continue;
      const page = getPageMeta(db, f.pageId);
      if (page && page.kind !== "block") result.push(toSummary(page));
    }
    return { pages: result };
  });

  app.put<{ Params: { pageId: string } }>("/:pageId", async (req) => {
    const user = requireUser(req);
    db.transaction((tx) => addFavorite(tx, user.id, req.params.pageId), { behavior: "immediate" });
    return { ok: true };
  });

  app.delete<{ Params: { pageId: string } }>("/:pageId", async (req) => {
    const user = requireUser(req);
    removeFavorite(db, user.id, req.params.pageId);
    return { ok: true };
  });

  app.post("/order", async (req) => {
    const user = requireUser(req);
    const { pageIds } = parseBody(reorderFavoritesInput, req.body);
    db.transaction((tx) => reorderFavorites(tx, user.id, pageIds));
    return { ok: true };
  });
};
