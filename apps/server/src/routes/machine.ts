import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest, onSendAsyncHookHandler } from "fastify";
import { emailSchema, localeSchema, nameSchema, t, tIn, type Locale } from "@nibloft/shared";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { AI_ASSERTION_PATH, aiBody } from "../ai/routes.js";
import { AI_BODY_LIMIT, assertionInput } from "../ai/provider.js";
import type { AiService } from "../ai/service.js";
import { audit } from "../audit.js";
import { hasVerifiedMailbox } from "../auth/account-mailbox.js";
import { hashPassword } from "../auth/password.js";
import { deleteUserSessions } from "../auth/sessions.js";
import { hashToken, newToken } from "../auth/tokens.js";
import type { DbLike } from "../db/index.js";
import { invitations, teamInvitations, teamMembers, teams, users } from "../db/schema.js";
import { machineTeams } from "../db/machine-schema.js";
import { ssoIdentities } from "../db/sso-schema.js";
import { forbidden, HttpError, parseBody, requireAdmin } from "../http.js";
import { requestLocale, withLocale } from "../i18n.js";
import { INTERNAL_HEADER } from "../internal.js";
import { openInvitation } from "../invitations.js";
import { effectivePolicy, patchPolicy, readPolicy, type PolicyScope } from "../policy.js";
import { policyMessage } from "../policy-messages.js";
import { currentVersion } from "../updates.js";
import { administrativeProvisioningState, findUserByEmail, insertUser } from "../users.js";
import { INVITATION_TTL_MS } from "./admin.js";
import { passwordAllowed, ssoOnlyMessage } from "./sso.js";
import { scopeReaches, type MachineAction, type MachineResource } from "../machine/actions.js";
import { listMachineAudit, purgeMachineData, writeMachineAudit } from "../machine/audit.js";
import { backupId } from "../machine/backup-destinations.js";
import { backupActionFor, backupInput, type MachineBackupJobs } from "../machine/backup-jobs.js";
import { identityCheckInput, matchesAccountIdentity, requireCurrentProvider, requireNewIdentity } from "../machine/identity.js";
import { instanceId } from "../machine/instance.js";
import {
  authenticateMachineKey,
  createdTeam,
  issueMachineKey,
  issueMachineKeyInput,
  listMachineKeys,
  machineWriterId,
  madeTeamKeys,
  makeTeamKeyInput,
  MAX_MADE_KEYS_PER_TEAM,
  revokeMachineKey,
  rotateMachineKey,
  rotateMachineKeyInput,
  toKeyInfo,
  type MachineKeyRow,
} from "../machine/keys.js";
import {
  authorize,
  IDEMPOTENCY_KEY,
  idempotencyKeyOf,
  ifMatchRevision,
  keyScope,
  notFound,
  revisionTag,
  runWrite,
  type WriteResult,
} from "../machine/request.js";
import { addUsage, periodOf, usageReport } from "../machine/usage.js";
import { patchStorageAllocations, readStorageAllocations, teamStorageReport } from "../machine/storage-allocations.js";
import { revokeTeamAccess } from "../machine/team-access.js";
import { checkTeamRevision, readTeamMembers, teamIfMatch, teamRevisionTag } from "../machine/team-membership.js";
import {
  createTeamGroup,
  deleteTeamGroup,
  listTeamGroups,
  renameTeamGroup,
  setTeamGroupMember,
  teamGroupNameInput,
  type TeamGroupResult,
} from "../team-groups.js";
import { addressedTeamInvitation, endMemberInvitation, expireTeamInvitations, openTeamInvitation } from "../team-invitations.js";
import {
  admission,
  approvalEvidence,
  approveRequest,
  expireMemberRequests,
  joinRefused,
  keepMemberRequest,
  memberApprovals,
  memberCapacity,
  memberRequest,
  membershipEntry,
  readApproval,
  recordActivation,
  returnWaitingMember,
  revokeApproval,
  teamsWaitedFor,
  toApproval,
  withdrawMemberRequest,
  type Admission,
  type WaitingEntry,
} from "../team-places.js";

export const MACHINE_API_PREFIX = "/api/machine/v1";
const IDENTITY_CHECK_PATH = "/accounts/:accountId/identity-check";
const backupRoute = /^\/api\/machine\/v1\/(?:instance|(?:teams|accounts)\/.+)\/backups(?:\/|$)/;
export const isMachineBackupRoute = (path: string | null) => path !== null && backupRoute.test(path);

/** Calls one machine key may make per minute. */
const MACHINE_REQUESTS_PER_MINUTE = Number(process.env.MACHINE_API_RATE_LIMIT ?? 600);

const say = (req: FastifyRequest, fn: () => HttpError) => withLocale(requestLocale(req), fn);

const settingsTarget = (id: string, name: string) => ({ type: "settings" as const, id: `machine_keys:${id}`, label: `machine-keys:${name}` });

// Also covers responses sent before these plugins' request hooks run, such as a CSRF or credential refusal.
const noStore: onSendAsyncHookHandler = async (_req, reply, payload) => {
  reply.header("cache-control", "no-store");
  return payload;
};

/**
 * Administration › Machine keys: issuing, rotating and revoking keys, and reading what they did. Only an administrator
 * signed in on this instance: not with a personal token, an iPad session or the server's own internal calls.
 */
export const machineKeyAdminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("onSend", noStore);
  app.addHook("preHandler", async (req) => {
    requireAdmin(req);
    if (req.tokenScope || req.mobilePrincipal || req.headers[INTERNAL_HEADER] !== undefined) throw forbidden();
  });

  app.get("/", async () => ({ keys: listMachineKeys(app.db) }));

  app.post("/", async (req) => {
    const admin = requireAdmin(req);
    const input = parseBody(issueMachineKeyInput, req.body);
    const { secret, row } = app.db.transaction((tx) => {
      const issued = issueMachineKey(tx, admin.id, input);
      audit(
        tx,
        req,
        {
          action: "settings.changed",
          target: settingsTarget(issued.row.id, issued.row.name),
          details: { change: "machine_key_issued", scope: issued.row.scopeKind, scopeId: issued.row.scopeId, actions: issued.row.actions },
        },
        { atomic: true },
      );
      return issued;
    });
    // The secret is shown this once: only its hash is stored.
    return { key: toKeyInfo(row), secret };
  });

  app.post<{ Params: { id: string } }>("/:id/rotate", async (req) => {
    const admin = requireAdmin(req);
    const input = parseBody(rotateMachineKeyInput, req.body ?? {});
    const rotated = app.db.transaction((tx) => {
      const made = rotateMachineKey(tx, admin.id, req.params.id, input);
      if (!made) throw notFound();
      audit(
        tx,
        req,
        {
          action: "settings.changed",
          target: settingsTarget(made.row.id, made.row.name),
          details: { change: "machine_key_rotated", previousKeyId: req.params.id, overlapMinutes: input.overlapMinutes },
        },
        { atomic: true },
      );
      return made;
    });
    return { key: toKeyInfo(rotated.row), secret: rotated.secret };
  });

  app.delete<{ Params: { id: string } }>("/:id", async (req) => {
    const admin = requireAdmin(req);
    const row = app.db.transaction((tx) => {
      const gone = revokeMachineKey(tx, req.params.id, admin.id);
      if (!gone) throw notFound();
      audit(tx, req, { action: "settings.changed", target: settingsTarget(gone.id, gone.name), details: { change: "machine_key_revoked" } }, { atomic: true });
      return gone;
    });
    return { key: toKeyInfo(row) };
  });

  app.get("/audit", async (req) => {
    const q = parseBody(auditQuery.extend({ keyId: z.string().max(64).optional() }), req.query);
    return listMachineAudit(app.db, { resource: { kind: "instance" }, ...q }, true);
  });
};

