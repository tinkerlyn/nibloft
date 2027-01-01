import type { FastifyPluginAsync } from "fastify";
import { addPageLinkInput, type PageLinkEntry, type PageLinks } from "@nibloft/shared";
import { addPageLink, listPageLinks, removePageLink } from "../added-links.js";
import { parseBody, requireUser } from "../http.js";

type PageRoute = { Params: { id: string } };

/** The pages in the section "Links" of a page. The link is named by the page it leads to. */
export const pageLinkRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get<PageRoute>("/pages/:id/page-links", async (req): Promise<PageLinks> => listPageLinks(db, requireUser(req).id, req.params.id));

  app.post<PageRoute>("/pages/:id/page-links", async (req): Promise<{ link: PageLinkEntry }> => {
    const user = requireUser(req);
    const { pageId } = parseBody(addPageLinkInput, req.body);
    return { link: addPageLink(db, user.id, req.params.id, pageId) };
  });

  app.delete<{ Params: { id: string; targetId: string } }>("/pages/:id/page-links/:targetId", async (req) => {
    removePageLink(db, requireUser(req).id, req.params.id, req.params.targetId);
    return { ok: true };
  });
};
