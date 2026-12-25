import type { FastifyPluginAsync, FastifyReply, FastifyRequest, onSendAsyncHookHandler } from "fastify";
import { and, eq } from "drizzle-orm";
import { browserApprovalBounds } from "./auth/browser-approval.js";
import { browserSessionCredential, SESSION_COOKIE } from "./auth/sessions.js";
import { hashToken } from "./auth/tokens.js";
import type { DbLike } from "./db/index.js";
import { teams, workspaceMembers } from "./db/schema.js";
import { guestsAllowed, isGuest } from "./guests.js";
import { notFound, requireUser, unauthorized } from "./http.js";
import { recheckMobileSessionExpiry, type MobileRouteScope } from "./mobile/access.js";
import { getWorkspaceRole } from "./permissions.js";
import { effectivePolicy, readPolicy, workspaceScope, type PolicyScope } from "./policy.js";
import { memberStorage, seesStorageUsage, storageUsage } from "./storage-quota.js";

const instance = { kind: "instance" } satisfies PolicyScope;
const serverTimeHeader = "nibloft-server-time";
const offlineUntilHeader = "nibloft-offline-authorized-until";
const offlineModeHeader = "nibloft-offline-authorization";

function readClientPolicy(db: DbLike, userId: string, workspaceId?: string) {
  const scope: PolicyScope = workspaceId === undefined ? { kind: "account", id: userId } : workspaceScope(db, workspaceId);
  const { revision, limits: allLimits, features: allFeatures, pluginAllowlist } = effectivePolicy(db, scope);
  // How many people the team may have and whether it approves them is for its administration, through the machine API.
  const { activeMembers: _limit, ...limits } = allLimits;
  const { memberApproval: _approval, ...features } = allFeatures;
  // Only the caller's own part, and only in a team that has set storage aside for someone.
  const own = scope.kind === "team" ? memberStorage(db, scope.id, userId) : undefined;
  return {
    scope,
    policy: {
      revision,
      instanceRevision: scope.kind === "instance" ? revision : readPolicy(db, instance).revision,
      limits,
      features: guestsAllowed(db) ? features : { ...features, guests: false },
      ...(pluginAllowlist !== undefined && { pluginAllowlist }),
      storage: seesStorageUsage(db, userId, scope) ? storageUsage(db, scope) : null,
      ...(own && { memberStorage: own }),
    },
  };
}

function readBrowserClientPolicy(req: FastifyRequest, workspaceId?: string) {
  const admittedUser = requireUser(req);
  const cookie = req.cookies[SESSION_COOKIE];
  if (!cookie || req.tokenScope || req.mobilePrincipal) throw unauthorized();

  return req.server.db.transaction((db) => {
    // Read the live session, workspace grant, policy and usage in the same snapshot.
    const session = browserSessionCredential(db, hashToken(cookie));
    if (!session || session.user.id !== admittedUser.id) throw unauthorized();
    const { user, expiresAt } = session;
    if (isGuest(user)) throw notFound();

    if (workspaceId !== undefined && !getWorkspaceRole(db, user.id, workspaceId)) throw notFound();
    const { policy } = readClientPolicy(db, user.id, workspaceId);
    if (!req.server.config.browserOfflineAuthorization) return { policy, serverTime: Date.now(), offlineUntil: undefined };
    const cookieExpiresAt = expiresAt.getTime();
    const proof = browserApprovalBounds(req, session, { localExpiresAt: cookieExpiresAt, ssoHours: (sso) => sso.sessionHours });
    const offlineUntil = proof ? Math.min(cookieExpiresAt, proof.absoluteExpiresAt) : undefined;
    return { policy, serverTime: Date.now(), offlineUntil };
  });
}

function readDeviceClientPolicy(req: FastifyRequest, workspaceId?: string) {
  return req.server.db.transaction((db) => {
    // Recheck the live device credential and its declared resource scope in the policy read's snapshot.
    const sessionExpiresAt = recheckMobileSessionExpiry(db, req);
    const offlineUntil = req.server.config.deviceOfflineAuthorization ? sessionExpiresAt : undefined;
    const { id: userId } = requireUser(req);
    const { policy, scope } = readClientPolicy(db, userId, workspaceId);
    const directOwner =
      workspaceId !== undefined &&
      scope.kind === "account" &&
      scope.id === userId &&
      db
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "owner")))
        .get();
    return { policy: directOwner ? { ...policy, ownedByCurrentAccount: true as const } : policy, serverTime: Date.now(), offlineUntil };
  });
}

function sendClientPolicy<Policy>(
  reply: FastifyReply,
  { policy, serverTime, offlineUntil }: { policy: Policy; serverTime: number; offlineUntil?: number },
  mode: "enabled" | "disabled",
) {
  if (reply.request.method === "GET") {
    reply.header(offlineModeHeader, mode);
    if (Number.isSafeInteger(offlineUntil)) {
      reply.header(serverTimeHeader, String(serverTime));
      reply.header(offlineUntilHeader, String(offlineUntil));
    }
  }
  return policy;
}

const privateNoStore: onSendAsyncHookHandler = async (_req, reply, payload) => {
  reply.header("cache-control", "private, no-store");
  if (reply.statusCode !== 200) {
    reply.removeHeader(serverTimeHeader);
    reply.removeHeader(offlineUntilHeader);
    reply.removeHeader(offlineModeHeader);
  }
  return payload;
};

export const clientPolicyRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("onSend", privateNoStore);
  const mode = () => (app.config.browserOfflineAuthorization ? "enabled" : "disabled");
  app.get("/me/policy", async (req, reply) => {
    const policy = sendClientPolicy(reply, readBrowserClientPolicy(req), mode());
    if (req.method !== "GET") return policy;
    const { accountManagementUrl } = app.config;
    return {
      ...policy,
      ...(accountManagementUrl ? { accountManagementUrl } : {}),
      // Whether settings about teams mean anything here, also for people who are in none yet.
      ...(app.db.select({ id: teams.id }).from(teams).limit(1).get() ? { teams: true } : {}),
    };
  });
  app.get<{ Params: { workspaceId: string } }>("/workspaces/:workspaceId/policy", async (req, reply) =>
    sendClientPolicy(reply, readBrowserClientPolicy(req, req.params.workspaceId), mode()),
  );
};

export const deviceClientPolicyRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("onSend", privateNoStore);
  const mode = () => (app.config.deviceOfflineAuthorization ? "enabled" : "disabled");
  const readScope = { credentials: "device", methods: ["GET"], minimum: "viewer", guests: false } as const;
  const account = { ...readScope, kind: "account", target: "self" } satisfies MobileRouteScope;
  const workspace = { ...readScope, kind: "space", param: "workspaceId" } satisfies MobileRouteScope;

  app.get("/v1/account/policy", { exposeHeadRoute: false, config: { mobileScopes: [account] } }, async (req, reply) =>
    sendClientPolicy(reply, readDeviceClientPolicy(req), mode()),
  );
  app.get<{ Params: { workspaceId: string } }>(
    "/v1/workspaces/:workspaceId/policy",
    { exposeHeadRoute: false, config: { mobileScopes: [workspace] } },
    async (req, reply) => sendClientPolicy(reply, readDeviceClientPolicy(req, req.params.workspaceId), mode()),
  );
};
