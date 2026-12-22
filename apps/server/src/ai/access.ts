import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { t } from "@nibloft/shared";
import { withoutTokenScope } from "../api-tokens.js";
import { browserApproval } from "../auth/browser-approval.js";
import { browserSessionCredential, SESSION_COOKIE } from "../auth/sessions.js";
import { hashToken } from "../auth/tokens.js";
import type { DbLike } from "../db/index.js";
import { aiResourceRevisions, groupMembers, groups, syncInstance, teamMembershipEpisodes, teamRevisions, workspaceOwnership } from "../db/schema.js";
import { HttpError, notFound, unauthorized } from "../http.js";
import { instanceId } from "../machine/instance.js";
import { deviceCredentialByHash } from "../mobile/sessions/store.js";
import { getChain, isTrashed, roleFromChain } from "../permissions.js";
import { policyMessage } from "../policy-messages.js";
import { effectivePolicy, readPolicy, workspaceScope } from "../policy.js";
import { activeTeamRole } from "../team-workspaces.js";

type Credential = { kind: "device"; digest: string; userId: string; sessionId: string } | { kind: "browser"; digest: string; userId: string };

export function requestCredential(req: FastifyRequest): Credential {
  if (!req.user || req.tokenScope) throw unauthorized();
  if (req.mobilePrincipal) {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token) throw unauthorized();
    return { kind: "device", digest: hashToken(token), userId: req.user.id, sessionId: req.mobilePrincipal.sessionId };
  }
  const cookie = req.cookies[SESSION_COOKIE];
  if (!cookie || req.headers.authorization) throw unauthorized();
  return { kind: "browser", digest: hashToken(cookie), userId: req.user.id };
}

type Server = Pick<FastifyInstance, "sso">;

function liveSession(db: DbLike, server: Server, credential: Credential, now: number) {
  if (credential.kind === "device") {
    const found = deviceCredentialByHash(db, credential.digest, now);
    if (!("session" in found) || !found.session || found.principal.user.id !== credential.userId || found.session.id !== credential.sessionId)
      throw unauthorized();
    if (found.principal.user.role === "guest") throw notFound();
    const { session } = found;
    return {
      callerId: hashToken(`ai:device:${session.id}`),
      sessionRevision: hashToken(`ai:device-session:${session.id}`),
      // Quote and assertion freshness follows the exact bearer used to start the operation.
      credentialRevision: hashToken(`ai:device-revision:${credential.digest}`),
      expiresAt: Math.min(session.expiresAt, session.absoluteExpiresAt, session.accessExpiresAt),
    };
  }
  const browser = browserSessionCredential(db, credential.digest);
  if (!browser || browser.user.id !== credential.userId) throw unauthorized();
  const expiresAt = browser.expiresAt.getTime();
  const approval = browserApproval({ server: { db, sso: server.sso } }, browser, now, {
    localExpiresAt: expiresAt,
    ssoHours: (settings) => settings.sessionHours,
  });
  if (!approval || Math.min(expiresAt, approval.absoluteExpiresAt) <= now) throw unauthorized();
  if (browser.user.role === "guest") throw notFound();
  const revision = hashToken(`ai:browser-revision:${credential.digest}:${approval.absoluteExpiresAt}`);
  return {
    callerId: hashToken(`ai:browser:${credential.digest}`),
    sessionRevision: revision,
    credentialRevision: revision,
    expiresAt: Math.min(expiresAt, approval.absoluteExpiresAt),
  };
}

export function readAiGrant(db: DbLike, server: Server, credential: Credential, resourceId: string, now: number) {
  const { credentialRevision, ...session } = liveSession(db, server, credential, now);
  const memberId = credential.userId;
  const chain = getChain(db, resourceId);
  const page = chain[0];
  if (!page || page.kind === "block" || isTrashed(chain)) throw notFound();
  const role = withoutTokenScope(() => roleFromChain(db, memberId, chain));
  if (!role) throw notFound();

  const owner = workspaceScope(db, page.workspaceId);
  if (owner.kind === "instance") throw notFound();
  let membershipRevision: string | null = null;
  if (owner.kind === "team") {
    if (!activeTeamRole(db, owner.id, memberId)) throw notFound();
    membershipRevision =
      db
        .select({ id: teamMembershipEpisodes.id })
        .from(teamMembershipEpisodes)
        .where(and(eq(teamMembershipEpisodes.teamId, owner.id), eq(teamMembershipEpisodes.accountId, memberId), isNull(teamMembershipEpisodes.removedAt)))
        .get()?.id ?? null;
    if (!membershipRevision) throw notFound();
  }
  const groupRows = db
    .select({ id: groups.id, teamId: groups.teamId })
    .from(groupMembers)
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .where(eq(groupMembers.userId, memberId))
    .orderBy(asc(groups.id))
    .all();
  const groupIds = owner.kind === "team" ? groupRows.filter((group) => group.teamId === owner.id).map((group) => group.id) : [];
  const spaces = [...new Set(chain.map((parent) => parent.workspaceId))];
  const topology = db
    .select()
    .from(aiResourceRevisions)
    .where(
      or(
        and(eq(aiResourceRevisions.kind, "workspace"), inArray(aiResourceRevisions.resourceId, spaces)),
        and(
          eq(aiResourceRevisions.kind, "page"),
          inArray(
            aiResourceRevisions.resourceId,
            chain.map((parent) => parent.id),
          ),
        ),
      ),
    )
    .orderBy(asc(aiResourceRevisions.kind), asc(aiResourceRevisions.resourceId))
    .all();
  const teams = db
    .select({ id: workspaceOwnership.workspaceId, revision: teamRevisions.revision })
    .from(workspaceOwnership)
    .leftJoin(teamRevisions, eq(teamRevisions.teamId, workspaceOwnership.teamId))
    .where(inArray(workspaceOwnership.workspaceId, spaces))
    .orderBy(asc(workspaceOwnership.workspaceId))
    .all();
  const grantHeads = db.all(sql`
    SELECT entity, entity_id, CAST(seq AS TEXT) AS revision FROM mobile_catalog_access_heads
    WHERE (entity = 'user_grants' AND entity_id = ${memberId})
       OR (entity = 'group_grants' AND entity_id IN (SELECT value FROM json_each(${JSON.stringify(groupRows.map((group) => group.id))})))
    ORDER BY entity, entity_id
  `);
  const incarnation = db.select({ incarnation: syncInstance.incarnation }).from(syncInstance).get()?.incarnation;
  const policy = effectivePolicy(db, owner);
  if (policy.features.ai === false) throw new HttpError(403, "ai_off", policyMessage("ai_off"));
  const instanceRevision = readPolicy(db, { kind: "instance" }).revision;
  const permissionRevision = hashToken(
    JSON.stringify([incarnation, resourceId, role, owner, memberId, membershipRevision, groupIds, topology, teams, grantHeads]),
  );
  return {
    ...session,
    instanceId: instanceId(db),
    actorId: memberId,
    memberId,
    membershipRevision,
    groupIds,
    owner,
    resourceId,
    permissionRevision,
    grantRevision: hashToken(JSON.stringify([credentialRevision, permissionRevision, instanceRevision, policy.revision])),
  };
}

export type AiGrant = ReturnType<typeof readAiGrant>;
export type AiCredential = Credential;
export const staleQuote = () => new HttpError(409, "stale_quote", t("error.invalidInput"));
