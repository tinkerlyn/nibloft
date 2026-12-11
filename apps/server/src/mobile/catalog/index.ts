import { mobileCatalogRevisionsInput, mobileCatalogSnapshotQuery, mobileCatalogTrashQuery, t, type MobileCatalogReset } from "@nibloft/shared";
import { HttpError, parseBody } from "../../http.js";
import { recheckMobileAccess } from "../access.js";
import type { MobileArea } from "../index.js";
import { createCatalogStore } from "./store.js";
import { catalogPublicationError } from "../changes/publication.js";
import { catalogClockQuery, type CatalogClock } from "../changes/generation.js";
import { catalogRevisionReader } from "./revisions.js";
import { libraryMetadataPublisher } from "../library/metadata.js";
import { catalogTrash } from "./trash.js";

export const mobileArea: MobileArea = {
  describe: () => ({
    operations: {
      catalog: { snapshot: true, sidebarVersion: 1, sidebarExtras: true, trash: true, lifecycleRevisions: true, coverRevisions: true, libraryMetadata: true },
    },
  }),
  routes: async (app) => {
    const store = createCatalogStore(app.db, app.config.appSecret);
    const revisions = catalogRevisionReader(app.db, app.config.appSecret);
    const flushMetadata = libraryMetadataPublisher(app.db);
    const metadataTimer = setInterval(() => {
      try {
        flushMetadata();
      } catch (error) {
        app.log.warn({ err: error }, "Could not publish mobile Library metadata");
      }
    }, 5000).unref();
    app.addHook("onClose", async () => clearInterval(metadataTimer));
    const trash = catalogTrash(app.db, app.config.appSecret);
    const clock = app.db.$client.prepare<[], CatalogClock>(catalogClockQuery);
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
    const revisionLimit = app.rateLimit({
      max: 120,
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
        const { cursor, limit, sidebarVersion, libraryMetadata, extendedRevisions } = parseBody(mobileCatalogSnapshotQuery, req.query);
        if (!cursor) {
          await startLimit.call(app, req, reply);
          reply.removeHeader("x-ratelimit-limit").removeHeader("x-ratelimit-remaining").removeHeader("x-ratelimit-reset");
        }
        let result;
        try {
          if (libraryMetadata) flushMetadata();
          result = store.read(
            (tx) => {
              recheckMobileAccess(tx, req);
              return req.mobilePrincipal!;
            },
            limit,
            cursor,
            true,
            sidebarVersion === "2" ? 2 : sidebarVersion === "1" ? 1 : 0,
            libraryMetadata === "1",
            extendedRevisions === "1",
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
    app.get(
      "/v1/catalog/trash",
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
              guests: { method: "GET", route: "/api/workspaces/:id/trash" },
            },
          ],
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const query = parseBody(mobileCatalogTrashQuery, req.query);
        return app.db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          return trash.page(req.mobilePrincipal!, query);
        });
      },
    );
    app.post(
      "/v1/catalog/revisions",
      {
        bodyLimit: 256 * 1024,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["POST"],
              kind: "account",
              target: "self",
              minimum: "full",
              // The browser's read-only database query also uses POST.
              guests: { method: "POST", route: "/api/databases/:id/query" },
            },
          ],
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const { ids, extendedRevisions } = parseBody(mobileCatalogRevisionsInput, req.body);
        await revisionLimit.call(app, req, reply);
        return app.db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          const { incarnation } = clock.get()!;
          return { incarnation, pages: revisions.bulk(req.mobilePrincipal!, incarnation, ids, !!extendedRevisions) };
        });
      },
    );
  },
};
