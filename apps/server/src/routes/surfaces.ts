import type { FastifyPluginAsync } from "fastify";
import { atLeast } from "@nibloft/shared";
import { SURFACE_LIMITS } from "@nibloft/surface";
import { currentTokenScope } from "../api-tokens.js";
import { forbidden, requireUser } from "../http.js";
import { assertUnlocked } from "../locks.js";
import { requirePageRole } from "../permissions.js";
import { recheckRequest } from "../request-credentials.js";
import { secretKey } from "../secrets.js";
import { unsupportedSurfaceImport } from "../surface-export.js";
import { applySurfaceRequest, stageSurfaceRequest } from "../surface-ops.js";
import { sendSurfaceManifest, surfaceItemsPage, surfaceManifest, surfaceRateLimit, surfaceReadLimit } from "../surface-reads.js";
import { surfaceActions, surfaceEpoch, surfaceHead } from "../surface-store.js";

export const surfaceRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const key = secretKey(app.config.appSecret, "nibloft-surface-continuation-v1");
  const writeLimit = surfaceRateLimit(240);

  app.post("/import/surface", async (req) => {
    requireUser(req);
    throw unsupportedSurfaceImport();
  });

  app.get<{ Params: { id: string } }>("/pages/:id/surface", async (req, reply) => {
    surfaceReadLimit(db, requireUser(req).id, reply);
    reply.header("cache-control", "private, no-cache");
    const manifest = db.transaction((tx) =>
      recheckRequest(tx, req, (userId) => {
        const { page, role } = requirePageRole(tx, userId, req.params.id, "viewer");
        return surfaceManifest(tx, surfaceHead(tx, page, req.log), surfaceActions(page, role));
      }),
    );
    return sendSurfaceManifest(req, reply, manifest);
  });

  app.get<{ Params: { id: string; scopeId: string } }>("/pages/:id/surface/scopes/:scopeId/items", async (req, reply) => {
    surfaceReadLimit(db, requireUser(req).id, reply);
    reply.header("cache-control", "private, no-cache");
    const result = db.transaction((tx) =>
      recheckRequest(tx, req, (userId) => {
        const { page } = requirePageRole(tx, userId, req.params.id, "viewer");
        const scope = currentTokenScope();
        const binding = JSON.stringify(scope ? ["token", userId, scope.tokenId] : ["session", userId]);
        return surfaceItemsPage(tx, surfaceHead(tx, page, req.log), req.params.scopeId, req.url, key, binding, false);
      }),
    );
    return reply.send(result);
  });

  app.post<{ Params: { id: string } }>("/pages/:id/surface/ops", { bodyLimit: SURFACE_LIMITS.requestBytes }, async (req, reply) => {
    writeLimit(requireUser(req).id, reply);
    const staged = stageSurfaceRequest(req.body);
    const { results, committed } = db.transaction(
      (tx) =>
        recheckRequest(tx, req, (userId) => {
          const { page, role } = requirePageRole(tx, userId, req.params.id, "viewer");
          if (!atLeast(role, "editor")) throw forbidden();
          assertUnlocked(page);
          const head = surfaceHead(tx, page, req.log);
          return applySurfaceRequest(tx, head, surfaceEpoch(tx, head), userId, staged);
        }),
      { behavior: "immediate" },
    );
    req.surfaceCommitted = committed;
    return { results };
  });
};
