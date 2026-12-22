import { randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { and, eq, exists, gt, notExists, sql } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyRequest, onSendAsyncHookHandler } from "fastify";
import { z } from "zod";
import { audit } from "../audit.js";
import { browserApproval } from "../auth/browser-approval.js";
import { browserSessionCredential, SESSION_COOKIE } from "../auth/sessions.js";
import { hashToken } from "../auth/tokens.js";
import type { DbLike } from "../db/index.js";
import { teamAccessRevocations, teamDraftRecoveryRequests, teamDraftRecoveryScopes, teamMembers, users, workspaceOwnership, workspaces } from "../db/schema.js";
import { isGuest } from "../guests.js";
import { HttpError, notFound, requireUser, unauthorized } from "../http.js";
import { instanceId } from "../machine/instance.js";
import { recheckMobileAccess, type MobileRouteScope } from "../mobile/access.js";
import { mobileGeneration } from "../mobile/commands/generation.js";
import { getWorkspaceRole } from "../permissions.js";

const scope = teamDraftRecoveryScopes;
const requests = teamDraftRecoveryRequests;
const revocation = teamAccessRevocations;
const id = z.string().min(1).max(64);
const opaqueId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const issueInput = z.strictObject({ workspaceId: id });
const draftInput = z.strictObject({ instanceId: id, teamId: id, workspaceId: id, scopeId: opaqueId, draftRef: opaqueId });
const reviewInput = z.strictObject({ teamId: id, after: opaqueId.optional(), limit: z.number().int().min(1).max(100).default(50) });
const decisionInput = z.strictObject({ teamId: id, requestId: opaqueId, decision: z.enum(["approved", "denied"]) });

type DraftInput = z.infer<typeof draftInput>;

function inputFrom<T>(schema: z.ZodType<T>, req: FastifyRequest): T {
  const result = schema.safeParse(req.body);
  if (!result.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  return result.data;
}

function browserUser(db: DbLike, req: FastifyRequest) {
  const admitted = requireUser(req);
  const cookie = req.cookies[SESSION_COOKIE];
  if (!cookie || req.headers.authorization || req.tokenScope || req.mobilePrincipal) throw unauthorized();
  const session = browserSessionCredential(db, hashToken(cookie));
  if (!session || session.user.id !== admitted.id) throw unauthorized();
  if (isGuest(session.user)) throw notFound();
  if (!browserApproval(req, session, Date.now(), { localExpiresAt: session.expiresAt.getTime(), ssoHours: (sso) => sso.sessionHours })) {
    throw unauthorized();
  }
  return session.user.id;
}

function currentInstance(db: DbLike) {
  return { instanceId: instanceId(db), incarnation: mobileGeneration(db) };
}

function membership(db: DbLike, userId: string, teamId: string) {
  return db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .get();
}

function isCurrentOwner(db: DbLike, userId: string, teamId: string) {
  return !!db
    .select({ id: users.id })
    .from(users)
    .innerJoin(teamMembers, eq(teamMembers.userId, users.id))
    .where(and(eq(users.id, userId), eq(teamMembers.teamId, teamId), eq(teamMembers.role, "owner"), sql`${users.disabled} = 0 AND ${users.role} <> 'guest'`))
    .get();
}

function issueScope(db: DbLike, userId: string, workspaceId: string) {
  const teamId = db.select({ teamId: workspaceOwnership.teamId }).from(workspaceOwnership).where(eq(workspaceOwnership.workspaceId, workspaceId)).get()?.teamId;
  if (!teamId || !membership(db, userId, teamId)) throw notFound();
  const role = getWorkspaceRole(db, userId, workspaceId);
  if (role !== "editor" && role !== "owner") throw notFound();

  const instance = currentInstance(db);
  const tuple = and(eq(scope.teamId, teamId), eq(scope.userId, userId), eq(scope.workspaceId, workspaceId));
  const existing = db.select().from(scope).where(tuple).get();
  if (existing && !existing.revocationGeneration && existing.instanceId === instance.instanceId && existing.incarnation === instance.incarnation) {
    return { instanceId: instance.instanceId, teamId, workspaceId, scopeId: existing.id };
  }
  if (existing) db.delete(scope).where(eq(scope.id, existing.id)).run();
  const scopeId = randomUUID();
  db.insert(scope)
    .values({ id: scopeId, teamId, userId, workspaceId, ...instance })
    .run();
  return { instanceId: instance.instanceId, teamId, workspaceId, scopeId };
}

/** Applied to the same snapshot as the decision or authorization read. */
function liveRemovedScope(db: DbLike, teamId: string) {
  const instance = currentInstance(db);
  return and(
    eq(scope.teamId, teamId),
    eq(scope.instanceId, instance.instanceId),
    eq(scope.incarnation, instance.incarnation),
    exists(
      db
        .select({ workspaceId: workspaceOwnership.workspaceId })
        .from(workspaceOwnership)
        .where(and(eq(workspaceOwnership.workspaceId, scope.workspaceId), eq(workspaceOwnership.teamId, scope.teamId))),
    ),
    exists(
      db
        .select({ userId: revocation.userId })
        .from(revocation)
        .where(and(eq(revocation.teamId, scope.teamId), eq(revocation.userId, scope.userId), eq(revocation.recoveryGeneration, scope.revocationGeneration))),
    ),
    notExists(
      db
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, scope.teamId), eq(teamMembers.userId, scope.userId))),
    ),
  );
}

