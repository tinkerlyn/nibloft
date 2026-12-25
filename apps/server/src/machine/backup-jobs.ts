import { createHash, randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { and, asc, eq, gt, lte } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { Db, DbLike } from "../db/index.js";
import { machineBackupJobs as jobs } from "../db/backup-job-schema.js";
import { syncInstance, teamMembers } from "../db/schema.js";
import { HttpError } from "../http.js";
import { effectivePolicy } from "../policy.js";
import {
  backupDestinations,
  backupId,
  backupScopeId,
  destinationName,
  type BackupDestinationLookup,
  type BackupScope,
  type MachineBackupSource,
} from "./backup-destinations.js";
import type { MachineAction } from "./actions.js";
import { activeMachineKey, scopeTargetLive, type MachineKeyRow } from "./keys.js";
import { notFound } from "./request.js";

const targetInput = { destination: destinationName, generation: backupId };
export const backupInput = z.discriminatedUnion("operation", [
  z.strictObject({ ...targetInput, operation: z.literal("capture") }),
  z.strictObject({ ...targetInput, operation: z.literal("verify_restore"), captureId: backupId }),
]);
type BackupInput = z.infer<typeof backupInput>;
type Job = typeof jobs.$inferSelect;
type Failure = NonNullable<Job["reason"]>;
type StatusFields = Pick<Job, "id" | "operation" | "captureId" | "state" | "reason" | "createdAt" | "updatedAt">;

const LEASE_MS = 60_000;
const HEARTBEAT_MS = 10_000;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const currentIncarnation = (db: DbLike) => db.select({ value: syncInstance.incarnation }).from(syncInstance).get()!.value;

const backupUnavailable = () => new HttpError(503, "backup_unavailable", t("error.notFound"));
const exactBackupScope = (key: MachineKeyRow, scope: BackupScope) =>
  key.scopeKind === scope.kind && key.scopeId === (scope.kind === "instance" ? null : scope.id);

/**
 * The action that lets this key do this to the backups of this scope: `action` itself with a key of the exact scope, and
 * "scoped-backups:run" with an instance key that was given it, for an account or a team. Null when none does.
 */
export function backupActionFor(key: MachineKeyRow, scope: BackupScope, action: "backup:read" | "backup:run"): MachineAction | null {
  if (exactBackupScope(key, scope)) return action;
  return key.scopeKind === "instance" && scope.kind !== "instance" && key.actions.includes("scoped-backups:run") ? "scoped-backups:run" : null;
}

class BackupBlocked extends Error {
  constructor(readonly reason: Failure) {
    super("Machine backup is blocked");
  }
}

function personalBackupAllowed(db: DbLike, scope: BackupScope): boolean {
  if (scope.kind !== "account") return true;
  if (effectivePolicy(db, scope).features.personalBackups === false) return false;
  const teams = db.select({ id: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, scope.id)).all();
  return teams.every(({ id }) => effectivePolicy(db, { kind: "team", id }).features.personalBackups !== false);
}

function status(job: StatusFields) {
  return {
    id: job.id,
    operation: job.operation,
    state: job.state,
    reason: job.reason,
    captureId: job.operation === "capture" ? (job.state === "succeeded" ? job.id : null) : job.captureId,
    requestedAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    evidence:
      job.state === "succeeded"
        ? { kind: job.operation === "capture" ? "capture_verified" : "isolated_restore_verified", verifiedAt: job.updatedAt.toISOString() }
        : null,
  };
}

export function createMachineBackupJobs(db: Db, log: FastifyBaseLogger, configured: MachineBackupSource) {
  const enabled = typeof configured === "function" || configured.length > 0;
  const current =
    typeof configured === "function"
      ? configured
      : (
          (lookup) => () =>
            lookup
        )(backupDestinations(configured));
  const findDestination = (scope: BackupScope, name: string) => current()(scope, name);
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | undefined;
  let stopped = true;

  const exactScope = (scope: BackupScope) => and(eq(jobs.scopeKind, scope.kind), eq(jobs.scopeId, backupScopeId(scope)));
  const lookup = (sqlDb: DbLike, scope: BackupScope, id: string) =>
    sqlDb
      .select()
      .from(jobs)
      .where(and(exactScope(scope), eq(jobs.id, id)))
      .get();
  const liveLease = (id: string, now: Date) => and(eq(jobs.id, id), eq(jobs.state, "running"), gt(jobs.leaseUntil, now));

  function permission(tx: DbLike, scope: BackupScope, keyId: string, action: "backup:read" | "backup:run") {
    const key = activeMachineKey(tx, keyId);
    const needed = key && backupActionFor(key, scope, action);
    if (!needed || !key.actions.includes(needed)) return null;
    // A key of the exact scope ends with its account or team (activeMachineKey). An instance key doesn't, so ask here.
    const target = { kind: scope.kind, id: scope.kind === "instance" ? null : scope.id };
    return scopeTargetLive(tx, target, [action]) ? key : null;
  }

  function targetAccess(
    tx: DbLike,
    scope: BackupScope,
    key: MachineKeyRow,
    target: NonNullable<ReturnType<BackupDestinationLookup>>,
    operation: BackupInput["operation"],
  ) {
    return personalBackupAllowed(tx, scope) && target.canAccess(tx, { keyId: key.id, issuedBy: key.createdBy, operation }) === true;
  }

  function matchingCapture(tx: DbLike, scope: BackupScope, input: { captureId: string; destination: string; generation: string }, incarnation: string) {
    const capture = lookup(tx, scope, input.captureId);
    if (
      !capture ||
      capture.operation !== "capture" ||
      capture.state !== "succeeded" ||
      capture.verification == null ||
      capture.incarnation !== incarnation ||
      capture.destination !== input.destination ||
      capture.generation !== input.generation
    )
      return null;
    return capture;
  }

  function enqueue(scope: BackupScope, keyId: string, reference: string, input: BackupInput, audit: (tx: DbLike, id: string) => void) {
    // The receipt belongs to the exact resource, so rotating a key preserves retries without transferring dispatch authority.
    const referenceHash = digest(reference);
    const captureId = input.operation === "verify_restore" ? input.captureId : null;
    const requestHash = digest(JSON.stringify([input.operation, input.destination, input.generation, captureId]));
    return db.transaction(
      (tx) => {
        const key = permission(tx, scope, keyId, "backup:run");
        if (!key) throw notFound();
        const prior = tx
          .select({ id: jobs.id, requestHash: jobs.requestHash })
          .from(jobs)
          .where(and(exactScope(scope), eq(jobs.referenceHash, referenceHash)))
          .get();
        if (prior) {
          if (prior.requestHash !== requestHash) throw new HttpError(422, "idempotency_key_reused", t("error.creationKeyReused"));
          return { id: prior.id, replayed: true };
        }

        if (!enabled) throw backupUnavailable();
        const target = findDestination(scope, input.destination);
        if (!target) throw notFound();
        if (!targetAccess(tx, scope, key, target, input.operation)) throw new HttpError(403, "backup_not_allowed", t("error.forbidden"));
        if (target.generation !== input.generation) throw new HttpError(409, "backup_destination_changed", t("error.invalidInput"));
        if (!target.capture || (input.operation === "verify_restore" && !target.verifyRestore)) throw backupUnavailable();
        const incarnation = currentIncarnation(tx);
        if (input.operation === "verify_restore" && !matchingCapture(tx, scope, input, incarnation)) throw notFound();

        const id = randomUUID();
        const now = new Date();
        tx.insert(jobs)
          .values({
            id,
            incarnation,
            scopeKind: scope.kind,
            scopeId: backupScopeId(scope),
            keyId,
            referenceHash,
            requestHash,
            destination: input.destination,
            generation: input.generation,
            operation: input.operation,
            captureId,
            state: "queued",
            createdAt: now,
            updatedAt: now,
          })
          .run();
        audit(tx, id);
        return { id, replayed: false };
      },
      { behavior: "immediate" },
    );
  }

  function authorizeWork(tx: DbLike, job: Job, scope: BackupScope) {
    if (job.incarnation !== currentIncarnation(tx)) throw new BackupBlocked("source_changed");
    const key = permission(tx, scope, job.keyId, "backup:run");
    if (!key) throw new BackupBlocked("authority_changed");
    const target = findDestination(scope, job.destination);
    if (!target?.capture || target.generation !== job.generation || (job.operation === "verify_restore" && !target.verifyRestore)) {
      throw new BackupBlocked("destination_changed");
    }
    if (!targetAccess(tx, scope, key, target, job.operation)) throw new BackupBlocked("authority_changed");
    return target;
  }

  function claim() {
    return db.transaction(
      (tx) => {
        const now = new Date();
        tx.update(jobs)
          .set({ state: "held", reason: "outcome_unknown", updatedAt: now, leaseUntil: null })
          .where(and(eq(jobs.state, "running"), lte(jobs.leaseUntil, now)))
          .run();
        const job = tx.select().from(jobs).where(eq(jobs.state, "queued")).orderBy(asc(jobs.createdAt), asc(jobs.id)).get();
        if (!job) return;
        tx.update(jobs)
          .set({ state: "running", updatedAt: now, leaseUntil: new Date(+now + LEASE_MS) })
          .where(eq(jobs.id, job.id))
          .run();
        return job;
      },
      { behavior: "immediate" },
    );
  }

  async function work() {
    const job = claim();
    if (!job) return;
    const scope: BackupScope = job.scopeKind === "instance" ? { kind: "instance" } : { kind: job.scopeKind, id: job.scopeId };
    let publishing = false;
    const finish = (state: Job["state"], reason: Job["reason"] = null, verification: unknown = null) => {
      const now = new Date();
      db.update(jobs).set({ state, reason, verification, updatedAt: now, leaseUntil: null }).where(liveLease(job.id, now)).run();
    };
    const check = () =>
      db.transaction((tx) => {
        if (!tx.select({ id: jobs.id }).from(jobs).where(liveLease(job.id, new Date())).get()) throw new BackupBlocked("outcome_unknown");
        return authorizeWork(tx, job, scope);
      });
    const heartbeat = setInterval(() => {
      try {
        const now = new Date();
        db.update(jobs)
          .set({ leaseUntil: new Date(+now + LEASE_MS) })
          .where(liveLease(job.id, now))
          .run();
      } catch {
        log.warn("Could not renew the machine backup lease");
      }
    }, HEARTBEAT_MS);
    heartbeat.unref();

    try {
      const target = check();
      if (job.operation === "capture") {
        const verification = await target.capture!({
          captureId: job.id,
          assertAuthorized: check,
          beforePublish() {
            check();
            publishing = true;
          },
        });
        if (!publishing || verification == null) throw new Error("Missing machine backup evidence");
        finish("succeeded", null, verification);
      } else {
        const capture = job.captureId && matchingCapture(db, scope, { ...job, captureId: job.captureId }, job.incarnation);
        if (!capture) throw new BackupBlocked("source_changed");
        await target.verifyRestore!({ captureId: capture.id, assertAuthorized: check, verification: capture.verification });
        finish("succeeded");
      }
    } catch (error) {
      if (publishing || (error instanceof BackupBlocked && error.reason === "outcome_unknown")) finish("held", "outcome_unknown");
      else if (error instanceof BackupBlocked) finish("blocked", error.reason);
      else finish("failed", "execution_failed");
    } finally {
      clearInterval(heartbeat);
    }
  }

  function tick() {
    if (stopped || inFlight) return;
    inFlight = work()
      .catch(() => log.warn("Could not advance machine backup jobs"))
      .finally(() => {
        inFlight = undefined;
      });
  }

  return {
    enqueue,
    read(scope: BackupScope, keyId: string, id: string) {
      return db.transaction((tx) => {
        if (!permission(tx, scope, keyId, "backup:read")) throw notFound();
        const job = lookup(tx, scope, id);
        if (!job) throw notFound();
        return status(job);
      });
    },
    start() {
      if (!enabled) return;
      stopped = false;
      timer = setInterval(tick, 500);
      timer.unref();
      tick();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}

export type MachineBackupJobs = ReturnType<typeof createMachineBackupJobs>;
