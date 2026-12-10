import { randomBytes, randomUUID } from "node:crypto";
import { uptime } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import {
  ENROLLMENT_CHALLENGE_TTL_SECONDS,
  NONCE_WINDOW_SECONDS,
  PUSH_RATE_LIMITS,
  DELIVERY_TTL_SECONDS,
  apnsTargetSchema,
  buildApnsAlert,
  buildApnsEnrollmentChallenge,
  challengeSecretSchema,
  decidePushFeedback,
  decidePushSend,
  deriveCollapseId,
  enrollmentStartSchema,
  rateLimitedResponse,
  relayRejection,
  type ApnsTarget,
  type FeedbackRequest,
  type FeedbackResponse,
  type PendingEnrollment,
  type RateWindow,
  type SenderProof,
  type SendRequest,
  type SendResponse,
} from "@nibloft/mobile-push-contract";
import { ApnsPool, type PoolOptions } from "./apns.js";
import { DeliveryBudgets } from "./budgets.js";
import { Circuit } from "./circuit.js";
import { CLOCK_CHECKPOINT_MS, RelayClock } from "./clock.js";
import { keyedScope, nodePushCrypto, targetScope } from "./crypto.js";
import { DeliveryMetrics, type LogSink, type Outcome } from "./metrics.js";
import { databaseBusy, type Queued, type RelayStore } from "./store.js";
import {
  EnrollmentUnavailable,
  routeKey,
  type AttemptRef,
  type Capability,
  type CapabilityRef,
  type EnrollmentDelivery,
  type Lane,
  type ProviderRequest,
  type ProviderResult,
  type RouteCredentials,
  type RouteSettings,
} from "./types.js";

export type { AttemptRef, Capability, CapabilityRef, EnrollmentDelivery, InvalidToken, RouteCredentials, RouteSettings } from "./types.js";
export { RelayStore } from "./store.js";

const lanes = ["alert", "challenge"] as const;
const AMBIGUOUS_RETRIES = 2;
const PROBE_DELAY_MS = 60_000;
const LIMIT_RETRY_SECONDS = 3600;
const bootAnchor = uptime() * 1000 - performance.now();
const KEY_FAILURES = [
  "BadCertificate",
  "BadCertificateEnvironment",
  "BadEnvironmentKeyIdInToken",
  "Forbidden",
  "InvalidProviderToken",
  "MissingProviderToken",
  "TopicDisallowed",
  "BadTopic",
  "MissingTopic",
  "UnrelatedKeyIdInToken",
  "TooManyProviderTokenUpdates",
] as const;
type BlockReason = (typeof KEY_FAILURES)[number] | "ExpiredProviderToken" | "provider_forbidden";

export type QueueShare = { pendingAlert: number; acceptedAlert: number; challengeRecords: number };
export const defaultQueueShare: Readonly<QueueShare> = { pendingAlert: 600, acceptedAlert: 1500, challengeRecords: 50 };

export type DeliveryLimits = {
  pendingAlert: number;
  acceptedAlert: number;
  challengeRecords: number;
  alertRateRows: number;
  challengeRateRows: number;
  cooldownTargets: number;
  alertStreams: number;
  challengeStreams: number;
};

export const defaultDeliveryLimits: Readonly<DeliveryLimits> = {
  pendingAlert: 2_000,
  acceptedAlert: 6_000,
  challengeRecords: 500,
  alertRateRows: 160_000,
  challengeRateRows: 6_000,
  cooldownTargets: 10_000,
  alertStreams: 16,
  challengeStreams: 2,
};

type DeliveryOptions = {
  store: RelayStore;
  enrollment: EnrollmentDelivery;
  routes: readonly RouteSettings[];
  role?: "worker" | "admission";
  collapseKey: Uint8Array;
  budgetKey: Uint8Array;
  limits?: Partial<DeliveryLimits>;
  share?: Partial<QueueShare>;
  /** Trusted stable grouping. Give every key belonging to one enrolled server the same server ID and limits. */
  serverQuota?: (instance: string) => { serverId: string; share?: Partial<Omit<QueueShare, "challengeRecords">> } | undefined;
  instanceLimits?: (instance: string) => readonly RateWindow[];
  log?: LogSink;
  timeoutMs?: number;
  stopTimeoutMs?: number;
  challengeRenewalReserve?: number;
  pollMs?: number;
  now?: () => number;
  monotonic?: () => number;
  random?: () => number;
  connect?: PoolOptions["connect"];
  circuit?: { failures: number; initialMs: number; maximumMs: number };
};