function claimantScope(db: DbLike, userId: string, input: DraftInput) {
  const found = db
    .select()
    .from(scope)
    .where(
      and(
        liveRemovedScope(db, input.teamId),
        eq(scope.id, input.scopeId),
        eq(scope.userId, userId),
        eq(scope.workspaceId, input.workspaceId),
        eq(scope.instanceId, input.instanceId),
      ),
    )
    .get();
  if (!found) throw notFound();
  return found;
}

function recoveryAuditTarget(row: Pick<typeof scope.$inferSelect, "teamId" | "workspaceId" | "userId">, requestId: string) {
  return {
    target: { type: "workspace" as const, id: row.workspaceId },
    details: { teamId: row.teamId, accountId: row.userId, requestId },
  };
}

const privateNoStore: onSendAsyncHookHandler = async (_req, reply, payload) => {
  reply.header("cache-control", "private, no-store");
  return payload;
};

const routeLimits = { bodyLimit: 1024, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } };
const deviceScope = {
  credentials: "device",
  methods: ["POST"],
  kind: "account",
  target: "self",
  minimum: "editor",
  guests: false,
} as const satisfies MobileRouteScope;

function claimantRoutes(device: boolean): FastifyPluginAsync {
  return async (app) => {
    const policy = device ? { ...routeLimits, config: { ...routeLimits.config, mobileScopes: [deviceScope] } } : routeLimits;
    const userFor = (db: DbLike, req: FastifyRequest) => {
      if (!device) return browserUser(db, req);
      recheckMobileAccess(db, req);
      return requireUser(req).id;
    };

    app.post("/scope", policy, async (req) =>
      app.db.transaction(
        (db) => {
          const userId = userFor(db, req);
          return issueScope(db, userId, inputFrom(issueInput, req).workspaceId);
        },
        { behavior: "immediate" },
      ),
    );

    app.post("/request", policy, async (req, reply) => {
      const { requestId, created } = app.db.transaction(
        (db) => {
          const userId = userFor(db, req);
          const input = inputFrom(draftInput, req);
          const row = claimantScope(db, userId, input);
          const draftRefHash = hashToken(input.draftRef);
          const inserted = db
            .insert(requests)
            .values({ id: randomUUID(), scopeId: row.id, draftRefHash })
            .onConflictDoNothing({ target: [requests.scopeId, requests.draftRefHash] })
            .returning({ id: requests.id })
            .get();
          if (inserted) {
            audit(db, req, { action: "team_draft_recovery.requested", ...recoveryAuditTarget(row, inserted.id) }, { atomic: true });
            return { requestId: inserted.id, created: true };
          }
          const existing = db
            .select({ id: requests.id })
            .from(requests)
            .where(and(eq(requests.scopeId, row.id), eq(requests.draftRefHash, draftRefHash)))
            .get()!;
          return { requestId: existing.id, created: false };
        },
        { behavior: "immediate" },
      );
      return reply.code(created ? 201 : 200).send({ requestId });
    });

    app.post("/check", policy, async (req) =>
      app.db.transaction((db) => {
        const userId = userFor(db, req);
        const input = inputFrom(draftInput, req);
        const row = claimantScope(db, userId, input);
        const request = db
          .select({ state: requests.state, decidedBy: requests.decidedBy })
          .from(requests)
          .where(and(eq(requests.scopeId, row.id), eq(requests.draftRefHash, hashToken(input.draftRef))))
          .get();
        if (!request || request.state === "invalidated") throw notFound();
        if (request.state === "approved" && (!request.decidedBy || !isCurrentOwner(db, request.decidedBy, row.teamId))) throw notFound();
        return { state: request.state };
      }),
    );
  };
}

