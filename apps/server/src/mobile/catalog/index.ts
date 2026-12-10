import { mobileCatalogSnapshotQuery, t, type MobileCatalogReset } from "@nibloft/shared";
import { HttpError, parseBody } from "../../http.js";
import { recheckMobileAccess } from "../access.js";
import type { MobileArea } from "../index.js";
import { createCatalogStore } from "./store.js";
import { catalogPublicationError } from "../changes/publication.js";

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { catalog: { snapshot: true } } }),
  routes: async (app) => {
    const store = createCatalogStore(app.db, app.config.appSecret);
    const cleanup = setInterval(() => {
      try {
        store.expire();
      } catch (error) {
        app.log.warn({ err: error }, "Could not expire mobile catalog snapshots");
      }
    }, 60_000).unref();
    app.addHook("onClose", async () => clearInterval(cleanup));

    const startLimit = app.rateLimit({
      max: 10,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.mobilePrincipal!.user.id,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    app.get(
      "/v1/catalog/snapshot",
      {
        exposeHeadRoute: false,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["GET"],
              kind: "account",
              target: "self",
              minimum: "viewer",
              guests: { method: "GET", route: "/api/pages/shared" },
            },
          ],
        },
      },
      async (req, reply) => {
        const { cursor, limit } = parseBody(mobileCatalogSnapshotQuery, req.query);
        if (!cursor) await startLimit.call(app, req, reply);
        let result;
        try {
          result = store.read(
            (tx) => {
              recheckMobileAccess(tx, req);
              return req.mobilePrincipal!;
            },
            limit,
            cursor,
            true,
          );
        } catch (error) {
          return catalogPublicationError(reply, error);
        }
        if ("invalidCursor" in result) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
        if ("retryAfter" in result) {
          reply.header("retry-after", result.retryAfter);
          throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
        }
        if ("reset" in result) {
          const error: MobileCatalogReset = { error: "catalog_reset", reason: result.reset, message: "Start a new catalog snapshot." };
          return reply.code(409).send(error);
        }
        return result;
      },
    );
  },
};
