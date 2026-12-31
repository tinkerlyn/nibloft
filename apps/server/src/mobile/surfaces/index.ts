import { createPageInput, createRowInput, t, type PageRole } from "@nibloft/shared";
import { SURFACE_LIMITS } from "@nibloft/surface";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requestChange } from "../../change-context.js";
import { savedRow } from "../../database-reads.js";
import type { DbLike } from "../../db/index.js";
import { forbidden, HttpError, parseBody } from "../../http.js";
import { declaredPageType } from "../../page-creation.js";
import { getPageMeta, toSummary } from "../../pages.js";
import { recordChanges } from "../../row-changes.js";
import { secretKey } from "../../secrets.js";
import { createOfflineSurfacePage, createOfflineSurfaceRow, dispatchSurfaceRowCreation, offlineSurfaceCreate } from "../../surface-creation.js";
import { applySurfaceRequest, stageSurfaceRequest } from "../../surface-ops.js";
import { sendSurfaceManifest, surfaceItemsPage, surfaceManifest, surfaceRateLimit, surfaceReadLimit } from "../../surface-reads.js";
import { invalidSurfaceInput, surfaceActions, surfaceDescriptor, surfaceEpoch, surfaceHead, type Head } from "../../surface-store.js";
import { recheckMobileAccess, type MobileRouteScope } from "../access.js";
import type { MobileArea } from "../index.js";
import { surfaceAssetReferences } from "./assets.js";

const root = "/v1/surfaces";
const items = "/:id/scopes/:scopeId/items";
const browser = "/api/pages/:id/surface";
const rowDestination = z.looseObject({ databaseId: z.string().min(1) });
const immediate = { behavior: "immediate" } as const;
const createBytes = 1024 * 1024;
const supportedSchemaVersion = 1;
type PageParams = { id: string };
type ItemParams = PageParams & { scopeId: string };

function surfaceScope(method: "GET" | "POST", route: string, scopeParam?: string) {
  return {
    mobileScopes: [
      {
        credentials: "device",
        methods: [method],
        kind: "surface",
        minimum: method === "GET" ? "viewer" : "editor",
        param: "id",
        ...(scopeParam ? { scopeParam } : {}),
        guests: { method, route },
      },
    ] satisfies MobileRouteScope[],
  };
}

function creationScope(route: string) {
  // The destination is in the request body. The shared creation service checks it before writing.
  return {
    mobileScopes: [
      {
        credentials: "device",
        methods: ["POST"],
        kind: "account",
        target: "self",
        minimum: "full",
        guests: { method: "POST", route },
      },
    ] satisfies MobileRouteScope[],
  };
}

function authorizedSurface(tx: DbLike, req: FastifyRequest<{ Params: PageParams }>) {
  const { access } = recheckMobileAccess(tx, req);
  return { page: getPageMeta(tx, req.params.id)!, role: access as PageRole };
}

function v1Head(tx: DbLike, req: FastifyRequest, page: NonNullable<ReturnType<typeof getPageMeta>>): Head {
  const head = surfaceHead(tx, page, req.log);
  if (head.schemaVersion !== supportedSchemaVersion) {
    throw new HttpError(409, "unsupported_surface_version", t("error.surfaceUnsupportedVersion"), { schemaVersion: head.schemaVersion });
  }
  return head;
}

function writeActor(req: FastifyRequest) {
  const { user } = req.mobilePrincipal!;
  const expected = req.headers["x-nibloft-account-id"];
  if (typeof expected !== "string" || !expected) throw invalidSurfaceInput();
  if (expected !== user.id) throw forbidden();
  return user.id;
}