export const browserDraftRecoveryRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("onSend", privateNoStore);
  await app.register(claimantRoutes(false));

  app.post("/review", routeLimits, async (req) =>
    app.db.transaction((db) => {
      const ownerId = browserUser(db, req);
      const { teamId, after, limit } = inputFrom(reviewInput, req);
      if (!isCurrentOwner(db, ownerId, teamId)) throw notFound();
      const rows = db
        .select({
          requestId: requests.id,
          accountId: scope.userId,
          accountName: users.name,
          workspaceId: scope.workspaceId,
          workspaceName: workspaces.name,
          createdAt: requests.createdAt,
        })
        .from(requests)
        .innerJoin(scope, eq(scope.id, requests.scopeId))
        .innerJoin(users, eq(users.id, scope.userId))
        .innerJoin(workspaces, eq(workspaces.id, scope.workspaceId))
        .where(
          and(
            liveRemovedScope(db, teamId),
            eq(requests.state, "pending"),
            sql`${users.disabled} = 0 AND ${users.role} <> 'guest'`,
            after ? gt(requests.id, after) : undefined,
          ),
        )
        .orderBy(requests.id)
        .limit(limit + 1)
        .all();
      const page = rows.slice(0, limit);
      return { requests: page, next: rows.length > limit ? page.at(-1)!.requestId : null };
    }),
  );

  app.post("/decide", routeLimits, async (req) =>
    app.db.transaction(
      (db) => {
        const ownerId = browserUser(db, req);
        const { teamId, requestId, decision } = inputFrom(decisionInput, req);
        if (!isCurrentOwner(db, ownerId, teamId)) throw notFound();
        const row = db
          .select({ scope, state: requests.state, decidedBy: requests.decidedBy })
          .from(requests)
          .innerJoin(scope, eq(requests.scopeId, scope.id))
          .innerJoin(users, eq(users.id, scope.userId))
          .where(and(eq(requests.id, requestId), liveRemovedScope(db, teamId), sql`${users.disabled} = 0 AND ${users.role} <> 'guest'`))
          .get();
        if (!row || row.state === "invalidated") throw notFound();
        if (row.state === decision && row.decidedBy === ownerId) return { state: decision };
        if (row.state !== "pending") throw new HttpError(409, "recovery_already_decided", t("feedback.conflict"));
        db.update(requests).set({ state: decision, decidedBy: ownerId }).where(eq(requests.id, requestId)).run();
        audit(db, req, { action: `team_draft_recovery.${decision}`, ...recoveryAuditTarget(row.scope, requestId) }, { atomic: true });
        return { state: decision };
      },
      { behavior: "immediate" },
    ),
  );
};

export const deviceDraftRecoveryRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("onSend", privateNoStore);
  await app.register(claimantRoutes(true), { prefix: "/v1/account/draft-recovery" });
};
