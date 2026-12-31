import { setImmediate } from "node:timers/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import {
  MOBILE_ASSET_DOWNLOADS_PER_MINUTE,
  MOBILE_ASSET_MANIFEST_BATCHES_PER_MINUTE,
  mobileAssetChunkQuery,
  mobileAssetFinalizeInput,
  mobileAssetManifestBatch,
  mobileAssetManifestQuery,
  mobileAssetStageInput,
  mobileAssetStageQuery,
  t,
} from "@nibloft/shared";
import { z } from "zod";
import { sendAttachment } from "../../attachments.js";
import { HttpError, parseBody } from "../../http.js";
import type { MobileRouteScope } from "../access.js";
import { catalogClockQuery, observeMobileWatermark, type CatalogClock } from "../changes/generation.js";
import { catalogPublicationError } from "../changes/publication.js";
import { commandEffects } from "../commands/effects.js";
import type { MobileArea } from "../index.js";
import {
  identifyAsset,
  assertAssetAccess,
  assertManifestPage,
  manifestPage,
  readAssetManifestPage,
  unavailableAsset,
  type ManifestCellCache,
} from "./manifest.js";
import { assetActor } from "./receipts.js";
import { replayDeviceFileCell } from "./file-cell.js";
import { CHUNK_BYTES, createAssetStages } from "./stages.js";
import { coverUploadMaxBytes, registerDeviceCovers } from "./covers.js";
import { registerDeviceIcons } from "./icons.js";

const PATH = "/v1/assets";
const manifestRead = mobileAssetManifestQuery.extend({ pageId: z.string().min(1).max(128) });
const downloadQuery = mobileAssetManifestQuery.omit({ after: true }).extend({ id: z.string().min(1).max(64) });

function self(method: "GET" | "HEAD" | "POST" | "PATCH", browser: string): MobileRouteScope {
  return {
    credentials: "device",
    kind: "account",
    target: "self",
    minimum: method === "GET" || method === "HEAD" ? "viewer" : "full",
    methods: [method],
    guests: { method, route: browser },
  };
}

function manifestRefusal(pageId: string, error: unknown) {
  if (!(error instanceof HttpError) || error.statusCode < 400 || error.statusCode >= 500) throw error;
  const retryAfter = typeof error.data?.retryAfter === "number" ? error.data.retryAfter : undefined;
  return { pageId, error: error.code, message: error.message, status: error.statusCode, retryAfter };
}

