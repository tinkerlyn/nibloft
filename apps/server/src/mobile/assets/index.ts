import type { FastifyReply, FastifyRequest } from "fastify";
import {
  mobileAssetChunkQuery,
  mobileAssetFinalizeInput,
  mobileAssetManifestBatch,
  mobileAssetManifestQuery,
  mobileAssetStageInput,
  mobileAssetStageQuery,
  t,
} from "@nibloft/shared";
import { z } from "zod";
import { sendAttachment, type AttachmentRow } from "../../attachments.js";
import { HttpError, parseBody } from "../../http.js";
import type { MobileRouteScope } from "../access.js";
import { catalogClockQuery, observeMobileWatermark, type CatalogClock } from "../changes/generation.js";
import { catalogPublicationError } from "../changes/publication.js";
import { commandEffects } from "../commands/effects.js";
import type { MobileArea } from "../index.js";
import {
  assetIdentity,
  assertAssetAccess,
  assertManifestPage,
  manifestPage,
  readAssetManifestPage,
  unavailableAsset,
  type ManifestCellCache,
} from "./manifest.js";
import { assetActor } from "./receipts.js";
import { CHUNK_BYTES, createAssetStages } from "./stages.js";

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
  describe: () => ({ operations: { assets: { manifest: true, resumableUpload: true } } }),
  routes: async (app) => {
    const { db, config } = app;
    const stages = createAssetStages(app);
    const effects = commandEffects(app);
    const rateLimit = (max: number) => ({
      max,
      timeWindow: "1 minute",
      hook: "preHandler" as const,
      keyGenerator: (req: FastifyRequest) => req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    const manifestLimit = rateLimit(30);
    const legacyLimit = app.createRateLimit(rateLimit(8));
    let activeHashes = 0;
    const accountHashes = new Map<string, number>();
    const identify = async (req: FastifyRequest, reply: FastifyReply, file: AttachmentRow) => {
      if (file.sha256) return assetIdentity(req, file);
      const { id } = req.mobilePrincipal!.user;
      const count = accountHashes.get(id) ?? 0;
      const throttle = (retryAfter: number) => {
        reply.header("retry-after", retryAfter);
        throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"), { retryAfter });
      };
      if (activeHashes >= 4 || count >= 2) throttle(5);
      activeHashes++;
      accountHashes.set(id, count + 1);
      try {
        const budget = await legacyLimit(req);
        if (!budget.isAllowed && budget.isExceeded) throttle(budget.ttlInSeconds);
        return await assetIdentity(req, file);
      } finally {
        activeHashes--;
        const remaining = accountHashes.get(id)! - 1;
        if (remaining) accountHashes.set(id, remaining);
        else accountHashes.delete(id);
      }
    };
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
      { bodyLimit: 1024, exposeHeadRoute: false, config: { rateLimit: manifestLimit, mobileScopes: [self("GET", "/api/pages/:id")] } },
      async (req, reply) => {
        const { incarnation, pageId, after } = parseBody(manifestRead, req.query);
        const page = await manifestPage(req, incarnation, pageId, after, new Map(), (file) => identify(req, reply, file));
        return publish(reply) ?? { incarnation, pages: [page] };
      },
    );

    app.post(
      `${PATH}/manifest`,
      {
        bodyLimit: 4096,
        config: { rateLimit: manifestLimit, mobileScopes: [self("POST", "/api/databases/:id/query")] },
      },
      async (req, reply) => {
        const { incarnation, pages } = parseBody(mobileAssetManifestBatch, req.body);
        assetActor(db, req, incarnation);
        const cellCache: ManifestCellCache = new Map();
        const results = [];
        for (const { pageId, after } of pages) {
          try {
            results.push(await manifestPage(req, incarnation, pageId, after, cellCache, (file) => identify(req, reply, file)));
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
      config: { rateLimit: rateLimit(120), mobileScopes: [self("GET", "/api/attachments/:id"), self("HEAD", "/api/attachments/:id")] },
      handler: async (req, reply) => {
        const { id, incarnation } = parseBody(downloadQuery, req.query);
        const file = assertAssetAccess(req, incarnation, id);
        const identity = await identify(req, reply, file).catch((error: unknown) => {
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
        void effects.wake();
        assertAssetAccess(req, input.incarnation, result.asset.id);
        return publish(reply) ?? result;
      },
    );
  },
};

export { assetIdentity } from "./manifest.js";