function createIntent(req: FastifyRequest, body: unknown, actor: string, databaseId?: string) {
  const type = declaredPageType(body);
  const intent = offlineSurfaceCreate({ headers: req.headers, body }, type, actor, databaseId);
  if (!intent) throw invalidSurfaceInput();
  return intent;
}

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { surfaces: { read: true, commands: true } } }),
  routes: async (app) => {
    const { db } = app;
    const cursorKey = secretKey(app.config.appSecret, "nibloft-surface-continuation-v1");
    const readBudget = surfaceRateLimit(120);
    const writeBudget = surfaceRateLimit(60);
    const limitRead = (req: FastifyRequest, reply: FastifyReply) => {
      const { sessionId, user } = req.mobilePrincipal!;
      readBudget(sessionId, reply);
      surfaceReadLimit(db, user.id, reply);
    };
    const limitWrite = (req: FastifyRequest, reply: FastifyReply) => writeBudget(req.mobilePrincipal!.sessionId, reply);

    app.get<{ Params: PageParams }>(
      root + "/:id/body",
      {
        exposeHeadRoute: false,
        config: surfaceScope("GET", "/api/pages/:id/body"),
      },
      (req, reply) => {
        limitRead(req, reply);
        return db.transaction((tx) => {
          const { page, role } = authorizedSurface(tx, req);
          const base = "/api/mobile" + root + "/" + encodeURIComponent(page.id);
          const body = surfaceDescriptor(tx, page, role, req.log, base, base + "/manifest");
          const actions = body.schemaVersion === supportedSchemaVersion ? body.actions : ({ read: true, edit: false, reason: "unsupported_version" } as const);
          return { ...body, actions, assets: surfaceAssetReferences(page.id, body.schemaVersion) };
        });
      },
    );

    app.get<{ Params: PageParams }>(
      root + "/:id/manifest",
      {
        exposeHeadRoute: false,
        config: surfaceScope("GET", browser),
      },
      (req, reply) => {
        limitRead(req, reply);
        const manifest = db.transaction((tx) => {
          const { page, role } = authorizedSurface(tx, req);
          return surfaceManifest(tx, v1Head(tx, req, page), surfaceActions(page, role));
        });
        return sendSurfaceManifest(reply, manifest);
      },
    );

    app.get<{ Params: ItemParams }>(
      root + items,
      {
        exposeHeadRoute: false,
        config: surfaceScope("GET", browser + "/scopes/:scopeId/items", "scopeId"),
      },
      (req, reply) => {
        limitRead(req, reply);
        return db.transaction((tx) => {
          const { page } = authorizedSurface(tx, req);
          const { user, sessionId } = req.mobilePrincipal!;
          return surfaceItemsPage(tx, v1Head(tx, req, page), req.params.scopeId, req.url, cursorKey, JSON.stringify(["device", user.id, sessionId]), false);
        });
      },
    );

    app.post<{ Params: PageParams }>(
      root + "/:id/ops",
      {
        bodyLimit: SURFACE_LIMITS.requestBytes,
        config: surfaceScope("POST", browser + "/ops"),
      },
      (req, reply) => {
        limitWrite(req, reply);
        const staged = stageSurfaceRequest(req.body);
        return db.transaction((tx) => {
          const { page } = authorizedSurface(tx, req);
          const actor = writeActor(req);
          const head = v1Head(tx, req, page);
          const { results } = applySurfaceRequest(tx, head, surfaceEpoch(tx, head), actor, staged);
          return { results };
        }, immediate);
      },
    );

    app.post(
      root + "/pages",
      {
        bodyLimit: createBytes,
        config: creationScope("/api/pages"),
      },
      (req, reply) => {
        limitWrite(req, reply);
        return db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          const actor = writeActor(req);
          const intent = createIntent(req, req.body, actor);
          const input = parseBody(createPageInput, { ...(req.body as object), linkInParent: false });
          const { page } = createOfflineSurfacePage(tx, intent, input);
          return { page: toSummary(page) };
        }, immediate);
      },
    );

    app.post(
      root + "/rows",
      {
        bodyLimit: createBytes,
        config: creationScope("/api/databases/:id/rows"),
      },
      async (req, reply) => {
        limitWrite(req, reply);
        const { databaseId, ...body } = parseBody(rowDestination, req.body);
        const { replayed, id } = db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          const actor = writeActor(req);
          const intent = createIntent(req, body, actor, databaseId);
          const input = parseBody(createRowInput, body);
          return recordChanges(tx, requestChange(req), () => createOfflineSurfaceRow(tx, intent, databaseId, input, true, true));
        }, immediate);
        const response = await savedRow(req, databaseId, id, replayed);
        if (!replayed) await dispatchSurfaceRowCreation(app, req);
        return response;
      },
    );
  },
};