type RouteState = {
  credentials: RouteSettings;
  circuits: Record<Lane, Circuit>;
  probing?: boolean;
};
type Submission = { result: Promise<ProviderResult>; probe: boolean; routeProbe: boolean };

type ChallengeResponse =
  { status: "queued" | "coalesced" } | ReturnType<typeof rateLimitedResponse> | ReturnType<typeof relayRejection<"enrollment_rejected" | "route_unavailable">>;

export class Delivery {
  private readonly store: RelayStore;
  private readonly enrollment: EnrollmentDelivery;
  private readonly routes = new Map<string, RouteState>();
  private readonly pool?: ApnsPool;
  private readonly budgets: DeliveryBudgets;
  private readonly metrics: DeliveryMetrics;
  private readonly limits: DeliveryLimits;
  private readonly share: QueueShare;
  private readonly challengeRenewalReserve: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly timeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly shutdown = new AbortController();
  private readonly pollMs: number;
  private readonly inflight = new Map<string, Promise<void>>();
  private timer?: NodeJS.Timeout;
  private stopping?: Promise<void>;
  private stopped = false;
  private recording = 0;
  private readonly relayClock: RelayClock;
  private faulted = false;
  private policyFaulted = false;
  private recordingFaulted = false;

  constructor(private readonly options: DeliveryOptions) {
    this.store = options.store;
    this.enrollment = options.enrollment;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.relayClock = new RelayClock(options.monotonic ?? (() => performance.now()));
    this.relayClock.sample(this.now(), this.store.relayTime());
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? this.timeoutMs + 3_000;
    if (!Number.isInteger(this.stopTimeoutMs) || this.stopTimeoutMs < 1 || this.stopTimeoutMs > 2_147_483_647) {
      throw new RangeError("Invalid relay shutdown deadline");
    }
    this.pollMs = options.pollMs ?? 50;
    this.limits = { ...defaultDeliveryLimits, ...options.limits };
    this.share = { ...defaultQueueShare, ...options.share };
    this.challengeRenewalReserve = options.challengeRenewalReserve ?? 0;
    if (!Number.isSafeInteger(this.challengeRenewalReserve) || this.challengeRenewalReserve < 0 || this.challengeRenewalReserve >= this.limits.challengeRecords)
      throw new RangeError("Invalid renewal challenge reserve");
    if (options.collapseKey.length < 32 || options.budgetKey.length < 32) throw new RangeError("Delivery keys must be at least 32 bytes");
    for (const limit of [...Object.values(this.limits), ...Object.values(this.share), this.timeoutMs, this.pollMs]) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid delivery limit");
    }
    const circuit = options.circuit ?? { failures: 3, initialMs: 1_000, maximumMs: 15 * 60_000 };
    for (const credentials of options.routes) {
      this.routes.set(routeKey(credentials), {
        credentials,
        circuits: {
          alert: new Circuit(circuit.failures, circuit.initialMs, circuit.maximumMs),
          challenge: new Circuit(circuit.failures, circuit.initialMs, circuit.maximumMs),
        },
      });
    }
    this.metrics = new DeliveryMetrics(options.routes, options.log ?? (() => {}));
    if (options.role !== "admission") {
      const credentials = options.routes.map((route) => {
        if (!("privateKey" in route)) throw new Error("Missing APNs worker credentials");
        return route as RouteCredentials;
      });
      this.pool = new ApnsPool(credentials, {
        streams: { alert: this.limits.alertStreams, challenge: this.limits.challengeStreams },
        timeoutMs: this.timeoutMs,
        now: this.now,
        monotonic: options.monotonic ?? (() => bootAnchor + performance.now()),
        store: this.store,
        connect: options.connect,
        connectionFailed: (route, lane) => {
          const key = routeKey(route);
          this.routes.get(key)?.circuits[lane].connectFailed(this.relayClock.sample(this.now()));
          this.metrics.record(key, lane, "failure", this.now());
        },
      });
    }
    this.budgets = new DeliveryBudgets(
      this.store,
      options.budgetKey,
      this.limits.alertRateRows,
      this.limits.challengeRateRows,
      options.instanceLimits ?? (() => PUSH_RATE_LIMITS.instance),
    );
  }

  routesServed() {
    return Array.from(this.routes.values(), ({ credentials: { topic, environment } }) => ({ topic, environment }));
  }

  /** Sample deadlines and checkpoint rolling budget time inside the caller's write transaction. */
  controlTime() {
    const wall = this.now();
    const budget = this.purge(wall);
    return { now: this.seconds(wall), budgetNow: this.seconds(budget) };
  }

  wallTime() {
    return this.seconds(this.now());
  }

  retryRoute(route: RouteSettings): boolean {
    const id = routeKey(route);
    if (!this.pool || !this.routes.has(id)) return false;
    this.store.transaction(() => this.store.unblock(id));
    return true;
  }

  submitSend(body: SendRequest, proof: SenderProof): SendResponse {
    return this.store.lockWhenNeeded((lock) => {
      const nowMs = this.now();
      const now = this.seconds(nowMs);
      let capability: Capability | undefined;
      let previous: Queued | undefined;
      const decision = decidePushSend({
        body,
        proof,
        now,
        crypto: nodePushCrypto,
        readCapability: (instance, id) => {
          lock();
          capability = this.enrollment.readCapability(instance, id);
          if (capability?.leaseEnded) this.purge(this.now());
          return capability?.leaseEnded ? { ...capability, expiresAt: Math.min(capability.expiresAt, now) } : capability;
        },
        readAccepted: (instance, installation, key) => {
          previous = this.store.accepted(instance, installation, key);
          return (
            previous && {
              request: { kind: previous.kind!, idempotencyKey: key, expiresAt: previous.expiresAt, capabilityId: previous.reference },
              eventHandle: previous.id,
            }
          );
        },
      });
      const acceptedAt = this.now();
      const wall = this.seconds(acceptedAt);
      if (decision.status !== "accept" && decision.status !== "deduplicated") return relayRejection(decision.status, wall);
      if (capability?.suspended) return rateLimitedResponse(60, wall);
      if (capability!.expiresAt <= wall) return relayRejection("capability_expired", wall);
      if (body.expiresAt <= wall || body.expiresAt > wall + DELIVERY_TTL_SECONDS) return relayRejection("time_out_of_window", wall);
      if (decision.status === "deduplicated") {
        this.note(previous!, "deduplicated", acceptedAt);
        return decision;
      }
      const target = capability?.target;
      if (!target || !apnsTargetSchema.safeParse(target).success || !this.routes.has(routeKey(target))) {
        return rateLimitedResponse(LIMIT_RETRY_SECONDS, wall);
      }
      const relayMs = this.purge(acceptedAt);
      const route = routeKey(target);
      const tokenScope = targetScope(this.options.budgetKey, target);
      const alert = {
        lane: "alert",
        route,
        tokenScope,
        kind: body.kind,
        instanceHandle: proof.instanceHandle,
        installationId: decision.capability.installationId,
      } as const;
      const quota = this.alertQuota(proof.instanceHandle, wall);
      const retryAfter = this.routeWait(route, relayMs, wall) ?? quota.wait ?? this.budgets.alert("admitAlert", alert, this.seconds(relayMs));
      if (retryAfter !== null) {
        this.note(alert, "throttled", acceptedAt);
        return rateLimitedResponse(Math.min(retryAfter, LIMIT_RETRY_SECONDS), wall);
      }
      const eventHandle = randomBytes(24).toString("base64url");
      this.store.add({
        ...alert,
        id: eventHandle,
        idempotencyKey: body.idempotencyKey,
        reference: body.capabilityId,
        acceptedAt: wall,
        expiresAt: body.expiresAt,
        queueUntil: decision.queueUntil,
        readyAt: relayMs,
        quotaGroup: quota.group,
      });
      this.note(alert, "accepted", acceptedAt);
      return { status: "accepted", eventHandle };
    });
  }

  feedback(body: FeedbackRequest, proof: SenderProof): FeedbackResponse {
    return this.store.lockWhenNeeded((lock) => {
      const nowMs = this.now();
      const now = this.seconds(nowMs);
      let wait: number | null = null;
      const decision = decidePushFeedback({
        body,
        proof,
        now,
        crypto: nodePushCrypto,
        readCapability: (instance, id) => {
          lock();
          const relayMs = this.purge(this.now());
          wait = this.budgets.feedback(instance, this.seconds(relayMs));
          if (wait !== null) return undefined;
          const capability = this.enrollment.readCapability(instance, id);
          if (capability?.suspended && capability.state === "active" && !capability.leaseEnded && capability.expiresAt > now) wait = 60;
          return capability?.leaseEnded ? { ...capability, expiresAt: Math.min(capability.expiresAt, now) } : capability;
        },
      });
      if (wait !== null) return rateLimitedResponse(Math.min(wait, LIMIT_RETRY_SECONDS), now);
      return decision === "active" ? { status: decision } : relayRejection(decision, now);
    });
  }

  private routeWait(route: string, relayMs: number, wall: number): number | null {
    const block = this.store.blocked(route);
    if (!block) return null;
    if (block.until > relayMs) return Math.ceil((block.until - relayMs) / 1000);
    // Let one event supply a probe if no surviving alert or challenge can do so.
    return this.store.hasProbeWork(route, wall) ? 1 : null;
  }

  private alertQuota(instance: string, now: number) {
    const server = this.options.serverQuota?.(instance);
    const group = server ? keyedScope(this.options.budgetKey, ["quota", server.serverId]) : undefined;
    const instanceScope = { field: "instanceHandle", key: instance } as const;
    const groupScope = group ? ({ field: "quotaGroup", key: group } as const) : undefined;
    const serverShare = { ...this.share, ...server?.share };
    const limits = [
      { column: "pending", key: "pendingAlert" },
      { column: "records", key: "acceptedAlert" },
    ] as const;
    let wait = 0;
    for (const { column, key } of limits) {
      if (!Number.isSafeInteger(serverShare[key]) || serverShare[key] < 1) throw new RangeError("Invalid server queue share");
      const share = Math.min(serverShare[key], Math.max(1, this.limits[key] - 1));
      wait = Math.max(
        wait,
        this.store.capacity("alert", column, this.limits[key], now) ?? 0,
        this.store.capacity("alert", column, share, now, instanceScope) ?? 0,
      );
      if (groupScope) wait = Math.max(wait, this.store.capacity("alert", column, share, now, groupScope) ?? 0);
    }
    return { wait: wait || null, group };
  }

  /** P02a supplies a proven or source-derived share key and calls this in the authorized start's transaction. */
  enqueueChallenge(attempt: PendingEnrollment, shareKey: string, renewal = false): ChallengeResponse {
    if (!shareKey) throw new RangeError("Missing challenge share key");
    const { start, expiresAt } = attempt;
    if (
      attempt.consumed ||
      !Number.isSafeInteger(expiresAt) ||
      !enrollmentStartSchema.safeParse(start).success ||
      !challengeSecretSchema.safeParse(attempt.secret).success
    ) {
      return relayRejection("enrollment_rejected", this.seconds(this.now()));
    }
    return this.store.transaction(() => {
      const nowMs = this.now();
      const now = this.seconds(nowMs);
      const relayMs = this.purge(nowMs);
      if (expiresAt <= now || expiresAt > now + ENROLLMENT_CHALLENGE_TTL_SECONDS + NONCE_WINDOW_SECONDS) {
        return relayRejection("enrollment_rejected", now);
      }
      const route = routeKey(start.target);
      if (!this.routes.has(route)) return relayRejection("route_unavailable", now);
      if (this.store.attempt(start.instanceHandle, start.installationId, start.nonce)) return { status: "coalesced" };
      const tokenScope = targetScope(this.options.budgetKey, start.target);
      const challenge = { lane: "challenge", route, tokenScope, instanceHandle: start.instanceHandle, installationId: start.installationId } as const;
      const quotaGroup = keyedScope(this.options.budgetKey, ["challenge-quota", shareKey]);
      const maximum = this.limits.challengeRecords;
      const classLimit = renewal ? this.challengeRenewalReserve : maximum - this.challengeRenewalReserve;
      const share = Math.min(this.share.challengeRecords, Math.max(1, classLimit - 1));
      const globalWait = this.store.capacity("challenge", "records", maximum, now);
      const classWait = this.challengeRenewalReserve > 0 || renewal ? this.store.capacity("challenge", "records", classLimit, now, undefined, renewal) : null;
      const shareWait = this.store.capacity("challenge", "records", share, now, { field: "quotaGroup", key: quotaGroup }, renewal);
      const wait =
        this.routeWait(route, relayMs, now) ??
        (Math.max(globalWait ?? 0, classWait ?? 0, shareWait ?? 0) || null) ??
        this.budgets.challenge(tokenScope, this.seconds(relayMs));
      if (wait !== null) {
        this.note(challenge, "throttled", nowMs);
        return rateLimitedResponse(Math.min(wait, 3600), now);
      }
      this.store.add({
        ...challenge,
        id: randomUUID(),
        reference: start.nonce,
        kind: null,
        idempotencyKey: null,
        acceptedAt: now,
        expiresAt,
        queueUntil: expiresAt,
        readyAt: relayMs,
        quotaGroup,
        challengeRenewal: renewal,
      });
      this.note(challenge, "accepted", nowMs);
      return { status: "queued" };
    });
  }

  cancelCapability(ref: CapabilityRef) {
    this.store.transaction(() => {
      for (const row of this.store.cancelCapability(ref.instanceHandle, ref.capabilityId)) this.note(row, "dropped", this.now());
    });
  }

  cancelChallenges(ref: Omit<AttemptRef, "nonce"> & { nonce?: string }) {
    this.store.transaction(() => {
      for (const row of this.store.cancelChallenges(ref.instanceHandle, ref.installationId, ref.nonce)) this.note(row, "dropped", this.now());
    });
  }

  health() {
    const routes = this.metrics.snapshot().map((entry) => {
      const state = this.routes.get(routeKey(entry))!;
      return {
        ...entry,
        blocked: this.store.blocked(routeKey(entry))?.reason,
        circuits: { alert: state.circuits.alert.state, challenge: state.circuits.challenge.state },
      };
    });
    return {
      healthy:
        !this.faulted &&
        !this.policyFaulted &&
        !this.recordingFaulted &&
        routes.every(({ blocked, circuits }) => !blocked && circuits.alert === "closed" && circuits.challenge === "closed"),
      routes,
    };
  }

  start() {
    if (!this.pool || this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch {
        this.faulted = true;
        for (const [route] of this.routes) this.metrics.record(route, "alert", "failure", this.now());
      }
    }, this.pollMs);
  }

  stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    return (this.stopping ??= this.drain());
  }

  private async drain() {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.stopTimeoutMs);
    });
    try {
      await Promise.race([Promise.all(this.inflight.values()), deadline]);
    } finally {
      clearTimeout(timer);
      // Prevent deferred outcomes from touching SQLite after stop returns and the caller closes it.
      this.shutdown.abort();
      this.pool?.close();
    }
  }

  /** Run one non-blocking scheduler pass. The only asynchronous work is in the bounded HTTP/2 pools. */
  tick() {
    if (this.stopped || !this.pool) return;
    try {
      this.enrollment.checkPolicy?.();
      this.policyFaulted = false;
      if (this.recording) return;
      const wallMs = this.now();
      const checkpoint = this.store.relayTime();
      let relayMs = this.relayClock.sample(wallMs, checkpoint);
      if (relayMs - checkpoint >= CLOCK_CHECKPOINT_MS || this.store.needsPurge(wallMs, relayMs)) {
        relayMs = this.store.record(() => this.purge(this.now()));
      }
      for (const lane of lanes) {
        const streams = lane === "alert" ? this.limits.alertStreams : this.limits.challengeStreams;
        for (const [key, route] of this.routes) {
          const block = this.store.blocked(key);
          if (route.probing || (block && block.until > relayMs)) continue;
          for (let slot = 0; slot < streams && route.circuits[lane].allows(relayMs); slot++) {
            if (!this.store.next(lane, key, relayMs) || !this.pool.prepare(key, lane)) break;
            const claimed = this.claim(key, lane);
            if (claimed) this.handOff(claimed, route, !!block);
            if (route.probing) break;
          }
        }
      }
      this.store.maintainUsage(this.seconds(relayMs));
      this.faulted = false;
    } catch (error) {
      if (error instanceof EnrollmentUnavailable) {
        this.policyFaulted = true;
        return;
      }
      if (!databaseBusy(error)) throw error;
      this.faulted = true;
    }
  }

  private claim(route: string, lane: Lane) {
    return this.store.record(() => {
      const nowMs = this.now();
      const relayMs = this.checkpointTime(nowMs);
      const row = this.store.next(lane, route, relayMs);
      if (!row) return;
      const now = this.seconds(nowMs);
      if (now >= row.queueUntil) {
        this.expire(row, nowMs);
        return;
      }
      if (row.claim) {
        if (this.inflight.has(row.claim)) return;
        // A previous worker disappeared before recording APNs' answer. Treat it as an ambiguous attempt.
        this.defer(row, { kind: "ambiguous" }, nowMs, relayMs);
        return;
      }
      if (!this.store.reserveCooldown(lane, row.tokenScope, relayMs + this.timeoutMs * 3, this.limits.cooldownTargets)) {
        this.store.reschedule(row.id, relayMs + 1_000, row.ambiguous, row.failures, row.lastStatus);
        return;
      }
      const rateNow = this.seconds(relayMs);
      const budgetWait = lane === "alert" ? this.budgets.alert("sendAlert", row, rateNow) : null;
      if (budgetWait !== null) {
        this.store.reschedule(row.id, (rateNow + budgetWait) * 1000, row.ambiguous, row.failures, row.lastStatus);
        this.note(row, "throttled", nowMs);
        return;
      }
      const claim = randomUUID();
      const providerToken = this.pool!.authorize(route, relayMs);
      this.store.claim(row.id, claim, relayMs + this.timeoutMs * 2 + 5_000);
      return { ...row, claim, providerToken };
    });
  }

  private handOff(row: Queued & { claim: string; providerToken: string }, route: RouteState, routeProbe: boolean) {
    let submission: Submission | undefined;
    try {
      this.store.record(() => {
        const nowMs = this.now();
        const current = this.store.claimed(row.id, row.claim);
        if (!current) return;
        const request = this.resolve(current, this.seconds(nowMs));
        if (this.seconds(this.now()) >= row.queueUntil) this.expire(row, this.now());
        else if (!request) this.drop(row, nowMs);
        else {
          // Revoke and retirement take this same write lock. Opening the stream here fences the handoff decision.
          const result = this.pool!.send(row.route, row.lane, request, row.queueUntil * 1000, row.providerToken);
          if (result) {
            route.probing = routeProbe;
            submission = { result, probe: route.circuits[row.lane].begin(), routeProbe };
          } else this.expire(row, this.now());
        }
      });
    } catch (error) {
      if (submission) throw error;
      // The claim committed but no stream started. Never charge an ambiguous retry for a local lock failure.
      this.track(row, route, { result: Promise.resolve({ kind: "unprocessed" }), probe: false, routeProbe: false });
      throw error;
    } finally {
      if (submission) this.track(row, route, submission);
    }
  }

  private track(row: Queued & { claim: string }, route: RouteState, submission: Submission) {
    const task = submission.result.then(async (result) => {
      const receivedAt = this.now();
      const { signal } = this.shutdown;
      this.recording++;
      let delay = 10;
      let flagged = false;
      try {
        while (!signal.aborted) {
          try {
            this.store.record(() => this.complete(row, route, result, submission, receivedAt));
            return;
          } catch (error) {
            if (error instanceof EnrollmentUnavailable) {
              this.policyFaulted = true;
            } else if (databaseBusy(error)) {
              this.faulted = true;
              if (!flagged) this.metrics.record(row.route, row.lane, "failure", this.now());
              flagged = true;
            } else {
              this.recordingFaulted = true;
              this.metrics.record(row.route, row.lane, "failure", this.now());
              if (submission.routeProbe) route.probing = false;
              if (submission.probe) route.circuits[row.lane].complete(this.relayClock.sample(this.now()), true, true);
              return;
            }
            // Keep the known outcome, and therefore the claim, until its transaction commits or shutdown expires.
            await wait(delay, undefined, { signal }).catch(() => undefined);
            delay = Math.min(delay * 2, 250);
          }
        }
      } finally {
        this.recording--;
      }
    });
    this.inflight.set(row.claim, task);
    void task.then(() => this.inflight.delete(row.claim));
  }

  private resolve(row: Queued, now: number): ProviderRequest | undefined {
    if (row.lane === "challenge") {
      const attempt = this.enrollment.readAttempt({ instanceHandle: row.instanceHandle, installationId: row.installationId, nonce: row.reference });
      if (
        !attempt ||
        attempt.consumed ||
        attempt.expiresAt <= now ||
        attempt.start.instanceHandle !== row.instanceHandle ||
        attempt.start.installationId !== row.installationId ||
        attempt.start.nonce !== row.reference ||
        !this.matchesTarget(row, attempt.start.target)
      )
        return;
      return {
        ...buildApnsEnrollmentChallenge(attempt.start.target, row.installationId, row.reference, attempt.secret),
        deviceToken: attempt.start.target.deviceToken,
        apnsId: row.id,
      };
    }
    const capability = this.enrollment.readCapability(row.instanceHandle, row.reference);
    if (
      !capability ||
      capability.state !== "active" ||
      capability.expiresAt <= now ||
      capability.suspended ||
      capability.leaseEnded ||
      capability.instanceHandle !== row.instanceHandle ||
      capability.capabilityId !== row.reference ||
      capability.installationId !== row.installationId ||
      !capability.target ||
      !this.matchesTarget(row, capability.target)
    )
      return;
    const collapseId = deriveCollapseId(nodePushCrypto, this.options.collapseKey, {
      instanceHandle: row.instanceHandle,
      installationId: row.installationId,
      idempotencyKey: row.idempotencyKey!,
    });
    return {
      ...buildApnsAlert(
        row.kind!,
        { eventHandle: row.id, collapseId, acceptedAt: row.acceptedAt },
        {
          topic: capability.target.topic,
          environment: capability.target.environment,
          installationId: row.installationId,
        },
      ),
      deviceToken: capability.target.deviceToken,
      apnsId: uuidForEvent(row.id),
    };
  }

  private matchesTarget(row: Queued, target: ApnsTarget): boolean {
    return apnsTargetSchema.safeParse(target).success && routeKey(target) === row.route && targetScope(this.options.budgetKey, target) === row.tokenScope;
  }

  private complete(row: Queued & { claim: string }, route: RouteState, result: ProviderResult, submission: Submission, receivedAt: number) {
    const wallMs = this.now();
    const relayMs = this.checkpointTime(wallMs);
    const status = result.kind === "response" ? result.status : undefined;
    const failed = result.kind !== "response" || result.status >= 500 || (result.status === 400 && result.reason === "IdleTimeout");
    const current = this.store.claimed(row.id, row.claim);
    this.store.afterCommit(() => {
      route.circuits[row.lane].complete(relayMs, failed, submission.probe);
      if (submission.routeProbe) route.probing = false;
    });

    const previous = this.store.blocked(row.route);
    const response = result.kind === "response" ? result : undefined;
    const expiredToken = status === 403 && response?.reason === "ExpiredProviderToken";
    const providerThrottle = status === 429 && response?.reason === "TooManyProviderTokenUpdates";
    const reason = expiredToken ? undefined : response && this.routeFailure(response);

    if (previous && !submission.routeProbe && (reason || expiredToken || providerThrottle)) {
      // Responses to streams started before this incident do not reschedule its probe.
      const wait = Math.max(0, previous.until - relayMs, response ? this.retryAfter(response, receivedAt) : 0);
      if (current) this.defer(current, result, wallMs, relayMs, wait);
      return;
    }

    const repeatedExpiry = expiredToken && this.pool!.rejectRenewal(row.route, response?.providerToken);
    const probeFailure = submission.routeProbe && failed ? previous?.reason : undefined;
    const blockReason = repeatedExpiry ? "ExpiredProviderToken" : (reason ?? probeFailure);
    if (providerThrottle && this.pool!.fallBack(row.route, response?.providerToken, relayMs)) {
      const wait = this.retryDelay(row, result, receivedAt);
      this.store.block(row.route, { reason: "TooManyProviderTokenUpdates", until: relayMs + wait, delay: PROBE_DELAY_MS });
      this.store.afterCommit(() => this.pool!.rotate(row.route));
      this.note(row, "throttled", receivedAt, status);
      if (current) this.defer(current, result, wallMs, relayMs, wait);
      return;
    }
    if (blockReason) {
      const delay = previous ? Math.min(LIMIT_RETRY_SECONDS * 1000, previous.delay * 2) : PROBE_DELAY_MS;
      const wait = Math.max(delay, response ? this.retryAfter(response, receivedAt) : 0);
      this.store.block(row.route, { reason: blockReason, until: relayMs + wait, delay });
      this.store.afterCommit(() => this.pool!.rotate(row.route));
      if (!previous) this.note(row, "route_blocked", receivedAt, status);
      if (current) this.defer(current, result, wallMs, relayMs, wait);
      return;
    }

    if (expiredToken) {
      if (current?.authRetried) {
        this.drop(row, wallMs, status);
        return;
      }
      this.pool!.refresh(row.route, response?.providerToken);
      this.store.afterCommit(() => this.pool!.rotate(row.route));
      const wait = this.retryDelay(row, result, receivedAt);
      if (submission.routeProbe && previous) this.store.block(row.route, { ...previous, until: relayMs + wait });
      if (current) {
        this.store.markAuthRetry(row.id);
        this.defer(current, result, wallMs, relayMs, wait);
      }
      return;
    }

    if (response) {
      if (submission.routeProbe) this.store.unblock(row.route);
      if (status === 200) {
        this.pool!.confirm(row.route, response.providerToken);
        this.note(row, "delivered", receivedAt, status);
      }
      if (this.isInvalidToken(route, response, row.route) && row.lane === "alert") this.invalidate(row, response, receivedAt);
      if (status === 429) {
        const wait = this.retryDelay(row, result, receivedAt);
        this.store.pauseToken(row.lane, row.tokenScope, relayMs + wait);
        this.note(row, "throttled", receivedAt, status);
        if (current) this.defer(current, result, wallMs, relayMs, wait);
        return;
      }
    }
    if (!current || !this.store.claimed(row.id, row.claim)) return;
    if (status === 200) this.store.finish(row.id);
    else if (failed) this.defer(current, result, wallMs, relayMs, this.retryDelay(current, result, receivedAt));
    else this.drop(row, wallMs, status);
  }

  private routeFailure(result: Extract<ProviderResult, { kind: "response" }>): BlockReason | undefined {
    const reason = KEY_FAILURES.find((reason) => result.reason === reason);
    if (reason) return reason;
    return result.status === 403 ? "provider_forbidden" : undefined;
  }

  private isInvalidToken(route: RouteState, result: Extract<ProviderResult, { kind: "response" }>, key: string) {
    return (
      (result.status === 410 && (result.reason === "Unregistered" || result.reason === "ExpiredToken")) ||
      (route.credentials.confirmTokenErrors &&
        !this.store.blocked(key) &&
        result.status === 400 &&
        (result.reason === "BadDeviceToken" || result.reason === "DeviceTokenNotForTopic"))
    );
  }

  private invalidate(row: Queued, result: Extract<ProviderResult, { kind: "response" }>, nowMs: number) {
    const capability = this.enrollment.readCapability(row.instanceHandle, row.reference);
    if (
      !capability ||
      capability.state !== "active" ||
      capability.capabilityId !== row.reference ||
      capability.instanceHandle !== row.instanceHandle ||
      !capability.target ||
      !this.matchesTarget(row, capability.target) ||
      (result.invalidatedAtMs !== undefined && result.invalidatedAtMs < capability.registeredAt * 1000)
    )
      return;
    if (
      this.enrollment.retireInvalidToken({
        instanceHandle: row.instanceHandle,
        capabilityId: row.reference,
        observedAt: this.seconds(nowMs),
        invalidatedAtMs: result.invalidatedAtMs,
      })
    ) {
      this.note(row, "invalid_token", nowMs, result.status);
      this.cancelCapability({ instanceHandle: row.instanceHandle, capabilityId: row.reference });
    }
  }

  private defer(row: Queued, result: ProviderResult, nowMs: number, relayMs: number, wait = this.retryDelay(row, result, nowMs)) {
    const ambiguous = row.ambiguous + Number(result.kind === "ambiguous");
    const status = result.kind === "response" ? result.status : row.lastStatus;
    if (this.seconds(nowMs) >= row.queueUntil) {
      this.expire({ ...row, lastStatus: status }, nowMs);
      return;
    }
    if (ambiguous > AMBIGUOUS_RETRIES) {
      this.drop(row, nowMs, status);
      return;
    }
    const retryAt = relayMs + wait;
    this.store.reschedule(row.id, retryAt, ambiguous, row.failures + 1, status);
    if (this.seconds(nowMs + wait) < row.queueUntil) {
      this.note(row, "retried", nowMs, status);
      if (result.kind === "ambiguous") this.note(row, "ambiguous_retry", nowMs);
    }
  }

  private retryAfter(result: Extract<ProviderResult, { kind: "response" }>, wallMs: number): number {
    const header = result.retryAfter?.trim();
    if (!header) return 0;
    const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - wallMs;
    return Number.isNaN(wait) ? 0 : Math.max(0, Math.min(wait, Number.MAX_SAFE_INTEGER / 2));
  }

  private retryDelay(row: Queued, result: ProviderResult, nowMs: number): number {
    const jitter = 0.5 + this.random() * 0.5;
    const status = result.kind === "response" ? result.status : undefined;
    const exponent = 2 ** Math.min(row.failures, 10);
    const base = status === 429 ? 2_000 : status !== undefined && status >= 500 && row.failures === 0 ? 100 : 500;
    const minimum = result.kind === "response" ? this.retryAfter(result, nowMs) : 0;
    return Math.max(minimum, Math.min(30_000, base * exponent) * jitter);
  }

  private drop(row: Queued, nowMs: number, status: number | null = row.lastStatus) {
    this.store.finish(row.id);
    this.note(row, "dropped", nowMs, status);
  }

  private expire(row: Queued, nowMs: number) {
    this.store.finish(row.id);
    this.note(row, "expired", nowMs, row.lastStatus);
  }

  private checkpointTime(wallMs: number): number {
    const relayMs = this.relayClock.sample(wallMs, this.store.relayTime());
    this.store.checkpointRelayTime(relayMs);
    return relayMs;
  }

  private purge(nowMs: number): number {
    const relayMs = this.checkpointTime(nowMs);
    for (const row of this.store.purge(nowMs, relayMs)) this.note(row, "expired", nowMs, row.lastStatus);
    return relayMs;
  }

  private note(row: Pick<Queued, "route" | "lane">, outcome: Outcome, at: number, status?: number | null) {
    this.store.afterCommit(() => this.metrics.record(row.route, row.lane, outcome, at, status));
  }

  private seconds(nowMs: number) {
    return Math.floor(nowMs / 1000);
  }
}

/** Format the first 128 bits of the relay-minted handle as an RFC 9562 v4 UUID. */
function uuidForEvent(handle: string): string {
  const bytes = Buffer.from(handle, "base64url").subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