const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().max(200).optional() });
const usageQuery = z.object({
  period: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
});
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(100), after: z.string().max(200).optional() });
const createAccountInput = z
  .strictObject({
    name: nameSchema,
    email: emailSchema,
    locale: localeSchema.optional(),
    identity: identityCheckInput.optional(),
    // Says that the caller confirmed the address. The identity alone doesn't.
    emailConfirmed: z.boolean().optional(),
  })
  .refine((input) => input.identity || input.emailConfirmed === undefined);
const activateAccountInput = z.strictObject({ policyRevision: z.int().nonnegative(), identity: identityCheckInput.optional() });
const inviteAccountInput = z.strictObject({ email: z.email().trim().toLowerCase().max(254), role: z.literal("member").default("member") });
const createTeamInput = z.strictObject({ name: z.string().trim().min(1).max(100), ownerId: z.string().min(1).max(64).optional() });
const memberInput = z.strictObject({ role: z.enum(["admin", "member"]) });
const idInput = z.string().min(1).max(64);
const activateMemberInput = z.strictObject({ waitingId: idInput });
const approvalFields = { waitingId: idInput, role: z.enum(["owner", "admin", "member"]), validMinutes: z.int().min(1).max(1440).default(60) };
const approveMemberInput = z.union([z.strictObject({ ...approvalFields, accountId: idInput }), z.strictObject({ ...approvalFields, invitationId: idInput })]);
const evidenceFields = { ...approvalFields, reference: z.string().regex(IDEMPOTENCY_KEY) };
const approvalEvidenceInput = z.union([
  z.strictObject({ ...evidenceFields, accountId: idInput }),
  z.strictObject({ ...evidenceFields, invitationId: idInput }),
]);
const inviteMemberInput = z.strictObject({ email: z.email().trim().toLowerCase().max(254), role: z.enum(["admin", "member"]).default("member") });

/** Counts requests per key over a sliding minute; false once the limit is reached. */
function rateLimiter(perMinute: number) {
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()) => {
    const recent = (hits.get(key) ?? []).filter((at) => now - at < 60_000);
    const allowed = recent.length < perMinute;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    if (hits.size > 1000) for (const [k, times] of hits) if (!times.length || now - times[times.length - 1]! >= 60_000) hits.delete(k);
    return allowed;
  };
}

type Person = { id: string; name: string; email: string; role: "admin" | "member" | "guest"; disabled: boolean; createdAt: Date };
const toAccount = (u: Person) => ({ id: u.id, name: u.name, email: u.email, role: u.role, disabled: u.disabled, createdAt: u.createdAt.toISOString() });
const personFields = { id: users.id, name: users.name, email: users.email, role: users.role, disabled: users.disabled, createdAt: users.createdAt };

function findAccount(db: DbLike, id: string) {
  const found = db.select({ ...personFields, provisioningState: users.provisioningState }).from(users).where(eq(users.id, id)).get();
  if (!found) throw notFound();
  return found;
}

const asPolicyScope = (resource: MachineResource): PolicyScope =>
  resource.kind === "instance" ? { kind: "instance" } : { kind: resource.kind, id: resource.id };

/** "Machine key «name»" in the instance's activity log, for changes it shares with the browser (accounts disabled…). */
const machineActor = (req: FastifyRequest) => ({ machineKey: req.machine!.key.name, machineKeyId: req.machine!.key.id });

/**
 * The machine API (docs/API.md › Machine API). Every call carries "Authorization: Bearer nmk_…", never a cookie or a
 * personal token, and leaves a line in the machine activity log.
 */
