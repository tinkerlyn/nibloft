import type { FastifyPluginAsync } from "fastify";
import { addWebLinkInput, renameWebLinkInput, t, type WebLink, type WebLinks } from "@nibloft/shared";
import { HttpError, parseBody, requireUser } from "../http.js";
import { previewAddress } from "../link-preview.js";
import { addWebLink, findTitle, listWebLinks, removeWebLink, renameWebLink } from "../web-links.js";

type PageRoute = { Params: { id: string } };
type LinkRoute = { Params: { id: string; linkId: string } };

/** The web links in the section "Links" of an item. */
export const webLinkRoutes: FastifyPluginAsync = async (app) => {
  const { db, linkProviders } = app;
  const own = new URL(app.config.appUrl).origin;

  app.get<PageRoute>("/pages/:id/web-links", async (req): Promise<WebLinks> => listWebLinks(db, linkProviders, requireUser(req).id, req.params.id));

  app.post<PageRoute>("/pages/:id/web-links", async (req): Promise<{ link: WebLink }> => {
    const user = requireUser(req);
    const url = previewAddress(parseBody(addWebLinkInput, req.body).url);
    // Each one added has the server read a page, or ask a provider.
    if (!app.pageReadAllowed(user.id)) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    // Everybody who reads the item would get a name and password in it, and the title of what only they open.
    url.username = url.password = "";
    const { link, provider } = addWebLink(db, linkProviders, user.id, req.params.id, url);
    // Nobody waits for a slow site: open pages are told when the title is there. A provider says it instead of the page, which
    // without a login would only give the title of an error. Nibloft's own pages say nothing without a session.
    if (provider) linkProviders.added(provider);
    else if (url.origin !== own) void findTitle(db, link.id, url).catch((err: unknown) => req.log.debug({ err }, "title of a web link"));
    return { link };
  });

  app.patch<LinkRoute>("/pages/:id/web-links/:linkId", async (req): Promise<{ link: WebLink }> => {
    const user = requireUser(req);
    const { title } = parseBody(renameWebLinkInput, req.body);
    return { link: renameWebLink(db, linkProviders, user.id, req.params.id, req.params.linkId, title) };
  });

  app.delete<LinkRoute>("/pages/:id/web-links/:linkId", async (req) => {
    removeWebLink(db, requireUser(req).id, req.params.id, req.params.linkId);
    return { ok: true };
  });
};
