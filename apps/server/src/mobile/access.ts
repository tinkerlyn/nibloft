import { and, eq, gt, isNull } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { atLeast, MOBILE_ACCESS_ERROR_STATUS, resolvePageType, t, WORKSPACE_ROLE_TO_PAGE_ROLE, type MobileAccessError, type PageRole } from "@nibloft/shared";
import { canAnnotate, canEditAnnotation } from "../annotations.js";
import { withoutTokenScope } from "../api-tokens.js";
import type { DbLike } from "../db/index.js";
import { attachments, fileAnnotations } from "../db/schema.js";
import { guestForbidden, guestRefused, isGuest } from "../guests.js";
import { forbidden, HttpError, notFound, requireAdmin, unauthorized } from "../http.js";
import { requestLocale, withLocale } from "../i18n.js";
import { assertUnlocked } from "../locks.js";
import { getPageMeta } from "../pages.js";
import { getChain, getWorkspaceRole, isTrashed, roleFromChain } from "../permissions.js";
import { activeTeamRole } from "../team-workspaces.js";
import { readScope, surfaceHead } from "../surface-store.js";
import { authorizeMobileOperation, mobileOperations } from "./access/operations.js";
import { requireStepUp } from "./parity/account-admin/step-up.js";
import { isOperatorRequest } from "./parity/account-admin/operator.js";
import { findBrowserSession } from "./parity/account-admin/sessions.js";
import { deviceSessions } from "./sessions/schema.js";
import { deviceCredential, deviceRevocationRecorded, MOBILE_ACCESS_PREFIX, noteDeviceUse, type MobilePrincipal } from "./sessions/store.js";

import { devicePolicy, inMobileApi, mobileRouteKey, mobileWriteMethod, type DeviceRouteScope } from "./access/registry.js";

export { registerMobileScopeRegistry } from "./access/registry.js";
export type { MobileRouteScope } from "./access/registry.js";

type MobileGrant = { access: PageRole | "owner" };

declare module "fastify" {
  interface FastifyRequest {
    mobileGrant: MobileGrant | null;
  }
}

const accessError = (code: MobileAccessError["error"], message: string) => new HttpError(MOBILE_ACCESS_ERROR_STATUS[code], code, message);
const refused = () => accessError("mobile_route_not_allowed", t("error.mobileRouteNotAllowed"));
type SessionError = Extract<MobileAccessError["error"], "bad_token" | "access_token_expired" | "session_expired" | "session_revoked">;
const sessionError = (error: SessionError, reason?: "account_deleted" | null) =>
  new HttpError(MOBILE_ACCESS_ERROR_STATUS[error], error, t("error.badToken"), reason && error === "session_revoked" ? { reason } : undefined);

function scopeFor(req: FastifyRequest) {
  return req.server.mobileScopes.get(mobileRouteKey(req.method, req.routeOptions.url ?? ""));
}

function mobileBearer(req: FastifyRequest) {
  const header = req.headers.authorization ?? "";
  if (!/^Bearer\s+nm_at_/i.test(header)) return undefined;
  const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  // Anything attempting to use the reserved scheme must terminate here even if malformed.
  return bearer?.startsWith(MOBILE_ACCESS_PREFIX) ? bearer : "";
}

/** True when legacy authentication should be skipped. */
export function admitMobileRequest(req: FastifyRequest, reply: FastifyReply, consumeBudget: (sessionId: string) => boolean, badOrigin: boolean): boolean {
  // Some legacy endpoints serialize their own errors (for example SCIM). Keep the mobile envelope on those routes too.
  const reject = (build: () => HttpError) => {
    const error = withLocale(requestLocale(req), build);
    reply.code(error.statusCode).send({ ...error.data, error: error.code, message: error.message });
    return true;
  };
  const scope = scopeFor(req);
  if (scope?.credentials === "public") return true;
  const token = mobileBearer(req);
  if (token === undefined) {
    if (req.routeOptions.url && inMobileApi(req.routeOptions.url) && !scope) return reject(refused);
    if (scope?.credentials === "device") return reject(unauthorized);
    return false;
  }

  if (scope?.credentials === "legacy" && scope.ignoreDeviceBearer) {
    if (badOrigin) return reject(() => accessError("bad_origin", t("error.badOrigin")));
    return true;
  }

  reply.header("cache-control", "no-store");
  const found = deviceCredential(req.server.db, token);
  if (found.error) return reject(() => sessionError(found.error, found.reason));
  if (!consumeBudget(found.principal.sessionId)) {
    reply.header("retry-after", "60");
    return reject(() => accessError("too_many_requests", t("error.tooManyRequests")));
  }
  if (badOrigin) return reject(() => accessError("bad_origin", t("error.badOrigin")));
  if (!devicePolicy(scope) || req.headers.upgrade?.toLowerCase() === "websocket") return reject(refused);
  req.user = found.principal.user;
  req.mobilePrincipal = found.principal;
  // Keep the cookie-auth helpers from seeing a second identity on an admitted device request.
  req.cookies = {};
  noteDeviceUse(req.server.db, found.session, req);
  return true;
}

