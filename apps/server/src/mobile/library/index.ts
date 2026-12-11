import { mobileLibraryLinksInput, t } from "@nibloft/shared";
import { HttpError, parseBody } from "../../http.js";
import { mobileGeneration } from "../commands/generation.js";
import { recheckMobileAccess } from "../access.js";
import type { MobileArea } from "../index.js";
import { libraryLinkIndexer, pruneLibraryLinkJournal } from "./link-index.js";
import { createLibraryLinks } from "./links.js";
import { deviceSavedSearches } from "./saved-searches.js";

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { library: { pageLinks: true } } }),
  routes: async (app) => {
    const stream = createLibraryLinks(app.db, app.config.appSecret);
    const index = libraryLinkIndexer(app.db, (pageId, err) => app.log.warn({ pageId, err }, "Could not read a stored Library link body"));
    const worker = setInterval(() => {
      try {
        index();
      } catch (error) {
        app.log.error({ err: error }, "Could not update the Library links index");
      }
    }, 250).unref();
    const prune = pruneLibraryLinkJournal(app.db);
    const cleanup = setInterval(() => {
      try {
        stream.expire();
        prune();
      } catch (error) {
        app.log.error({ err: error }, "Could not expire Library link cursors and journal entries");
      }
    }, 60_000).unref();
    app.addHook("onClose", async () => {
      clearInterval(worker);
      clearInterval(cleanup);
    });

    app.get(
      "/v1/library/saved-searches",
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
              guests: { method: "GET", route: "/api/search/saved" },
            },
          ],
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        return app.db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          return deviceSavedSearches(app.db, req.mobilePrincipal!, mobileGeneration(tx), app.config.appSecret);
        });
      },
    );

    const begin = app.rateLimit({
      max: 10,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.mobilePrincipal!.user.id,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    app.post(
      "/v1/library/links",
      {
        bodyLimit: 1024,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["POST"],
              kind: "account",
              target: "self",
              minimum: "full",
              guests: { method: "POST", route: "/api/databases/:id/query" },
            },
          ],
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const input = parseBody(mobileLibraryLinksInput, req.body ?? {});
        try {
          if (!input.cursor) await begin.call(app, req, reply);
          return stream.read((tx) => {
            recheckMobileAccess(tx, req);
            return req.mobilePrincipal!;
          }, input);
        } catch (error) {
          if (error instanceof HttpError && error.statusCode === 429 && !reply.hasHeader("retry-after")) reply.header("retry-after", "60");
          throw error;
        }
      },
    );
  },
};