export const mobileArea: MobileArea = {
  describe: (app) => {
    const uploadMaxBytes = coverUploadMaxBytes(app.config.maxUploadMb);
    return {
      operations: {
        assets: {
          manifest: true,
          resumableUpload: true,
          fileCellUpload: true,
          pageFiles: true,
          coverUpload: true,
          coverGallery: true,
          customIcons: true,
          coverReplay: true,
          // Discovery validates the field as a positive safe integer. An "unlimited" or huge MAX_UPLOAD_MB leaves it out,
          // so the app keeps its own limit and the server's 413 decides, as with an older server.
          ...(Number.isSafeInteger(uploadMaxBytes) && uploadMaxBytes >= 1 && { coverUploadMaxBytes: uploadMaxBytes }),
        },
      },
    };
  },
  routes: async (app) => {
    const { db, config } = app;
    registerDeviceCovers(app);
    registerDeviceIcons(app);
    const stages = createAssetStages(app);
    const effects = commandEffects(app);
    const rateLimit = (max: number) => ({
      max,
      timeWindow: "1 minute",
      hook: "preHandler" as const,
      keyGenerator: (req: FastifyRequest) => req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    const clock = db.$client.prepare<[], CatalogClock>(catalogClockQuery);
    function publish(reply: FastifyReply) {
      try {
        observeMobileWatermark(db, clock.get()!);
      } catch (error) {
        return catalogPublicationError(reply, error);
      }
    }

    app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: CHUNK_BYTES }, (_req, body, done) => done(null, body));

    app.get(
      `${PATH}/manifest`,
      { bodyLimit: 1024, exposeHeadRoute: false, config: { rateLimit: rateLimit(30), mobileScopes: [self("GET", "/api/pages/:id")] } },
      async (req, reply) => {
        const { incarnation, pageId, after } = parseBody(manifestRead, req.query);
        const page = await manifestPage(req, incarnation, pageId, after, new Map(), (file) => identifyAsset(req, reply, file));
        return publish(reply) ?? { incarnation, pages: [page] };
      },
    );

    app.post(
      `${PATH}/manifest`,
      {
        bodyLimit: 4096,
        config: { rateLimit: rateLimit(MOBILE_ASSET_MANIFEST_BATCHES_PER_MINUTE), mobileScopes: [self("POST", "/api/databases/:id/query")] },
      },
      async (req, reply) => {
        const { incarnation, pages } = parseBody(mobileAssetManifestBatch, req.body);
        assetActor(db, req, incarnation);
        const cellCache: ManifestCellCache = new Map();
        const results = [];
        for (const { pageId, after } of pages) {
          // Other requests get their turn between two pages. Access is checked for all of them again at the end.
          if (results.length) await setImmediate();
          try {
            results.push(await manifestPage(req, incarnation, pageId, after, cellCache, (file) => identifyAsset(req, reply, file)));
          } catch (error) {
            assetActor(db, req, incarnation);
            results.push(manifestRefusal(pageId, error));
          }
        }
        assetActor(db, req, incarnation);
        // Earlier pages were resolved before any storage work for subsequent pages.
        const current = results.map((page, i) => {
          if ("error" in page) return page;
          try {
            assertManifestPage(readAssetManifestPage(req, incarnation, page.pageId, pages[i]!.after, cellCache), page);
            return page;
          } catch (error) {
            assetActor(db, req, incarnation);
            return manifestRefusal(page.pageId, error);
          }
        });
        return publish(reply) ?? { incarnation, pages: current };
      },
    );

    app.route({
      method: ["GET", "HEAD"],
      url: `${PATH}/download`,
      bodyLimit: 1024,
      exposeHeadRoute: false,
      config: { rateLimit: rateLimit(MOBILE_ASSET_DOWNLOADS_PER_MINUTE), mobileScopes: [self("GET", "/api/attachments/:id"), self("HEAD", "/api/attachments/:id")] },
      handler: async (req, reply) => {
        const { id, incarnation } = parseBody(downloadQuery, req.query);
        const file = assertAssetAccess(req, incarnation, id);
        const identity = await identifyAsset(req, reply, file).catch((error: unknown) => {
          assertAssetAccess(req, incarnation, id);
          throw error;
        });
        const authorize = () => {
          const current = assertAssetAccess(req, incarnation, id);
          if (current.sha256 !== identity.sha256 || current.size !== identity.size || current.pageId !== file.pageId) throw unavailableAsset();
        };
        authorize();
        const refused = publish(reply);
        if (refused) return refused;
        return sendAttachment(reply, config.dataDir, file, {
          noStore: true,
          range: req.headers.range,
          verified: { etag: `"sha256-${identity.sha256}"`, ifRange: req.headers["if-range"]?.toString(), head: req.method === "HEAD", authorize },
        });
      },
    });

    app.post(
      `${PATH}/uploads`,
      {
        bodyLimit: 64 * 1024,
        config: { rateLimit: rateLimit(30), mobileScopes: [self("POST", "/api/pages/:id/attachments")] },
      },
      async (req, reply) => {
        try {
          const input = parseBody(mobileAssetStageInput, req.body);
          const started = stages.start(req, input);
          if ("status" in started) {
            if (!("asset" in started.result)) return reply.header("cache-control", "no-store").send(started);
            assertAssetAccess(req, input.incarnation, started.result.asset.id);
            return publish(reply) ?? started;
          }
          return reply.code(201).send(started);
        } catch (error) {
          if (error instanceof HttpError && error.statusCode === 429 && typeof error.data?.retryAfter === "number") {
            reply.header("retry-after", error.data.retryAfter);
          }
          throw error;
        }
      },
    );

    app.get(
      `${PATH}/uploads`,
      { bodyLimit: 1024, exposeHeadRoute: false, config: { rateLimit: rateLimit(60), mobileScopes: [self("GET", "/api/pages/:id")] } },
      async (req) => stages.status(req, parseBody(mobileAssetStageQuery, req.query)),
    );

    app.patch(
      `${PATH}/uploads`,
      {
        bodyLimit: Math.min(CHUNK_BYTES, config.maxUploadMb * 1024 * 1024),
        config: { rateLimit: rateLimit(180), mobileScopes: [self("PATCH", "/api/pages/:id")] },
      },
      async (req) => {
        if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "unsupported_file_type", t("error.noFile"));
        return stages.append(req, parseBody(mobileAssetChunkQuery, req.query), req.body);
      },
    );

    app.post(
      `${PATH}/uploads/finalize`,
      {
        bodyLimit: 1024,
        config: { rateLimit: rateLimit(30), mobileScopes: [self("POST", "/api/pages/:id/attachments")] },
      },
      async (req, reply) => {
        const input = parseBody(mobileAssetFinalizeInput, req.body);
        const result = await stages.finalize(req, input);
        if ("fileUpload" in result) {
          replayDeviceFileCell(db, assetActor(db, req, input.incarnation), result);
          return reply.header("cache-control", "no-store").send(result);
        }
        if ("commentFile" in result) return reply.header("cache-control", "no-store").send(result);
        void effects.wake();
        assertAssetAccess(req, input.incarnation, result.asset.id);
        return publish(reply) ?? result;
      },
    );
  },
};
