import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { atLeast } from "@nibloft/shared";
import { SURFACE_LIMITS } from "@nibloft/surface";
import { currentTokenScope } from "../api-tokens.js";
import { importing, requestChange } from "../change-context.js";
import { forbidden, parseBody, requireUser } from "../http.js";
import { assertUnlocked } from "../locks.js";
import { requirePageRole } from "../permissions.js";
import { recheckRequest } from "../request-credentials.js";
import { recordChanges } from "../row-changes.js";
import { secretKey } from "../secrets.js";
import { importSingleSurface, parseSurfaceArchive, surfaceImportTarget } from "../surface-import.js";
import { applySurfaceRequest, stageSurfaceRequest } from "../surface-ops.js";
import { sendSurfaceManifest, surfaceItemsPage, surfaceManifest, surfaceRateLimit, surfaceReadLimit } from "../surface-reads.js";
import { surfaceActions, surfaceEpoch, surfaceHead } from "../surface-store.js";

export const surfaceRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const key = secretKey(app.config.appSecret, "nibloft-surface-continuation-v1");
  const writeLimit = surfaceRateLimit(240);

  const configuredImportLimit = Math.floor(app.config.importMaxMb * 1024 * 1024);
  const surfaceImportBytes = Math.max(1, Math.min(SURFACE_LIMITS.requestBytes, configuredImportLimit));
  app.post("/import/surface", { bodyLimit: surfaceImportBytes }, async (req, reply) => {
    const user = requireUser(req);
    writeLimit(user.id, reply);
    const { workspaceId, parentId, archive } = parseBody(
      z.strictObject({ workspaceId: z.uuid(), parentId: z.uuid().nullish(), archive: z.unknown() }),
      req.body,
    );
    const target = { workspaceId, parentId: parentId ?? null, userId: user.id };
    surfaceImportTarget(db, target);
    const parsed = parseSurfaceArchive(archive);
    const page = db.transaction(
      (tx) => recheckRequest(tx, req, () => recordChanges(tx, importing(requestChange(req)), () => importSingleSurface(tx, target, parsed))),
      { behavior: "immediate" },
    );
    return reply.code(201).send({ pageId: page.id, pageType: page.pageType });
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
    return sendSurfaceManifest(reply, manifest);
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