/** Use in preHandler and again inside a transaction after any asynchronous staging of a protected operation. */
export function recheckMobileAccess(db: DbLike, req: FastifyRequest): MobileGrant {
  return checkMobileAccess(db, req).grant;
}

/** When the device session ends if it is not used again. The bearer's own expiry is left out: a refresh renews it. */
export function recheckMobileSessionExpiry(db: DbLike, req: FastifyRequest): number {
  const { expiresAt, absoluteExpiresAt } = checkMobileAccess(db, req).session;
  return Math.min(expiresAt, absoluteExpiresAt);
}

function checkMobileAccess(db: DbLike, req: FastifyRequest) {
  if (!req.mobilePrincipal) throw unauthorized();
  const entry = scopeFor(req);
  const scope = devicePolicy(entry);
  if (!scope) throw refused();
  const found = deviceCredential(db, mobileBearer(req) ?? "");
  if (found.error) throw sessionError(found.error, found.reason);
  if (found.principal.sessionId !== req.mobilePrincipal.sessionId || found.principal.user.id !== req.mobilePrincipal.user.id) throw sessionError("bad_token");
  req.user = found.principal.user;
  req.mobilePrincipal = found.principal;
  return withLocale(requestLocale(req), () => {
    const grant = authorizeScope(db, found.principal, scope, req);
    if (entry?.credentials === "legacy" && entry.accountAdmin) {
      const { administrator, stepUp, exceptSelfDevice } = entry.accountAdmin;
      if (administrator) requireAdmin(req);
      const target = (req.params as { id?: string }).id;
      if (stepUp && !isOperatorRequest(req) && (!exceptSelfDevice || target !== found.principal.sessionId)) requireStepUp(db, found.principal, stepUp);
    }
    if (scope.kind === "account" && scope.stepUp) requireStepUp(db, found.principal, scope.stepUp);
    return { grant, session: found.session };
  });
}

export function ownedDevice(db: DbLike, userId: string, deviceId: string, now = Date.now()) {
  return db
    .select({ id: deviceSessions.id })
    .from(deviceSessions)
    .where(
      and(
        eq(deviceSessions.id, deviceId),
        eq(deviceSessions.userId, userId),
        isNull(deviceSessions.revokedAt),
        gt(deviceSessions.expiresAt, now),
        gt(deviceSessions.absoluteExpiresAt, now),
      ),
    )
    .get();
}

