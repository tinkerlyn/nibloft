import type { FastifyPluginAsync } from "fastify";
import { addWebLinkInput, renameWebLinkInput, t, type WebLink, type WebLinks } from "@nibloft/shared";
import { HttpError, parseBody, requireUser } from "../http.js";
import { LINK_PREVIEWS_PER_MINUTE, previewAddress } from "../link-preview.js";
import { minuteLimiter } from "../rate-limit.js";
import { addWebLink, findTitle, listWebLinks, removeWebLink, renameWebLink } from "../web-links.js";

type PageRoute = { Params: { id: string } };
type LinkRoute = { Params: { id: string; linkId: string } };

/** The web links in the section "Links" of an item. */
export const webLinkRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  // Each one added has the server read a page.
  const allowed = minuteLimiter(LINK_PREVIEWS_PER_MINUTE);
  const own = new URL(app.config.appUrl).origin;

  app.get<PageRoute>("/pages/:id/web-links", async (req): Promise<WebLinks> => listWebLinks(db, requireUser(req).id, req.params.id));

  app.post<PageRoute>("/pages/:id/web-links", async (req): Promise<{ link: WebLink }> => {
    const user = requireUser(req);
    const url = previewAddress(parseBody(addWebLinkInput, req.body).url);
    if (!allowed(user.id)) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    // Everybody who reads the item would get a name and password in it, and the title of what only they open.
    url.username = url.password = "";
    const link = addWebLink(db, user.id, req.params.id, url);
    // Nobody waits for a slow site: open pages are told when the title is there. Nibloft's own pages say nothing without a session.
    if (url.origin !== own) void findTitle(db, link.id, url).catch((err: unknown) => req.log.debug({ err }, "title of a web link"));
    return { link };
  });

  app.patch<LinkRoute>("/pages/:id/web-links/:linkId", async (req): Promise<{ link: WebLink }> => {
    const user = requireUser(req);
    const { title } = parseBody(renameWebLinkInput, req.body);
    return { link: renameWebLink(db, user.id, req.params.id, req.params.linkId, title) };
  });

  app.delete<LinkRoute>("/pages/:id/web-links/:linkId", async (req) => {
    removeWebLink(db, requireUser(req).id, req.params.id, req.params.linkId);
    return { ok: true };
  });
};
