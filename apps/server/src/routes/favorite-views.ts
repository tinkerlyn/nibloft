import type { FastifyPluginAsync } from "fastify";
import { reorderFavoriteViewsInput } from "@nibloft/shared";
import { parseBody, requireUser } from "../http.js";
import { addFavoriteView, listFavoriteViews, removeFavoriteView, reorderFavoriteViews } from "../view-favorites.js";

/** Each user's starred views, shown in their sidebar below their starred pages (favorites.ts). */
export const favoriteViewRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get("/", async (req) => ({ views: listFavoriteViews(db, requireUser(req).id) }));

  app.put<{ Params: { viewId: string } }>("/:viewId", async (req) => {
    const user = requireUser(req);
    db.transaction((tx) => addFavoriteView(tx, user.id, req.params.viewId), { behavior: "immediate" });
    return { ok: true };
  });

  app.delete<{ Params: { viewId: string } }>("/:viewId", async (req) => {
    const user = requireUser(req);
    removeFavoriteView(db, user.id, req.params.viewId);
    return { ok: true };
  });

  app.post("/order", async (req) => {
    const user = requireUser(req);
    const { viewIds } = parseBody(reorderFavoriteViewsInput, req.body);
    db.transaction((tx) => reorderFavoriteViews(tx, user.id, viewIds));
    return { ok: true };
  });
};