function authorizeScope(db: DbLike, principal: MobilePrincipal, scope: DeviceRouteScope, req: FastifyRequest): MobileGrant {
  const { user } = principal;
  if (isGuest(user) && (!scope.guests || guestRefused(scope.guests.method, scope.guests.route))) throw guestForbidden();
  const params = req.params as Record<string, string | undefined>;
  for (const [name, type] of Object.entries(scope.nonResourceParams ?? {})) {
    const value = params[name];
    const valid =
      value && (type === "timer" ? /^[A-Za-z0-9_-]{1,64}$/.test(value) : type === "cursor" ? /^\d{1,16}$/.test(value) : ["json", "csv", "tsv"].includes(value));
    if (!valid) throw accessError("invalid_input", t("error.invalidInput"));
  }
  if (scope.kind === "instance") return { access: "viewer" };
  if (scope.kind === "team") {
    if (!activeTeamRole(db, params[scope.param] ?? "", user.id)) throw notFound();
    return { access: "viewer" };
  }
  if (scope.kind === "account") {
    const { target } = scope;
    if (target !== "self") {
      if ("userParam" in target) {
        if (params[target.userParam] !== user.id) throw notFound();
      } else if ("browserSessionParam" in target) {
        if (!findBrowserSession(db, req.server.config.appSecret, user.id, params[target.browserSessionParam] ?? "")) throw notFound();
      } else {
        const id = params[target.deviceParam] ?? "";
        if (!ownedDevice(db, user.id, id) && !deviceRevocationRecorded(db, user.id, id)) throw notFound();
      }
    }
    return { access: "full" };
  }

  // Device requests carry their live user's grants. A caller in an API token's async context cannot lend its scope.
  return withoutTokenScope(() => {
    if (scope.kind === "space") {
      const role = getWorkspaceRole(db, user.id, params[scope.param] ?? "");
      if (!role) throw notFound();
      const access = WORKSPACE_ROLE_TO_PAGE_ROLE[role];
      if (scope.minimum === "owner" ? role !== "owner" : !atLeast(access, scope.minimum)) throw forbidden();
      return { access: role === "owner" ? "owner" : access };
    }

    const id = params[scope.param] ?? "";
    const attachment =
      scope.kind === "file" || scope.kind === "annotation"
        ? db.select({ pageId: attachments.pageId }).from(attachments).where(eq(attachments.id, id)).get()
        : undefined;
    const pageId = attachment?.pageId ?? (scope.kind === "file" || scope.kind === "annotation" ? "" : id);
    const chain = getChain(db, pageId);
    const role = roleFromChain(db, user.id, chain, pageId);
    const target = chain[0];
    if (!role || !target || target.kind === "block" || !pageId) throw notFound();
    if ((scope.kind === "page" || scope.kind === "database" || scope.kind === "row") && target.kind !== scope.kind) throw notFound();
    if (scope.spaceParam && (target.workspaceId !== params[scope.spaceParam] || !getWorkspaceRole(db, user.id, target.workspaceId))) throw notFound();
    if ("pageParam" in scope && scope.pageParam && target.id !== params[scope.pageParam]) throw notFound();
    if (scope.kind === "row") {
      if (chain[1]?.kind !== "database" || chain[1].workspaceId !== target.workspaceId) throw notFound();
      if (scope.databaseParam) {
        const parent = chain.slice(1);
        if (target.parentId !== params[scope.databaseParam] || isTrashed(parent) || !roleFromChain(db, user.id, parent)) throw notFound();
      }
    }
    const trashed = isTrashed(chain);
    if (trashed && (!scope.trash || !atLeast(role, "full"))) throw notFound();

    const page = getPageMeta(db, pageId);
    if (!page) throw notFound();
    if (scope.kind === "surface") {
      if ((target.kind !== "page" && target.kind !== "row") || (page.pageType !== "notebook" && page.pageType !== "whiteboard")) throw notFound();
      try {
        const head = surfaceHead(db, page, req.log);
        if (scope.scopeParam && !readScope(db, head.pk, params[scope.scopeParam] ?? "")) throw notFound();
      } catch (error) {
        if (error instanceof HttpError && error.code === "surface_body_unavailable") throw notFound();
        throw error;
      }
    }
    const annotation =
      scope.kind === "annotation" && scope.annotationParam
        ? db
            .select({ author: fileAnnotations.createdBy, deletedAt: fileAnnotations.deletedAt })
            .from(fileAnnotations)
            .where(and(eq(fileAnnotations.attachmentId, id), eq(fileAnnotations.id, params[scope.annotationParam] ?? "")))
            .get()
        : null;
    if (annotation === undefined || annotation?.deletedAt) throw notFound();
    if (scope.trash === "report" && trashed) throw accessError("page_trashed", t("error.pageTrashed"));

    if (!atLeast(role, scope.minimum)) throw forbidden();
    if (
      scope.kind === "annotation" &&
      mobileWriteMethod(req.method) &&
      (!canAnnotate(role) || (annotation && !canEditAnnotation(role, user.id, annotation.author)))
    )
      throw forbidden();
    const lock = scope.operation ? mobileOperations[scope.operation].lock : (scope.lock ?? (mobileWriteMethod(req.method) ? "page" : "none"));
    if (lock === "page" || (lock === "file-page" && resolvePageType(page.kind, page.pageType) === "file")) assertUnlocked(page);
    if (scope.operation) {
      const annotationId = scope.kind === "annotation" && scope.annotationParam ? params[scope.annotationParam] : undefined;
      authorizeMobileOperation(req, scope.operation, user.id, id, target.parentId, annotationId, (tx) => recheckMobileAccess(tx, req));
    }
    return { access: role };
  });
}