export const machineRoutes: FastifyPluginAsync<{ ai?: AiService; backups: MachineBackupJobs }> = async (app, { ai, backups }) => {
  const limiter = rateLimiter(MACHINE_REQUESTS_PER_MINUTE);
  app.decorateRequest("machine", null);

  const requestKey = (req: FastifyRequest, db: DbLike = app.db) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const identityCheck = req.routeOptions.url === `${MACHINE_API_PREFIX}${IDENTITY_CHECK_PATH}`;
    return bearer ? authenticateMachineKey(db, bearer, { identityCheck }) : null;
  };

  app.addHook("onSend", noStore);
  app.addHook("onRequest", async (req, reply) => {
    const key = requestKey(req);
    if (!key) throw say(req, () => new HttpError(401, "machine_key_invalid", t("error.badToken")));
    req.machine = {
      key,
      resource: null,
      action: null,
      event: "request",
      audited: false,
      idempotencyKey: null,
      replayed: false,
      target: null,
      details: null,
    };
    if (!limiter(key.id)) {
      reply.header("retry-after", "60");
      throw say(req, () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")));
    }
  });

  // Every authenticated call: one activity line (unless its write logged it already) and one count.
  app.addHook("onResponse", async (req, reply) => {
    const ctx = req.machine;
    if (!ctx) return;
    const resource = ctx.resource ?? keyScope(ctx.key);
    try {
      if (!ctx.audited) {
        const ok = reply.statusCode < 400;
        writeMachineAudit(app.db, {
          key: { id: ctx.key.id, name: ctx.key.name },
          resource,
          action: ctx.action,
          event: ctx.replayed ? `${ctx.event}.replayed` : ok ? ctx.event : "request.refused",
          method: req.method,
          route: req.routeOptions.url ?? req.url.split("?", 1)[0]!.slice(0, 200),
          status: reply.statusCode,
          target: ctx.target,
          details: ctx.details,
          idempotencyKey: ctx.idempotencyKey,
          ip: req.ip,
        });
      }
      addUsage(app.db, resource, "machine_calls");
    } catch (err) {
      if (isMachineBackupRoute(req.routeOptions.url ?? null)) req.log.warn("Couldn't write the machine backup activity log");
      else req.log.warn({ err }, "Couldn't write the machine activity log");
    }
  });

  const purge = () => {
    try {
      purgeMachineData(app.db);
    } catch (err) {
      app.log.warn({ err }, "Couldn't clean the machine activity log");
    }
  };
  const purgeTimer = setInterval(purge, 60 * 60_000);
  purgeTimer.unref();
  app.addHook("onReady", async () => purge());
  app.addHook("onClose", async () => clearInterval(purgeTimer));

  const check = (req: FastifyRequest, action: MachineAction | null, resource: MachineResource, event: string) =>
    authorize(app.db, req, action, resource, event);

  if (ai) {
    app.post(AI_ASSERTION_PATH, { bodyLimit: AI_BODY_LIMIT }, async (req) => {
      check(req, "ai:verify-actor", { kind: "instance" }, "ai.actor_verified");
      return ai.verifyAssertion(aiBody(req, assertionInput));
    });
  }

  // ——— The instance and the key itself ———

  app.get("/instance", async (req) => {
    check(req, null, keyScope(req.machine!.key), "instance.read");
    return {
      api: { version: 1 },
      instanceId: instanceId(app.db),
      version: currentVersion(),
      sourceCodeUrl: app.config.sourceCodeUrl,
      key: toKeyInfo(req.machine!.key),
    };
  });

  // A key revoking itself (from the other side, e.g. a console that holds it): it stops working at once.
  app.delete("/key", async (req, reply) => {
    const ctx = check(req, null, keyScope(req.machine!.key), "key.revoked");
    return runWrite(app.db, req, reply, (tx) => {
      revokeMachineKey(tx, ctx.key.id, "self");
      return { status: 204, target: { type: "key", id: ctx.key.id } };
    });
  });

  // ——— Policy, usage and activity, for the instance, a team or an account ———

  const resources: [prefix: string, resourceOf: (req: FastifyRequest) => MachineResource][] = [
    ["/instance", () => ({ kind: "instance" })],
    ["/teams/:teamId", (req) => ({ kind: "team", id: (req.params as { teamId: string }).teamId })],
    ["/accounts/:accountId", (req) => ({ kind: "account", id: (req.params as { accountId: string }).accountId })],
  ];
  for (const [prefix, resourceOf] of resources) {
    app.post(`${prefix}/backups`, { bodyLimit: 1024 }, async (req, reply) => {
      const resource = resourceOf(req);
      const action = backupActionFor(req.machine!.key, resource, "backup:run");
      if (!action) throw notFound();
      const ctx = check(req, action, resource, "backup.requested");
      const reference = idempotencyKeyOf(req);
      if (!reference) throw new HttpError(428, "idempotency_key_required", t("error.creationKey"));
      const input = backupInput.safeParse(req.body);
      if (!input.success || Object.keys(req.query as object).length) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
      const outcome = backups.enqueue(resource, ctx.key.id, reference, input.data, (tx, id) => {
        writeMachineAudit(tx, {
          key: { id: ctx.key.id, name: ctx.key.name },
          resource,
          action: ctx.action,
          event: ctx.event,
          method: req.method,
          route: req.routeOptions.url!,
          status: 202,
          target: { type: "backup_job", id },
          ip: req.ip,
        });
      });
      ctx.audited = !outcome.replayed;
      ctx.replayed = outcome.replayed;
      ctx.target = { type: "backup_job", id: outcome.id };
      if (outcome.replayed) reply.header("idempotent-replayed", "true");
      const location = resource.kind === "instance" ? prefix : prefix.replace(/:[a-zA-Z]+$/, () => encodeURIComponent(resource.id));
      reply.header("location", `${MACHINE_API_PREFIX}${location}/backups/${outcome.id}`);
      return reply.code(202).send({ id: outcome.id });
    });

    app.get<{ Params: { jobId: string } }>(`${prefix}/backups/:jobId`, async (req) => {
      const resource = resourceOf(req);
      const action = backupActionFor(req.machine!.key, resource, "backup:read");
      if (!action) throw notFound();
      const ctx = check(req, action, resource, "backup.read");
      const id = backupId.safeParse(req.params.jobId);
      if (!id.success) throw notFound();
      if (Object.keys(req.query as object).length) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
      const result = backups.read(resource, ctx.key.id, id.data);
      ctx.target = { type: "backup_job", id: result.id };
      return result;
    });

    app.get(`${prefix}/policy`, async (req, reply) => {
      const resource = resourceOf(req);
      check(req, "policy:read", resource, "policy.read");
      const policy = readPolicy(app.db, asPolicyScope(resource));
      reply.header("etag", revisionTag(policy.revision));
      return policy;
    });

    // The settings in force: the instance's ceiling applied to this team's or account's own.
    app.get(`${prefix}/policy/effective`, async (req) => {
      const resource = resourceOf(req);
      check(req, "policy:read", resource, "policy.effective_read");
      return effectivePolicy(app.db, asPolicyScope(resource));
    });

    app.patch(`${prefix}/policy`, async (req, reply) => {
      const resource = resourceOf(req);
      check(req, "policy:write", resource, "policy.updated");
      const revision = ifMatchRevision(req);
      const patch = (req.body ?? {}) as { limits?: object; features?: object; reason?: unknown; pluginAllowlist?: unknown };
      const scope = asPolicyScope(resource);
      let guestAccessChanged = false;
      runWrite(app.db, req, reply, (tx) => {
        const checksGuests = Object.hasOwn(patch.features ?? {}, "guests");
        const guestsDenied = checksGuests && effectivePolicy(tx, scope).features.guests === false;
        const updated = patchPolicy(tx, scope, revision, req.body, (id) => app.plugins.isInstalled(id));
        guestAccessChanged = checksGuests && guestsDenied !== (effectivePolicy(tx, scope).features.guests === false);
        return {
          status: 200,
          body: updated,
          etag: revisionTag(updated.revision),
          target: { type: resource.kind, id: resource.kind === "instance" ? null : resource.id },
          details: {
            fromRevision: revision,
            toRevision: updated.revision,
            limits: Object.keys(patch.limits ?? {}),
            features: Object.keys(patch.features ?? {}),
            ...(Object.hasOwn(patch, "pluginAllowlist") ? { pluginAllowlistChanged: true } : {}),
            ...(typeof patch.reason === "string" ? { reason: patch.reason } : {}),
          },
        };
      });
      // The write callback is skipped for replays, and a failed transaction never reaches here.
      if (guestAccessChanged) app.collab.revalidateGuestPolicy(scope);
      return reply;
    });

    app.get(`${prefix}/usage`, async (req) => {
      const resource = resourceOf(req);
      check(req, "usage:read", resource, "usage.read");
      const { period } = parseBody(usageQuery, req.query);
      return usageReport(app.db, resource, period ?? periodOf());
    });

    app.get(`${prefix}/audit`, async (req) => {
      const resource = resourceOf(req);
      check(req, "audit:read", resource, "audit.read");
      return listMachineAudit(app.db, { resource, ...parseBody(auditQuery, req.query) });
    });
  }

  // ——— Exact identity verification (opt-in account or instance keys) ———

  app.post<{ Params: { accountId: string } }>(
    IDENTITY_CHECK_PATH,
    {
      bodyLimit: 8192,
      // Suppress raw request URLs and parser or database errors that can carry caller input.
      logLevel: "silent",
      errorHandler(error, req, reply) {
        if (error instanceof HttpError) throw error;
        if (error.statusCode && error.statusCode < 500) {
          return reply.code(error.statusCode).send({ error: "request_error", message: withLocale(requestLocale(req), () => t("error.invalidInput")) });
        }
        app.log.error("Machine identity check failed.");
        return reply.code(500).send({ error: "internal", message: withLocale(requestLocale(req), () => t("error.internal")) });
      },
    },
    async (req) => {
      const ctx = req.machine!;
      const resource = { kind: "account", id: req.params.accountId } as const;
      if (!scopeReaches({ kind: ctx.key.scopeKind, id: ctx.key.scopeId }, resource)) throw notFound();
      ctx.action = "accounts:identity-check";
      if (!ctx.key.actions.includes(ctx.action)) throw new HttpError(403, "machine_action_not_allowed", t("error.tokenNotAllowed"));

      const parsed = identityCheckInput.safeParse(req.body);
      if (!parsed.success || Object.keys(req.query as object).length) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
      if (!matchesAccountIdentity(app, resource.id, parsed.data)) throw notFound();

      ctx.resource = resource;
      ctx.event = "account.identity_checked";
      return { matched: true };
    },
  );

  // ——— Account administration (instance keys) ———

  const instance: MachineResource = { kind: "instance" };
  const checkAccountWrite = (req: FastifyRequest, tx: DbLike, event: string, withIdentity = false) => {
    const key = requestKey(req, tx);
    if (!key || key.id !== req.machine!.key.id) throw new HttpError(401, "machine_key_invalid", t("error.badToken"));
    req.machine!.key = key;
    // Checked first, so that the activity line of a write that went through names "accounts:write" as always.
    if (withIdentity) authorize(tx, req, "accounts:identity-confirm", instance, event);
    authorize(tx, req, "accounts:write", instance, event);
  };

  const requireCreationKey = (req: FastifyRequest) => {
    const reference = idempotencyKeyOf(req);
    if (!reference) throw new HttpError(428, "idempotency_key_required", t("error.creationKey"));
    return reference;
  };

  const requirePasswordRecovery = () => {
    if (!app.mailer.enabled()) throw new HttpError(409, "mail_unavailable", t("mail.notConfigured"));
    if (!passwordAllowed(app, "member")) throw new HttpError(409, "sso_only", ssoOnlyMessage());
  };

  const createAccount = (staged?: true) => async (req: FastifyRequest, reply: FastifyReply) => {
    const event = staged ? "account.staged" : "account.created";
    check(req, "accounts:write", instance, event);
    if (staged) requireCreationKey(req);
    const parsed = createAccountInput.safeParse(req.body);
    // Unknown keys can contain caller-supplied values. Return a fixed error without echoing them.
    if (!parsed.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
    const { name, email, locale = "en", identity, emailConfirmed = false } = parsed.data;
    const identityDetails = identity && { identity: true, emailConfirmed };
    try {
      // Discard the random initial password. The owner chooses their own via the ordinary e-mailed reset.
      const passwordHash = await hashPassword(newToken());
      return runWrite(
        app.db,
        req,
        reply,
        (tx) => {
          if (findUserByEmail(tx, email, { includeUnverified: true })) throw new HttpError(409, "email_taken", t("error.emailUsed"));
          const pending = tx
            .select({ id: invitations.id })
            .from(invitations)
            .where(and(openInvitation(), sql`lower(${invitations.email}) = ${email}`))
            .get();
          if (pending) throw new HttpError(409, "invitation_pending", t("error.invalidInput"));
          // Someone with a confirmed identity signs in at the provider and needs neither e-mail nor a password.
          if (identity) requireNewIdentity(app, tx, identity);
          else requirePasswordRecovery();
          const user = insertUser(tx, { name, email, locale, passwordHash, role: "member", emailVerified: emailConfirmed, staged });
          if (identity) tx.insert(ssoIdentities).values({ userId: user.id, issuer: identity.issuer, subject: identity.subject }).run();
          audit(
            tx,
            req,
            {
              action: "account.created",
              actor: null,
              target: { type: "user", id: user.id },
              details: { role: user.role, ...(staged && { staged }), ...identityDetails, ...machineActor(req) },
            },
            { atomic: true },
          );
          return {
            status: 201,
            body: {
              account: { id: user.id, role: user.role, disabled: user.disabled, createdAt: user.createdAt.toISOString() },
              activation: staged ? "pending" : identity ? "sso" : "password_reset",
            },
            target: { type: "account", id: user.id },
            details: { role: user.role, ...identityDetails },
          };
        },
        (tx) => checkAccountWrite(req, tx, event, !!identity),
      );
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // Database errors can include the values bound to a failed INSERT.
      req.log.error("Machine account creation failed");
      throw new HttpError(500, "internal", t("error.internal"));
    }
  };
  app.post("/accounts", createAccount());
  app.post("/accounts/staged", createAccount(true));

  app.post<{ Params: { accountId: string } }>("/accounts/:accountId/activate", async (req, reply) => {
    const event = "account.activated";
    check(req, "accounts:write", instance, event);
    requireCreationKey(req);
    const parsed = activateAccountInput.safeParse(req.body);
    if (!parsed.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
    const { policyRevision, identity } = parsed.data;
    const { accountId } = req.params;
    req.machine!.target = { type: "account", id: accountId };
    const unavailable = () => new HttpError(409, "account_activation_unavailable", t("error.invalidInput"));

    return runWrite(
      app.db,
      req,
      reply,
      (tx) => {
        const account = findAccount(tx, accountId);
        if (account.provisioningState !== "staged") throw unavailable();
        // An identity is only turned on by a request that names it, client included, while its provider is the one set.
        const bound = tx.select().from(ssoIdentities).where(eq(ssoIdentities.userId, accountId)).get();
        if (bound?.issuer !== identity?.issuer || bound?.subject !== identity?.subject) {
          throw new HttpError(409, "account_identity_mismatch", t("error.invalidInput"));
        }
        if (identity) requireCurrentProvider(app, identity);
        else requirePasswordRecovery();
        tx.update(users).set({ disabled: false, provisioningState: "activated" }).where(eq(users.id, accountId)).run();
        audit(
          tx,
          req,
          {
            action: "user.enabled",
            actor: null,
            target: { type: "user", id: accountId },
            details: { policyRevision, ...(identity && { identity: true }), ...machineActor(req) },
          },
          { atomic: true },
        );
        return {
          status: 200,
          body: { account: { id: accountId, disabled: false }, activation: identity ? "sso" : "password_reset", policyRevision },
          target: req.machine!.target,
          details: { policyRevision, ...(identity && { identity: true }) },
        };
      },
      (tx) => {
        // Check the live account and policy before consulting any activation receipt.
        checkAccountWrite(req, tx, event, !!identity);
        const account = findAccount(tx, accountId);
        const pending = account.provisioningState === "staged" && account.disabled;
        const activated = account.provisioningState === "activated" && !account.disabled;
        if (account.role !== "member" || (!pending && !activated)) throw unavailable();
        const { revision } = readPolicy(tx, { kind: "account", id: accountId });
        if (revision === 0) throw new HttpError(409, "account_policy_required", t("error.invalidInput"));
        if (revision !== policyRevision) {
          throw new HttpError(412, "policy_revision_conflict", policyMessage("policy_revision_conflict"), { revision });
        }
      },
    );
  });

  app.get("/accounts", async (req) => {
    check(req, "accounts:read", instance, "accounts.list");
    const q = parseBody(listQuery, req.query);
    const cursor = q.after ? Buffer.from(q.after, "base64url").toString().split(":") : null;
    const at = cursor ? new Date(Number(cursor[0])) : null;
    const rows = app.db
      .select(personFields)
      .from(users)
      .where(at && cursor?.[1] ? or(gt(users.createdAt, at), and(eq(users.createdAt, at), gt(users.id, cursor[1]))) : undefined)
      .orderBy(asc(users.createdAt), asc(users.id))
      .limit(q.limit + 1)
      .all();
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      accounts: page.map(toAccount),
      next: rows.length > q.limit && last ? Buffer.from(`${last.createdAt.getTime()}:${last.id}`).toString("base64url") : null,
    };
  });

  app.get("/accounts/invitations", async (req) => {
    check(req, "accounts:read", instance, "account_invitations.list");
    const rows = app.db
      .select({ id: invitations.id, email: invitations.email, role: invitations.role, expiresAt: invitations.expiresAt, createdAt: invitations.createdAt })
      .from(invitations)
      .where(and(openInvitation(), sql`${invitations.pageId} IS NULL`))
      .orderBy(asc(invitations.createdAt))
      .all();
    return { invitations: rows.map((r) => ({ ...r, status: "pending", expiresAt: r.expiresAt.toISOString(), createdAt: r.createdAt.toISOString() })) };
  });

  // An invitation by e-mail, accepted by the person with the password they choose: no password or invitation link is
  // ever sent through or returned by the machine API.
  app.post("/accounts/invitations", async (req, reply) => {
    const ctx = check(req, "accounts:write", instance, "account.invited");
    const input = parseBody(inviteAccountInput, req.body);
    if (!app.mailer.enabled()) throw new HttpError(409, "mail_unavailable", t("error.invalidInput"));
    const emailToken = newToken();
    let invitationId = "";
    const issuer = app.db.select({ name: users.name, locale: users.locale }).from(users).where(eq(users.id, ctx.key.createdBy)).get()!;
    runWrite(app.db, req, reply, (tx) => {
      if (
        tx
          .select({ id: users.id })
          .from(users)
          .where(sql`lower(${users.email}) = ${input.email}`)
          .get()
      ) {
        throw new HttpError(409, "email_taken", t("error.emailUsed"));
      }
      const row = tx
        .insert(invitations)
        .values({
          id: randomUUID(),
          // The copyable link of the browser's invitations is never shown here: its token is thrown away.
          tokenHash: hashToken(newToken()),
          emailTokenHash: hashToken(emailToken),
          email: input.email,
          role: input.role,
          createdBy: ctx.key.createdBy,
          expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
        })
        .returning()
        .get();
      invitationId = row.id;
      audit(
        tx,
        req,
        {
          action: "user.invited",
          actor: null,
          target: { type: "invitation", id: row.id, label: input.email },
          details: { role: input.role, ...machineActor(req) },
        },
        { atomic: true },
      );
      return {
        status: 201,
        body: { id: row.id, status: "pending", email: row.email, role: row.role, expiresAt: row.expiresAt.toISOString() },
        target: { type: "invitation", id: row.id },
        details: { role: row.role },
      };
    });
    // Only a first request sends the e-mail; a replay answers with what was stored.
    if (invitationId && !req.machine!.replayed) {
      const locale = issuer.locale as Locale;
      await app.mailer
        .send({
          to: input.email,
          subject: tIn(locale, "mail.inviteSubject", { name: issuer.name }),
          text: tIn(locale, "mail.inviteBody", { name: issuer.name }),
          action: { label: tIn(locale, "mail.inviteAction"), url: `${app.config.appUrl}/invite/${emailToken}` },
          footer: tIn(locale, "mail.inviteFooter"),
        })
        .catch(() => req.log.warn("Couldn't send an invitation e-mail"));
    }
    return reply;
  });

  app.delete<{ Params: { invitationId: string } }>("/accounts/invitations/:invitationId", async (req, reply) => {
    check(req, "accounts:write", instance, "account_invitation.revoked");
    return runWrite(app.db, req, reply, (tx) => {
      const gone = tx
        .delete(invitations)
        .where(and(eq(invitations.id, req.params.invitationId), openInvitation(), sql`${invitations.pageId} IS NULL`))
        .returning()
        .get();
      if (!gone) throw notFound();
      audit(
        tx,
        req,
        { action: "user.invitation_revoked", actor: null, target: { type: "invitation", id: gone.id, label: gone.email }, details: machineActor(req) },
        { atomic: true },
      );
      return { status: 204, target: { type: "invitation", id: gone.id } };
    });
  });

  app.get<{ Params: { accountId: string } }>("/accounts/:accountId", async (req) => {
    check(req, "accounts:read", instance, "account.read");
    req.machine!.target = { type: "account", id: req.params.accountId };
    return { account: toAccount(findAccount(app.db, req.params.accountId)) };
  });

  /**
   * Disabling signs the account out everywhere (sessions, iPad sessions, tokens stop working); restoring lets it sign
   * in again. Administrators are out of reach: a machine key never locks out the people who manage the instance.
   */
  const setDisabled = (disabled: boolean) => async (req: FastifyRequest<{ Params: { accountId: string } }>, reply: FastifyReply) => {
    check(req, "accounts:write", instance, disabled ? "account.disabled" : "account.restored");
    let changed = false;
    runWrite(app.db, req, reply, (tx) => {
      const account = findAccount(tx, req.params.accountId);
      if (account.role === "admin") throw new HttpError(403, "machine_admin_protected", t("error.forbidden"));
      const provisioningState = administrativeProvisioningState(account, disabled);
      let waiting: { waitingTeamIds?: string[] } = {};
      changed = account.disabled !== disabled || account.provisioningState !== provisioningState;
      if (changed) {
        if (disabled) deleteUserSessions(tx, account.id, req, "account_disabled");
        tx.update(users).set({ disabled, provisioningState }).where(eq(users.id, account.id)).run();
        // The account is back in any case. In a team that filled up meanwhile, the membership waits for a place.
        const waitingTeamIds = disabled ? [] : teamsWaitedFor(tx, account.id);
        if (waitingTeamIds.length) waiting = { waitingTeamIds };
        audit(
          tx,
          req,
          {
            action: disabled ? "user.disabled" : "user.enabled",
            actor: null,
            target: { type: "user", id: account.id, label: `${account.name} <${account.email}>` },
            details: { ...machineActor(req), ...waiting },
          },
          { atomic: true },
        );
      }
      return {
        status: 200,
        body: { account: toAccount({ ...account, disabled }), ...waiting },
        target: { type: "account", id: account.id },
        details: { changed, ...waiting },
      };
    });
    // Live editing only checks access when a connection opens: a disabled account's open sessions are dropped now.
    if (changed && disabled) app.collab.revalidateAll();
    return reply;
  };
  app.post("/accounts/:accountId/disable", setDisabled(true));
  app.post("/accounts/:accountId/restore", setDisabled(false));

  // ——— Teams ———

  type TeamRequest = FastifyRequest<{ Params: { teamId: string } }>;
  const teamResource = (req: TeamRequest) => ({ kind: "team" as const, id: req.params.teamId });
  type TeamAction = "members:read" | "members:match" | "members:write" | "groups:read" | "groups:write" | "policy:write" | "team-keys:write";
  const recheckTeam = (tx: DbLike, req: TeamRequest, action: TeamAction, event: string) => {
    const key = requestKey(req, tx);
    if (!key || key.id !== req.machine!.key.id) throw new HttpError(401, "machine_key_invalid", t("error.badToken"));
    req.machine!.key = key;
    // Groups, approvals and matching are for the exact team's own key.
    if (action !== "members:read" && action !== "members:write" && action !== "team-keys:write" && key.scopeKind !== "team") throw notFound();
    // Matching adds to what reading members shows, so it never stands in for it.
    if (action === "members:match") authorize(tx, req, "members:read", teamResource(req), event);
    authorize(tx, req, action, teamResource(req), event);
  };

  const readTeam = (req: TeamRequest, reply: FastifyReply, event: string, read: (tx: DbLike, now: Date) => unknown, action: TeamAction = "members:read") =>
    app.db.transaction(
      (tx) => {
        recheckTeam(tx, req, action, event);
        const { teamId } = req.params;
        const now = new Date();
        expireTeamInvitations(tx, eq(teamInvitations.teamId, teamId), now);
        expireMemberRequests(tx, teamId, now);
        const body = read(tx, now);
        reply.header("etag", teamRevisionTag(tx, teamId));
        return body;
      },
      { behavior: "immediate" },
    );

  const writeTeam = (
    req: TeamRequest,
    reply: FastifyReply,
    write: (tx: DbLike, now: Date, waitingFor?: string) => WriteResult,
    action: TeamAction = "members:write",
  ) => {
    const { teamId } = req.params;
    const event = req.machine!.event;
    const expected = teamIfMatch(req);
    return runWrite(
      app.db,
      req,
      reply,
      (tx, waitingFor) => {
        const now = new Date();
        expireTeamInvitations(tx, eq(teamInvitations.teamId, teamId), now);
        expireMemberRequests(tx, teamId, now);
        checkTeamRevision(tx, teamId, expected);
        return { ...write(tx, now, waitingFor), etag: teamRevisionTag(tx, teamId) };
      },
      (tx) => recheckTeam(tx, req, action, event),
    );
  };

  app.post("/teams", async (req, reply) => {
    check(req, "teams:write", instance, "team.created");
    const input = parseBody(createTeamInput, req.body);
    return runWrite(app.db, req, reply, (tx) => {
      const team = tx.insert(teams).values({ id: randomUUID(), name: input.name }).returning().get();
      tx.insert(machineTeams)
        .values({ teamId: team.id, writerId: machineWriterId(tx, req.machine!.key) })
        .run();
      if (input.ownerId) {
        const owner = memberCandidate(tx, input.ownerId);
        tx.insert(teamMembers).values({ teamId: team.id, userId: owner.id, role: "owner" }).run();
      }
      return {
        status: 201,
        body: { team: { id: team.id, name: team.name, createdAt: team.createdAt.toISOString() } },
        etag: teamRevisionTag(tx, team.id),
        target: { type: "team", id: team.id },
        details: { owner: input.ownerId ?? null },
      };
    });
  });

  // Keys of one team, made by the integration that created it (docs/API.md › Keys for a team you created).
  const teamKeyPath = "/teams/:teamId/keys";
  type TeamKeyRequest = FastifyRequest<{ Params: { teamId: string; keyId: string } }>;

  /** Somebody else's team is "not found", like one that doesn't exist. */
  const recheckTeamKeys = (tx: DbLike, req: TeamRequest, event: string) => {
    recheckTeam(tx, req, "team-keys:write", event);
    if (!createdTeam(tx, req.machine!.key, req.params.teamId)) throw notFound();
  };
  const madeKey = (tx: DbLike, req: TeamKeyRequest) => {
    const key = madeTeamKeys(tx, req.params.teamId).find(({ id }) => id === req.params.keyId);
    if (!key) throw notFound();
    return key;
  };
  const auditMadeKey = (tx: DbLike, req: FastifyRequest, key: MachineKeyRow, change: string, details: Record<string, unknown>) =>
    audit(
      tx,
      req,
      { action: "settings.changed", actor: null, target: settingsTarget(key.id, key.name), details: { change, ...details, ...machineActor(req) } },
      { atomic: true },
    );
  /** The answer to a new key. A repeat of the request gets it too, but with `secret: null`: the secret is never stored. */
  const newKeyResult = (tx: DbLike, { row, secret }: { row: MachineKeyRow; secret: string }, details: Record<string, unknown> = {}): WriteResult => {
    if (madeTeamKeys(tx, row.scopeId!).length > MAX_MADE_KEYS_PER_TEAM) {
      throw new HttpError(409, "team_key_limit", t("error.teamKeyLimit", { count: MAX_MADE_KEYS_PER_TEAM }));
    }
    return {
      status: 201,
      body: { key: toKeyInfo(row), secret: null },
      once: { secret },
      target: { type: "key", id: row.id },
      details: { ...details, actions: row.actions, expiresAt: row.expiresAt?.toISOString() ?? null },
    };
  };

  app.get<{ Params: { teamId: string } }>(teamKeyPath, async (req) =>
    app.db.transaction((tx) => {
      recheckTeamKeys(tx, req, "team_keys.list");
      return { keys: madeTeamKeys(tx, req.params.teamId).map((key) => toKeyInfo(key)) };
    }),
  );

  app.post<{ Params: { teamId: string } }>(teamKeyPath, async (req, reply) => {
    const guard = (tx: DbLike) => recheckTeamKeys(tx, req, "team_key.issued");
    guard(app.db);
    requireCreationKey(req);
    const input = parseBody(makeTeamKeyInput, req.body);
    const write = (tx: DbLike) => {
      const { key } = req.machine!;
      const made = issueMachineKey(tx, key.createdBy, { ...input, scope: { kind: "team", id: req.params.teamId } }, new Date(), key.id);
      auditMadeKey(tx, req, made.row, "machine_key_issued", { scope: "team", scopeId: made.row.scopeId, actions: made.row.actions });
      return newKeyResult(tx, made);
    };
    return runWrite(app.db, req, reply, write, guard);
  });

  app.post(`${teamKeyPath}/:keyId/rotate`, async (req: TeamKeyRequest, reply) => {
    const guard = (tx: DbLike) => recheckTeamKeys(tx, req, "team_key.rotated");
    guard(app.db);
    requireCreationKey(req);
    const input = parseBody(rotateMachineKeyInput, req.body ?? {});
    const write = (tx: DbLike) => {
      const old = madeKey(tx, req);
      const made = rotateMachineKey(tx, req.machine!.key.createdBy, old.id, input);
      if (!made) throw notFound();
      const details = { previousKeyId: old.id, overlapMinutes: input.overlapMinutes };
      auditMadeKey(tx, req, made.row, "machine_key_rotated", details);
      return newKeyResult(tx, made, details);
    };
    return runWrite(app.db, req, reply, write, guard);
  });

  app.delete(`${teamKeyPath}/:keyId`, async (req: TeamKeyRequest, reply) => {
    const guard = (tx: DbLike) => recheckTeamKeys(tx, req, "team_key.revoked");
    guard(app.db);
    const write = (tx: DbLike): WriteResult => {
      const key = madeKey(tx, req);
      revokeMachineKey(tx, key.id, req.machine!.key.createdBy);
      auditMadeKey(tx, req, key, "machine_key_revoked", {});
      return { status: 204, target: { type: "key", id: key.id } };
    };
    return runWrite(app.db, req, reply, write, guard);
  });

  // Storage set aside for members out of the team's own limit. The same authority as that limit changes it.
  const allocationPath = "/teams/:teamId/storage-allocations";
  app.get<{ Params: { teamId: string } }>(allocationPath, async (req, reply) => {
    check(req, "policy:read", teamResource(req), "storage_allocations.read");
    const current = readStorageAllocations(app.db, req.params.teamId);
    reply.header("etag", revisionTag(current.revision));
    return current;
  });

  app.patch<{ Params: { teamId: string } }>(allocationPath, async (req, reply) => {
    const { teamId } = req.params;
    check(req, "policy:write", teamResource(req), "storage_allocations.updated");
    const fromRevision = ifMatchRevision(req);
    return runWrite(app.db, req, reply, (tx) => {
      const { reason, ...updated } = patchStorageAllocations(tx, teamId, fromRevision, req.body);
      const { allocations } = req.body as { allocations: Record<string, number | null> };
      return {
        status: 200,
        body: updated,
        etag: revisionTag(updated.revision),
        target: { type: "team", id: teamId },
        details: {
          fromRevision,
          toRevision: updated.revision,
          changed: Object.keys(allocations).length,
          allocations: Object.entries(allocations).map(([accountId, bytes]) => `${accountId}=${bytes ?? "none"}`),
          ...(reason !== undefined && { reason }),
        },
      };
    });
  });

  app.get<{ Params: { teamId: string } }>("/teams/:teamId/storage-usage", async (req) => {
    check(req, "usage:read", teamResource(req), "storage_usage.read");
    return teamStorageReport(app.db, req.params.teamId);
  });

  // Group automation needs an exact team key. It neither edits account state nor bypasses content sharing.
  const teamGroupPath = "/teams/:teamId/groups";
  type TeamGroupParams = { teamId: string; groupId: string };

  app.get<{ Params: { teamId: string } }>(teamGroupPath, { exposeHeadRoute: false }, async (req, reply) =>
    app.db.transaction((tx) => {
      recheckTeam(tx, req, "groups:read", "groups.list");
      reply.header("etag", teamRevisionTag(tx, req.params.teamId));
      return listTeamGroups(tx, req.params.teamId);
    }),
  );

  function writeGroup(req: TeamRequest, reply: FastifyReply, event: string, change: (tx: DbLike) => TeamGroupResult) {
    const { teamId } = req.params;
    recheckTeam(app.db, req, "groups:write", event);
    const expected = teamIfMatch(req);
    if (!expected) throw new HttpError(428, "precondition_required", t("error.invalidInput"));
    let revoked: string[] | undefined;
    const response = runWrite(
      app.db,
      req,
      reply,
      (tx) => {
        checkTeamRevision(tx, teamId, expected);
        const result = change(tx);
        revoked = result.revoked;
        return {
          status: result.status,
          body: result.body,
          etag: teamRevisionTag(tx, teamId),
          event: result.change ?? "group.unchanged",
          target: { type: "group", id: result.groupId },
          ...(result.memberId && { details: { memberId: result.memberId } }),
        };
      },
      (tx) => recheckTeam(tx, req, "groups:write", event),
    );
    for (const userId of revoked ?? []) app.collab.revalidateUser(userId);
    return response;
  }

  app.post<{ Params: { teamId: string } }>(teamGroupPath, async (req, reply) =>
    writeGroup(req, reply, "group.created", (tx) => createTeamGroup(tx, req.params.teamId, parseBody(teamGroupNameInput, req.body).name)),
  );
  app.patch<{ Params: TeamGroupParams }>(`${teamGroupPath}/:groupId`, async (req, reply) =>
    writeGroup(req, reply, "group.renamed", (tx) => renameTeamGroup(tx, req.params.teamId, req.params.groupId, parseBody(teamGroupNameInput, req.body).name)),
  );
  app.delete<{ Params: TeamGroupParams }>(`${teamGroupPath}/:groupId`, async (req, reply) =>
    writeGroup(req, reply, "group.deleted", (tx) => deleteTeamGroup(tx, req.params.teamId, req.params.groupId)),
  );
  for (const method of ["PUT", "DELETE"] as const) {
    app.route<{ Params: TeamGroupParams & { accountId: string } }>({
      method,
      url: `${teamGroupPath}/:groupId/members/:accountId`,
      handler: async (req, reply) => writeGroup(req, reply, method === "PUT" ? "group.member_added" : "group.member_removed", (tx) =>
        setTeamGroupMember(tx, req.params.teamId, req.params.groupId, req.params.accountId, method === "PUT")),
    });
  }

  app.get<{ Params: { teamId: string }; Querystring: { view?: string } }>("/teams/:teamId/members", async (req, reply) => {
    return readTeam(req, reply, "members.list", (tx) => readTeamMembers(tx, req.params.teamId, req.query.view === "reconciliation"));
  });

  // The team's member limit, how much of it is used and who waits for a place. The same revision as the roster. Which of
  // those requests are the same account's is told only when asked for, and only to the team's own key with `members:match`.
  app.get<{ Params: { teamId: string }; Querystring: { view?: string } }>("/teams/:teamId/member-capacity", async (req, reply) => {
    if (req.query.view === "overlaps") {
      return readTeam(req, reply, "member_capacity.overlaps_read", (tx, now) => memberCapacity(tx, req.params.teamId, now, true), "members:match");
    }
    return readTeam(req, reply, "member_capacity.read", (tx, now) => memberCapacity(tx, req.params.teamId, now));
  });

  // Approvals of waiting requests, in teams whose policy asks for them (docs/API.md › Approval of new members).
  const approvalPath = "/teams/:teamId/member-approvals";
  type ApprovalRequest = FastifyRequest<{ Params: { teamId: string; approvalId: string } }>;
  app.get<{ Params: { teamId: string } }>(approvalPath, async (req, reply) => {
    return readTeam(req, reply, "member_approvals.list", (tx, now) => memberApprovals(tx, req.params.teamId, now));
  });
  app.get(`${approvalPath}/:approvalId`, async (req: ApprovalRequest, reply) => {
    const { teamId, approvalId } = req.params;
    return readTeam(req, reply, "member_approval.read", (tx, now) => ({ approval: toApproval(readApproval(tx, teamId, approvalId, now)) }));
  });

  // The authority is the one that sets the policy, so adding members doesn't include it.
  const requireApprover = (req: TeamRequest, event: string) => {
    recheckTeam(app.db, req, "policy:write", event);
    if (!teamIfMatch(req)) throw new HttpError(428, "precondition_required", t("error.invalidInput"));
  };

  /** Approves one waiting request. This makes nobody active: the member routes or the invited person do. */
  app.post<{ Params: { teamId: string } }>(approvalPath, async (req, reply) => {
    requireApprover(req, "member.approved");
    const reference = requireCreationKey(req);
    const input = parseBody(approveMemberInput, req.body);
    const write = (tx: DbLike, now: Date): WriteResult => {
      const writerId = machineWriterId(tx, req.machine!.key);
      const approval = approveRequest(tx, req.params.teamId, { writerId, reference, input }, now);
      const { id, kind, waitingId, role, invitationId, accountId, expiresAt } = approval;
      return {
        status: 201,
        body: { approval: toApproval(approval) },
        target: invitationId ? { type: "team_invitation", id: invitationId } : { type: "account", id: accountId },
        details: { approvalId: id, kind, waitingId, role, expiresAt: expiresAt.toISOString() },
      };
    };
    return writeTeam(req, reply, write, "policy:write");
  });

  /**
   * What became of an approval whose answer never arrived, for the key that gave it. It is a POST so that the reference and
   * the IDs stay out of URLs and logs, and gives nobody's identity: only the approval's ID, its times and the episode.
   */
  app.post<{ Params: { teamId: string } }>(`${approvalPath}/evidence`, async (req, reply) => {
    const read = (tx: DbLike, now: Date) => {
      const { reference, ...input } = parseBody(approvalEvidenceInput, req.body);
      const writerId = machineWriterId(tx, req.machine!.key);
      return { evidence: approvalEvidence(tx, req.params.teamId, { writerId, reference, input }, now) };
    };
    return readTeam(req, reply, "member_approval.evidence_read", read, "policy:write");
  });

  app.delete(`${approvalPath}/:approvalId`, async (req: ApprovalRequest, reply) => {
    const { teamId, approvalId } = req.params;
    requireApprover(req, "member.approval_revoked");
    const write = (tx: DbLike, now: Date): WriteResult => {
      const { accountId, invitationId, waitingId } = revokeApproval(tx, teamId, approvalId, now);
      const target = invitationId ? { type: "team_invitation", id: invitationId } : { type: "account", id: accountId };
      return { status: 204, target, details: { approvalId, waitingId } };
    };
    return writeTeam(req, reply, write, "policy:write");
  });

  type MemberRequest = FastifyRequest<{ Params: { teamId: string; accountId: string } }>;
  const memberPath = "/teams/:teamId/members/:accountId";
  const memberRow = (teamId: string, accountId: string) => and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, accountId));
  const toMember = ({ id, name, email }: Person, role: WaitingEntry["role"]) => ({ member: { accountId: id, name, email, role } });
  /** Adds someone new. Their open invitation, if any, ends with it, and the details for the activity log tell what it offered. */
  function join(tx: DbLike, req: FastifyRequest, teamId: string, { id: userId }: Person, role: "admin" | "member", now: Date) {
    const user = tx.select().from(users).where(eq(users.id, userId)).get()!;
    const member = { teamId, userId, role };
    const ended = hasVerifiedMailbox(tx, user) ? endMemberInvitation(tx, req, { ...member, email: user.email }, now, machineActor(req)) : undefined;
    tx.insert(teamMembers).values(member).run();
    return ended && { closedInvitationId: ended.id, offeredRole: ended.role };
  }
  /** Live editing and sync only learn about changed access when told. */
  const accessChanged = (accountId: string) => {
    app.collab.revalidateUser(accountId);
    app.liveEvents.accessChanged(accountId);
  };

  /**
   * Adds someone with an account here, or changes their role. Owners are set when a team is made, never here. In a full
   * team, or one that approves new members, a new member isn't added: the request is kept and refused, and asking again
   * adds them once there is a place or an approval.
   */
  app.put(memberPath, async (req: MemberRequest, reply) => {
    const { teamId, accountId } = req.params;
    check(req, "members:write", { kind: "team", id: teamId }, "member.set");
    const { role } = parseBody(memberInput, req.body);
    let returned = false;
    const response = writeTeam(req, reply, (tx, now, waitingFor) => {
      const current = tx.select().from(teamMembers).where(memberRow(teamId, accountId)).get();
      const waitingId = current ? current.waitingId : memberRequest(tx, teamId, accountId, now)?.id;
      // A retry of a request that was withdrawn, replaced or already granted must not add anyone.
      if (waitingFor && waitingFor !== waitingId) throw new HttpError(409, "team_request_ended", t("policy.teamRequestEnded"));
      const person = memberCandidate(tx, accountId);
      if (current?.role === "owner") throw new HttpError(409, "team_owner_protected", t("error.lastOwner"));
      const target = { type: "account", id: accountId };
      // Whoever is active already only changes role.
      const { refused, approval }: Admission = current?.waitingId === null ? {} : admission(tx, teamId, { accountId, role, waitingId }, now);
      const details = { role, from: current?.role ?? null, ...(waitingId && { waitingId }), ...(approval && { approvalId: approval.id }) };

      if (refused) {
        const kept = current ? keepWaitingMember(tx, current, role) : keepMemberRequest(tx, teamId, accountId, role, now);
        const { statusCode, code, message, data } = joinRefused(refused, { waiting: kept.entry });
        return {
          status: statusCode,
          body: { ...data, error: code, message },
          waitingFor: kept.entry.id,
          target,
          details: { ...details, waitingId: kept.entry.id },
          event: kept.changed ? "member.waiting" : "request.refused",
        };
      }
      if (current?.waitingId) returnWaitingMember(tx, teamId, accountId, role);
      else if (current) tx.update(teamMembers).set({ role }).where(memberRow(teamId, accountId)).run();
      const closed = current ? undefined : join(tx, req, teamId, person, role, now);
      if (approval) recordActivation(tx, approval, now);
      returned = !!current?.waitingId;
      const event = returned ? "member.activated" : current ? "member.role_changed" : "member.added";
      return { status: current ? 200 : 201, body: toMember(person, role), target, details: { ...details, ...closed }, event };
    });
    if (returned) accessChanged(accountId);
    return response;
  });

  /** Another role is another request, so an approval of the previous one no longer applies. */
  function keepWaitingMember(tx: DbLike, current: typeof teamMembers.$inferSelect, role: "admin" | "member") {
    if (current.role === role) return { entry: membershipEntry(current), changed: false };
    const row = tx
      .update(teamMembers)
      .set({ role, waitingId: randomUUID() })
      .where(memberRow(current.teamId, current.userId))
      .returning()
      .get()!;
    return { entry: membershipEntry(row), changed: true };
  }

  /**
   * Gives a place to exactly the waiting request the caller read: an addition, or an existing member (owners too, who
   * keep their role). An invited person accepts themselves instead, so an invitation's ID is not found here.
   */
  app.post(`${memberPath}/activate`, async (req: MemberRequest, reply) => {
    const { teamId, accountId } = req.params;
    check(req, "members:write", { kind: "team", id: teamId }, "member.activated");
    if (!teamIfMatch(req)) throw new HttpError(428, "precondition_required", t("error.invalidInput"));
    requireCreationKey(req);
    const { waitingId } = parseBody(activateMemberInput, req.body);
    const response = writeTeam(req, reply, (tx, now) => {
      const current = tx.select().from(teamMembers).where(memberRow(teamId, accountId)).get();
      const addition = current ? undefined : memberRequest(tx, teamId, accountId, now);
      if ((current ? current.waitingId : addition?.id) !== waitingId) throw notFound();
      const person = memberCandidate(tx, accountId);
      const { role } = (current ?? addition)!;
      const { refused, approval } = admission(tx, teamId, { accountId, role, waitingId }, now);
      if (refused) throw joinRefused(refused, {});
      if (current) returnWaitingMember(tx, teamId, accountId, role);
      const closed = addition && join(tx, req, teamId, person, addition.role, now);
      if (approval) recordActivation(tx, approval, now);
      return {
        status: 200,
        body: toMember(person, role),
        target: { type: "account", id: accountId },
        details: { role, kind: current ? "membership" : "addition", waitingId, ...(approval && { approvalId: approval.id }), ...closed },
      };
    });
    if (!req.machine!.replayed) accessChanged(accountId);
    return response;
  });

  app.delete(memberPath, async (req: MemberRequest, reply) => {
    const { teamId, accountId } = req.params;
    check(req, "members:write", { kind: "team", id: teamId }, "member.removed");
    const result = writeTeam(req, reply, (tx) => {
      const target = { type: "account", id: accountId };
      const current = tx.select({ role: teamMembers.role }).from(teamMembers).where(memberRow(teamId, accountId)).get();
      if (!current) {
        const withdrawn = withdrawMemberRequest(tx, teamId, accountId);
        if (!withdrawn) throw notFound();
        return { status: 204, target, details: { role: withdrawn.role, waitingId: withdrawn.id }, event: "member.request_withdrawn" };
      }
      if (current.role === "owner") throw new HttpError(409, "team_owner_protected", t("error.lastOwner"));
      revokeTeamAccess(tx, teamId, accountId, findAccount(tx, accountId).email);
      tx.delete(teamMembers).where(memberRow(teamId, accountId)).run();
      return { status: 204, target, details: { role: current.role } };
    });
    if (!req.machine!.replayed) accessChanged(accountId);
    return result;
  });

  app.get<{ Params: { teamId: string } }>("/teams/:teamId/invitations", async (req, reply) => {
    return readTeam(req, reply, "member_invitations.list", (tx, now) => {
      const rows = tx
        .select()
        .from(teamInvitations)
        .where(and(eq(teamInvitations.teamId, req.params.teamId), openTeamInvitation(now)))
        .orderBy(asc(teamInvitations.createdAt), asc(teamInvitations.id))
        .all();
      return {
        invitations: rows.map((r) => ({
          id: r.id, email: r.email, role: r.role, status: r.status, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(),
        })),
      };
    });
  });

  /**
   * Records a pending invitation to the team. The same address invited twice keeps one pending invitation (its role
   * updated). How the invitation reaches the person is up to the team's own flow: no link or secret is returned. Someone
   * known to be a member already can't accept one, so none is made.
   */
  app.post<{ Params: { teamId: string } }>("/teams/:teamId/invitations", async (req, reply) => {
    const { teamId } = req.params;
    check(req, "members:write", { kind: "team", id: teamId }, "member.invited");
    const input = parseBody(inviteMemberInput, req.body);
    return writeTeam(req, reply, (tx, now) => {
      const person = findUserByEmail(tx, input.email);
      if (person && hasVerifiedMailbox(tx, person) && tx.select().from(teamMembers).where(memberRow(teamId, person.id)).get()) {
        throw new HttpError(409, "already_member", t("error.invalidInput"));
      }
      const pending = tx
        .select()
        .from(teamInvitations)
        .where(and(eq(teamInvitations.teamId, teamId), openTeamInvitation(now), addressedTeamInvitation(input.email)))
        .get();
      const row = pending
        ? tx.update(teamInvitations).set({ role: input.role }).where(eq(teamInvitations.id, pending.id)).returning().get()!
        : tx
            .insert(teamInvitations)
            .values({ id: randomUUID(), teamId, email: input.email, role: input.role, createdAt: now, expiresAt: new Date(now.getTime() + INVITATION_TTL_MS) })
            .returning()
            .get();
      return {
        status: pending ? 200 : 201,
        body: { id: row.id, status: row.status, email: row.email, role: row.role, expiresAt: row.expiresAt.toISOString() },
        target: { type: "team_invitation", id: row.id },
        details: { role: row.role },
      };
    });
  });

  app.delete<{ Params: { teamId: string; invitationId: string } }>("/teams/:teamId/invitations/:invitationId", async (req, reply) => {
    const { teamId, invitationId } = req.params;
    check(req, "members:write", { kind: "team", id: teamId }, "member_invitation.revoked");
    return writeTeam(req, reply, (tx, now) => {
      const gone = tx
        .update(teamInvitations)
        .set({ status: "revoked" })
        .where(and(eq(teamInvitations.id, invitationId), eq(teamInvitations.teamId, teamId), openTeamInvitation(now)))
        .returning()
        .get();
      if (!gone) throw notFound();
      return { status: 204, target: { type: "team_invitation", id: gone.id } };
    });
  });
};

/** Someone who can join a team: an active account that isn't a guest. */
function memberCandidate(db: DbLike, accountId: string): Person {
  const person = findAccount(db, accountId);
  if (person.role === "guest") throw new HttpError(409, "guest_not_allowed", t("error.guestNoGroup"));
  if (person.disabled) throw new HttpError(409, "account_disabled", t("error.accountDisabled"));
  return person;
}
