import type { FastifyPluginAsync } from "fastify";
import { t } from "@nibloft/shared";
import { HttpError, requireUser } from "../http.js";
import { fetchLinkPreview, previewAddress } from "../link-preview.js";

/** Preview of a link (title, description, image, icon), for link chips and cards. */
export const linkPreviewRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { url?: string } }>("/link-preview", async (req) => {
    const user = requireUser(req);
    const address = previewAddress(req.query.url);
    if (!app.pageReadAllowed(user.id)) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    return { preview: await fetchLinkPreview(address) };
  });
};
