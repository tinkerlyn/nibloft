import type { FastifyPluginAsync } from "fastify";
import { t } from "@nibloft/shared";
import { HttpError, requireUser } from "../http.js";
import { fetchLinkPreview, LINK_PREVIEWS_PER_MINUTE, previewAddress } from "../link-preview.js";
import { minuteLimiter } from "../rate-limit.js";

/** Preview of a link (title, description, image, icon), for link chips and cards. */
export const linkPreviewRoutes: FastifyPluginAsync = async (app) => {
  const allowed = minuteLimiter(LINK_PREVIEWS_PER_MINUTE);
  app.get<{ Querystring: { url?: string } }>("/link-preview", async (req) => {
    const user = requireUser(req);
    const address = previewAddress(req.query.url);
    if (!allowed(user.id)) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    return { preview: await fetchLinkPreview(address) };
  });
};
