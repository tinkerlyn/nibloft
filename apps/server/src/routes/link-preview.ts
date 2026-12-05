import type { FastifyPluginAsync } from "fastify";
import { HttpError, requireUser } from "../http.js";
import { fetchLinkPreview } from "../link-preview.js";
import { t } from "@nibloft/shared";

/** Preview of a link (title, description, image, icon), for link chips and cards. */
export const linkPreviewRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { url?: string } }>("/link-preview", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    requireUser(req);
    let url: URL;
    try {
      url = new URL(String(req.query.url ?? ""));
    } catch {
      throw new HttpError(400, "bad_url", t("link.invalid"));
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new HttpError(400, "bad_url", t("link.invalid"));
    return { preview: await fetchLinkPreview(url) };
  });
};
