import type { FastifyPluginAsync } from "fastify";
import { requireUser } from "../http.js";
import { fetchLinkPreview, previewAddress } from "../link-preview.js";

/** Preview of a link (title, description, image, icon), for link chips and cards. */
export const linkPreviewRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { url?: string } }>("/link-preview", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    requireUser(req);
    return { preview: await fetchLinkPreview(previewAddress(req.query.url)) };
  });
};
