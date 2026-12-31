import { ACCOUNT_EMAIL_KINDS, mobileIssuerSchema, type EmailPrefs, type PushDevice, type PushDevices } from "@nibloft/shared";
import type { FastifyBaseLogger } from "fastify";
import {
  CAPABILITY_TTL_SECONDS,
  MIN_LEASE_SECONDS,
  PUSH_CONTRACT_VERSION,
  RENEWAL_THRESHOLD_SECONDS,
  acceptsRegistrationCommit,
  acceptsRegistrationPrepare,
  buildRegistrationIntent,
  decideCommitRetry,
  enrollmentErrorSchema,
  negotiatePushContract,
  pushAlertKindSchema,
  pushKindsOf,
  instanceIdSchema,
  type CapabilityReceipt,
  type EnrollmentError,
  type PushAlertKind,
  type RegistrationCommit,
  type SessionPrincipal,
} from "@nibloft/mobile-push-contract";
import type { Config } from "../../config.js";
import type { Db, DbLike } from "../../db/index.js";
import { createRelayClient, digest, loadPushSigner, opaque, pushCrypto, relayTransport, type RelayTransport } from "./relay.js";
import {
  bitsOf,
  categoryBits,
  KIND_OF,
  prefsOf,
  EVENT_RETENTION_SECONDS,
  enqueueDuePushReminder,
  enqueueReturned,
  type DuePushReminder,
  eventDestination,
  kindsIn,
  liveInstallSession,
  MAX_INSTALLATIONS,
  MAX_INSTALLATIONS_PER_ACCOUNT,
  PENDING_LIMIT,
  type PushEvent,
  type Registration,
} from "./store.js";

const msToSeconds = (ms: number) => Math.floor(ms / 1000);
const clock = () => msToSeconds(Date.now());
const CONTROLS_PER_PASS = 6;
const SENDS_PER_PASS = 16;
const FEEDBACK_PER_PASS = 2;
const WORK_SECONDS = 120;
const SEND_DEADLINE_SECONDS = 240;
const LEASE_SECONDS = CAPABILITY_TTL_SECONDS - 12 * 60 * 60;
const CLOCK_WARNING_INTERVAL_MS = 60 * 60 * 1000;
const RETAIN_REVOKE_SECONDS = 24 * 60 * 60;
const RETURNED_EVERY_SECONDS = 5;
const firstKinds = pushKindsOf(1);

function backoff(attempts: number, retryAfter = 0) {
  return Math.max(retryAfter, Math.min(120, 2 ** Math.min(7, attempts + 1)));
}

function receiptFor(installation: Registration, instanceHandle: string): CapabilityReceipt | undefined {
  const { installation_id, capability_id, lease_until } = installation;
  if (capability_id && lease_until) return { installationId: installation_id, instanceHandle, capabilityId: capability_id, expiresAt: lease_until };
}
type CommitResult =
  | { status: "pending" }
  | { status: "missing" }
  | { status: "unavailable" }
  | { status: "receipt"; receipt: CapabilityReceipt }
  | { status: "rejected"; rejection: EnrollmentError };

export type MobilePush = ReturnType<typeof createMobilePush>;

export function createMobilePush(db: Db, config: Config, log: FastifyBaseLogger, transportOverride?: RelayTransport) {
  const sql = db.$client;
  const { mobilePushRelayOrigin: origin } = config;
  let signer: Awaited<ReturnType<typeof loadPushSigner>> | undefined;
  let binding: string | undefined;
  let instanceId: string | undefined;
  let compatible = false;
  let available = false;
  let probeAt = 0;
  let returnedAt = 0;
  /** The kinds that the relay takes, as it said when it was last asked. */
  let taken: readonly PushAlertKind[] = [];
  let reachable: boolean | undefined;
  let nextClockWarning = 0;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopping = false;
  const relay = origin ? createRelayClient(transportOverride ?? relayTransport(origin)) : undefined;

  const readId = sql.prepare<[string], Registration>("SELECT * FROM mobile_push_installations WHERE installation_id = ?");
  const readOwned = sql.prepare<[string, string], Registration>(`
    SELECT * FROM mobile_push_installations WHERE session_id = ? AND user_id = ? AND state <> 'removing'
  `);
  const owned = ({ sessionId, userId }: SessionPrincipal) => readOwned.get(sessionId, userId);
  const markRemoving = sql.prepare("UPDATE mobile_push_installations SET state = 'removing' WHERE installation_id = ? AND state <> 'removing'");

  function warnClockDifference(localTime: number, relayTime: number) {
    const now = performance.now();
    if (now < nextClockWarning) return;
    nextClockWarning = now + CLOCK_WARNING_INTERVAL_MS;
    log.warn({ differenceSeconds: localTime - relayTime }, "Native push relay clock differs from the server.");
  }

  function prepare(principal: SessionPrincipal, installationId: string) {
    if (!available || !signer || !binding || !instanceId) return { status: "unavailable" } as const;
    const now = clock();
    return sql
      .transaction(() => {
        const row = readId.get(installationId);
        const current = owned(principal);
        if (
          row?.state === "removing" ||
          (current && current.installation_id !== installationId) ||
          !acceptsRegistrationPrepare(principal, row ? { sessionId: row.session_id ?? "", userId: row.user_id ?? "" } : undefined)
        )
          return { status: "missing" } as const;
        const fields = { instanceHandle: signer!.instanceHandle, instanceId: instanceId!, installationId };
        if (row?.intent_id && row.intent_until! > now)
          return {
            status: "intent",
            intent: { ...fields, intentId: row.intent_id, expiresAt: row.intent_until! },
          } as const;
        // A live lease or intent reserves a slot. Stale registrations may reserve one again on renewal.
        if (!row || row.state !== "active" || (row.lease_until ?? 0) <= now) {
          const accountFull = sql
            .prepare(
              `
            SELECT 1 FROM mobile_push_installations i JOIN mobile_device_sessions s ON s.id = i.session_id AND s.user_id = i.user_id
            WHERE i.user_id = ? AND i.binding = ? AND i.state <> 'removing'
              AND (i.intent_until > ? OR (i.state = 'active' AND i.lease_until > ?))
              AND s.revoked_at IS NULL AND s.expires_at > ? AND s.absolute_expires_at > ?
            LIMIT 1 OFFSET ?
          `,
            )
            .get(principal.userId, binding, now, now, now * 1000, now * 1000, MAX_INSTALLATIONS_PER_ACCOUNT - 1);
          if (accountFull) return { status: "limit" } as const;
        }
        if (!row && sql.prepare("SELECT 1 FROM mobile_push_installations LIMIT 1 OFFSET ?").get(MAX_INSTALLATIONS - 1)) {
          return { status: "limit" } as const;
        }
        const intent = buildRegistrationIntent({ ...fields, intentId: opaque(24) }, now);
        sql
          .prepare(
            `
        INSERT INTO mobile_push_installations (installation_id, session_id, user_id, binding, state, intent_id, intent_until, revoke_until)
        VALUES (?, ?, ?, ?, 'preparing', ?, ?, ?)
        ON CONFLICT(installation_id) DO UPDATE SET intent_id = excluded.intent_id, intent_until = excluded.intent_until,
          grant = NULL, commit_error = NULL, work_until = NULL, redeem_expires_at = NULL, control_at = 0, control_attempts = 0,
          revoke_until = max(mobile_push_installations.revoke_until, excluded.revoke_until)
      `,
          )
          .run(installationId, principal.sessionId, principal.userId, binding, intent.intentId, intent.expiresAt, intent.expiresAt);
        return { status: "intent", intent } as const;
      })
      .immediate();
  }

  function commit(principal: SessionPrincipal, body: RegistrationCommit, signature: string): CommitResult {
    if (!signer || !instanceId || !binding) return { status: "unavailable" };
    const now = clock();
    const row = owned(principal);
    if (!row || row.binding !== binding || body.installationId !== row.installation_id) return { status: "missing" };
    const fields = { installationId: row.installation_id, instanceHandle: signer.instanceHandle, instanceId };
    const receipt = receiptFor(row, fields.instanceHandle);
    const retry = decideCommitRetry({
      body,
      signature,
      principal,
      now,
      crypto: pushCrypto,
      stored:
        receipt && row.state === "active" && row.receipt_intent && row.receipt_grant_hash === digest(body.grant)
          ? { ...principal, commit: { ...fields, intentId: row.receipt_intent, grant: body.grant }, receipt, revoked: false }
          : undefined,
    });
    if (retry.status === "receipt") return retry;
    if (
      !acceptsRegistrationCommit({
        body,
        signature,
        principal,
        now,
        crypto: pushCrypto,
        stored:
          row.intent_id && row.intent_until
            ? { ...principal, intent: { ...fields, intentId: row.intent_id, expiresAt: row.intent_until }, consumed: false }
            : undefined,
      })
    )
      return { status: "missing" };
    if (row.grant !== null) {
      if (row.grant !== body.grant) return { status: "missing" };
      if (row.commit_error) return { status: "rejected", rejection: enrollmentErrorSchema.parse(JSON.parse(row.commit_error)) };
      return { status: "pending" };
    }
    const workUntil = Math.min(row.intent_until!, now + WORK_SECONDS);
    sql
      .prepare(
        `
      UPDATE mobile_push_installations SET grant = ?, work_until = ?, control_at = ?, control_attempts = 0
      WHERE installation_id = ? AND intent_id = ? AND state <> 'removing'
    `,
      )
      .run(body.grant, workUntil, now, row.installation_id, body.intentId);
    return { status: "pending" };
  }

  /** `first`: for an app from before the kinds of version 2, which takes neither them nor a word about them. */
  function state(principal: SessionPrincipal, first = false) {
    const row = owned(principal);
    if (!row || !signer || row.binding !== binding) return { status: "unregistered", categories: [], available, ...(first ? {} : { sends: taken }) };
    const receipt = receiptFor(row, signer.instanceHandle);
    const status = row.state === "active" && receipt && receipt.expiresAt <= clock() ? "lapsed" : row.state;
    return {
      status,
      available,
      categories: kindsIn(row.categories).filter((kind) => !first || firstKinds.includes(kind)),
      ...(first ? {} : { sends: taken }),
      installationId: row.installation_id,
      receipt: status === "active" ? receipt : null,
      renewAt: status === "active" && receipt ? receipt.expiresAt - RENEWAL_THRESHOLD_SECONDS + 1 : null,
    };
  }

  function updateCategories(principal: SessionPrincipal, installationId: string, categories: PushAlertKind[]) {
    const row = owned(principal);
    if (!row || row.installation_id !== installationId || row.binding !== binding) return undefined;
    setCategories(installationId, categories);
    return state(principal);
  }

  function setCategories(installationId: string, categories: readonly PushAlertKind[]) {
    sql
      .transaction(() => {
        sql.prepare("UPDATE mobile_push_installations SET categories = ? WHERE installation_id = ?").run(bitsOf(categories), installationId);
        sql
          .prepare("DELETE FROM mobile_push_events WHERE installation_id = ? AND kind NOT IN (SELECT value FROM json_each(?))")
          .run(installationId, JSON.stringify(categories));
      })
      .immediate();
  }

  const readDevices = sql.prepare<[string, string, number, number], Registration & { session_id: string; name: string }>(`
    SELECT i.*, s.device_name AS name FROM mobile_push_installations i JOIN mobile_device_sessions s ON s.id = i.session_id AND s.user_id = i.user_id
    WHERE i.user_id = ? AND i.binding = ? AND i.state IN ('active', 'stale') AND i.opted_in_at IS NOT NULL
      AND s.revoked_at IS NULL AND s.expires_at > ? AND s.absolute_expires_at > ?
    ORDER BY s.last_used_at DESC, i.installation_id
  `);
  /**
   * The iPads on which this person switched on notifications, for the settings in the browser. Switching an iPad on is done
   * on it alone, as is the permission. `id` is that of the session, as in the list of devices.
   */
  function devices(userId: string): PushDevices {
    const rows = binding ? readDevices.all(userId, binding, Date.now(), Date.now()) : [];
    return { devices: rows.map((row) => ({ id: row.session_id, name: row.name, prefs: prefsOf(row.categories) })), complete: available && allTaken() };
  }

  const allTaken = () => pushAlertKindSchema.options.every((kind) => taken.includes(kind));

  /** Null: this isn't one of them. */
  function changeDevice(userId: string, id: string, changes: Partial<EmailPrefs>): PushDevice | null {
    const row = binding && readDevices.all(userId, binding, Date.now(), Date.now()).find(({ session_id }) => session_id === id);
    if (!row) return null;
    const prefs = { ...prefsOf(row.categories), ...changes };
    setCategories(
      row.installation_id,
      ACCOUNT_EMAIL_KINDS.filter((kind) => prefs[kind]).map((kind) => KIND_OF[kind]),
    );
    return { id, name: row.name, prefs };
  }

  function remove(principal: SessionPrincipal, installationId: string) {
    const row = owned(principal);
    if (row?.installation_id === installationId) markRemoving.run(installationId);
  }

  function visibleEvent(row: Registration, event: PushEvent, unread = true) {
    if (!(row.categories & categoryBits[event.kind]) || row.user_id !== event.user_id) return undefined;
    const destination = eventDestination(db, event, unread);
    if (destination)
      return { eventHandle: event.event_handle, kind: event.kind, occurredAt: event.created_at, ...(event.again ? { again: true } : {}), destination };
  }

  function pending(principal: SessionPrincipal, installationId: string, { eventHandle, first = false }: { eventHandle?: string; first?: boolean } = {}) {
    /** An event as that app reads it, or nothing if it is of the newer kinds. */
    const readable = (event: PushEvent, unread: boolean) => {
      if (first && (event.again || !firstKinds.includes(event.kind))) return undefined;
      const visible = visibleEvent(row!, event, unread);
      if (visible && first) delete visible.destination.databaseId;
      return visible;
    };
    const row = owned(principal);
    if (!row || row.installation_id !== installationId || row.binding !== binding || row.opted_in_at === null) return undefined;
    const cutoff = clock() - EVENT_RETENTION_SECONDS;
    if (eventHandle) {
      const event = sql
        .prepare<[string, string, number], PushEvent>(
          `
        SELECT * FROM mobile_push_events WHERE event_handle = ? AND installation_id = ? AND created_at > ?
      `,
        )
        .get(eventHandle, installationId, cutoff);
      return event && readable(event, false);
    }
    const events = sql
      .prepare<[string, number, number], PushEvent>(
        `
      SELECT * FROM mobile_push_events WHERE installation_id = ? AND created_at > ? ORDER BY created_at DESC, id DESC LIMIT ?
    `,
      )
      .all(installationId, cutoff, PENDING_LIMIT);
    return {
      events: events.flatMap((event) => {
        const visible = readable(event, true);
        return visible ? [visible] : [];
      }),
    };
  }

  function sweep(now: number, nowMs: number) {
    sql.prepare("DELETE FROM mobile_push_events WHERE created_at <= ?").run(now - EVENT_RETENTION_SECONDS);
    sql.prepare("UPDATE mobile_push_events SET retry_at = NULL WHERE retry_at IS NOT NULL AND expires_at <= ?").run(now);
    sql
      .prepare(
        `
      DELETE FROM mobile_push_installations WHERE
        (state = 'removing' AND revoke_until <= ?)
        OR (opted_in_at IS NULL AND revoke_until <= ? AND grant IS NULL)
    `,
      )
      .run(now, now);
    sql
      .prepare(
        `
      UPDATE mobile_push_installations SET state = 'removing'
      WHERE state <> 'removing' AND NOT EXISTS (
        SELECT 1 FROM mobile_device_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = mobile_push_installations.session_id AND s.user_id = mobile_push_installations.user_id
          AND s.revoked_at IS NULL AND s.expires_at > ? AND s.absolute_expires_at > ? AND u.disabled = 0
      )
    `,
      )
      .run(nowMs, nowMs);
    sql
      .prepare(
        `
      UPDATE mobile_push_installations SET receipt_intent = NULL, receipt_grant_hash = NULL, feedback_at = NULL, feedback_until = NULL
      WHERE receipt_intent IS NOT NULL AND lease_until <= ?
    `,
      )
      .run(now);
    // An ambiguous redeem can have issued a lease. Retain the binding and make the app recover with a direct revoke.
    sql
      .prepare(
        `
      UPDATE mobile_push_installations SET grant = NULL, intent_id = NULL, intent_until = NULL, commit_error = NULL,
        state = CASE WHEN state = 'preparing' THEN 'stale' ELSE state END
      WHERE work_until <= ? AND grant IS NOT NULL
    `,
      )
      .run(now);
  }

  async function redeem(row: Registration, now: number, currentMs: () => number) {
    const signing = signer!;
    if (!liveInstallSession(db, row, currentMs())) {
      markRemoving.run(row.installation_id);
      return;
    }
    const expiresAt = row.redeem_expires_at ?? now + LEASE_SECONDS;
    if (row.redeem_expires_at === null) {
      // Retain a possible lease for sender revoke even if the redeem response is lost.
      sql
        .prepare(
          `
        UPDATE mobile_push_installations SET redeem_expires_at = ?, revoke_until = max(revoke_until, ?)
        WHERE installation_id = ?
      `,
        )
        .run(expiresAt, expiresAt, row.installation_id);
    }
    const attempt = { installationId: row.installation_id, grant: row.grant!, expiresAt };
    const result = await relay!(
      "/v1/enrollment/redeem",
      attempt,
      signing.headers({
        action: "enrollment-redeem",
        body: { ...attempt, instanceHandle: signing.instanceHandle },
      }),
    );
    if (!liveInstallSession(db, row, currentMs())) {
      markRemoving.run(row.installation_id);
      return;
    }
    if (result && "status" in result && result.status === "time_out_of_window") warnClockDifference(now, result.relayTime);
    const key = [row.installation_id, row.intent_id, row.grant] as const;
    const match = "WHERE installation_id = ? AND intent_id = ? AND grant = ? AND state <> 'removing'";
    if (
      result &&
      "capabilityId" in result &&
      result.instanceHandle === signing.instanceHandle &&
      result.installationId === row.installation_id &&
      result.expiresAt === attempt.expiresAt &&
      result.expiresAt >= now + MIN_LEASE_SECONDS
    ) {
      sql
        .prepare(
          `
        UPDATE mobile_push_installations SET state = 'active', capability_id = ?, lease_until = ?, receipt_intent = intent_id,
          receipt_grant_hash = ?, opted_in_at = coalesce(opted_in_at, ?), grant = NULL, intent_until = NULL, intent_id = NULL,
          work_until = NULL, commit_error = NULL, feedback_at = NULL, feedback_until = NULL ${match}
      `,
        )
        .run(result.capabilityId, result.expiresAt, digest(row.grant!), currentMs(), ...key);
    } else if (result && "status" in result && result.status !== "rate_limited") {
      sql.prepare(`UPDATE mobile_push_installations SET commit_error = ? ${match}`).run(JSON.stringify(result), ...key);
    } else {
      const retryAfter = result && "retryAfterSeconds" in result ? result.retryAfterSeconds : 0;
      sql
        .prepare(`UPDATE mobile_push_installations SET control_at = ?, control_attempts = control_attempts + 1 ${match}`)
        .run(now + backoff(row.control_attempts, retryAfter), ...key);
    }
  }

  async function revoke(rows: Registration[], now: number) {
    if (!rows.length) return;
    const nonce = await relay!("/v1/nonce");
    await settle(
      rows.map(async (row) => {
        const installation = row.installation_id;
        const body = nonce && "nonce" in nonce ? { instanceHandle: signer!.instanceHandle, installationId: installation, nonce: nonce.nonce } : undefined;
        const result = body ? await relay!("/v1/installation/revoke/sender", body, signer!.headers({ action: "sender-revoke", body })) : nonce;
        if (result && "status" in result && (result.status === "revoked" || result.status === "enrollment_rejected")) {
          // Keep the installation tombstone after the relay confirms revocation.
          sql
            .prepare(
              `
          UPDATE mobile_push_installations SET session_id = NULL, control_at = ?, revoke_until = ?
          WHERE installation_id = ? AND state = 'removing'
        `,
            )
            .run(Number.MAX_SAFE_INTEGER, now + RETAIN_REVOKE_SECONDS, installation);
        } else {
          const after = result && "retryAfterSeconds" in result ? result.retryAfterSeconds : 0;
          sql
            .prepare(
              `
          UPDATE mobile_push_installations SET control_at = ?, control_attempts = control_attempts + 1
          WHERE installation_id = ? AND state = 'removing'
        `,
            )
            .run(now + backoff(row.control_attempts, after), installation);
        }
      }),
    );
  }

  function retireCapability(row: Registration, result: string) {
    const current = readId.get(row.installation_id);
    if (!current || current.state !== "active" || current.capability_id !== row.capability_id) return;
    if (result === "token_invalid") {
      markRemoving.run(row.installation_id);
    } else {
      sql
        .prepare(
          `
        UPDATE mobile_push_installations SET state = 'stale', capability_id = NULL, lease_until = NULL, receipt_intent = NULL,
          receipt_grant_hash = NULL, feedback_at = NULL, feedback_until = NULL WHERE installation_id = ?
      `,
        )
        .run(row.installation_id);
    }
  }

  const terminal = new Set(["token_invalid", "capability_unknown", "capability_expired", "capability_revoked"]);
  const stopDelivery = sql.prepare("UPDATE mobile_push_events SET retry_at = NULL WHERE id = ?");

  const queuedEvent = sql.prepare<[number], PushEvent>("SELECT * FROM mobile_push_events WHERE id = ? AND retry_at IS NOT NULL");
  const joinedTo = sql.prepare<[object], PushEvent>(`
    SELECT * FROM mobile_push_events WHERE installation_id = @installation_id AND kind = @kind AND again = @again AND id > @id
      AND retry_at IS NULL AND idempotency_key IS NULL AND expires_at > @at ORDER BY id`);
  const queue = sql.prepare("UPDATE mobile_push_events SET retry_at = ? WHERE id = ?");

  /** Gives an event up. It would have been the push for those that came while it waited, too: now the first of them that is still news is. */
  function giveUp(row: Registration, event: PushEvent, at: number) {
    stopDelivery.run(event.id);
    const next = joinedTo.all({ ...event, at }).find((one) => visibleEvent(row, one));
    if (next) queue.run(at, next.id);
  }

  async function send(event: PushEvent, currentMs: () => number) {
    const nowMs = currentMs();
    const now = msToSeconds(nowMs);
    const row = readId.get(event.installation_id);
    if (!row || row.binding !== binding || row.state !== "active" || !row.capability_id || row.lease_until! <= now || event.expires_at <= now) {
      stopDelivery.run(event.id);
      return;
    }
    if (!liveInstallSession(db, row, nowMs)) {
      markRemoving.run(row.installation_id);
      return;
    }
    if (!visibleEvent(row, event)) {
      giveUp(row, event, now);
      return;
    }
    const idempotencyKey = event.idempotency_key ?? opaque(16);
    const expiresAt = event.send_expires_at ?? now + SEND_DEADLINE_SECONDS;
    if (!event.idempotency_key) {
      sql.prepare("UPDATE mobile_push_events SET idempotency_key = ?, send_expires_at = ? WHERE id = ?").run(idempotencyKey, expiresAt, event.id);
    }
    // This is the entire serialized message. The event, audience and destination stay in SQLite.
    const body = { capabilityId: row.capability_id, idempotencyKey, kind: event.kind, expiresAt };
    const result = await relay!("/v1/send", body, signer!.headers({ action: "send", body: { ...body, instanceHandle: signer!.instanceHandle } }));
    if (result && "eventHandle" in result) {
      try {
        sql
          .transaction(() => {
            const recorded = sql
              .prepare("UPDATE mobile_push_events SET retry_at = NULL, event_handle = ?, accepted_at = ? WHERE id = ?")
              .run(result.eventHandle, now, event.id);
            if (!recorded.changes) return;
            sql
              .prepare(
                `
            UPDATE mobile_push_installations SET feedback_at = min(coalesce(feedback_at, ?), ?), feedback_until = max(coalesce(feedback_until, 0), ?)
            WHERE installation_id = ? AND capability_id = ? AND state = 'active'
          `,
              )
              .run(now + 30, now + 30, now + SEND_DEADLINE_SECONDS + 60, row.installation_id, row.capability_id);
          })
          .immediate();
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_CONSTRAINT_UNIQUE") throw error;
        stopDelivery.run(event.id);
        log.warn("Native push relay returned a duplicate event handle.");
      }
    } else if (result?.status === "time_out_of_window") {
      warnClockDifference(now, result.relayTime);
      if (event.clock_corrected) {
        stopDelivery.run(event.id);
        return;
      }
      // This response records no send. Persist the one deadline correction before resubmitting.
      sql
        .prepare("UPDATE mobile_push_events SET send_expires_at = ?, clock_corrected = 1 WHERE id = ?")
        .run(result.relayTime + SEND_DEADLINE_SECONDS, event.id);
      const retry = queuedEvent.get(event.id);
      if (retry) await send(retry, currentMs);
    } else if (!result || result.status === "rate_limited") {
      const next = now + backoff(event.attempts, result && "retryAfterSeconds" in result ? result.retryAfterSeconds : 0);
      if (next >= event.expires_at) giveUp(row, event, next);
      else sql.prepare("UPDATE mobile_push_events SET retry_at = ?, attempts = attempts + 1 WHERE id = ?").run(next, event.id);
    } else {
      if (terminal.has(result.status)) retireCapability(row, result.status);
      stopDelivery.run(event.id);
    }
  }

  async function feedback(row: Registration, now: number, nowMs: number) {
    if (!liveInstallSession(db, row, nowMs)) {
      markRemoving.run(row.installation_id);
      return;
    }
    const body = { capabilityId: row.capability_id!, validUntil: now + 45 };
    const result = await relay!(
      "/v1/feedback",
      body,
      signer!.headers({
        action: "feedback",
        body: { ...body, instanceHandle: signer!.instanceHandle },
      }),
    );
    if (result && terminal.has(result.status)) retireCapability(row, result.status);
    if (result?.status === "time_out_of_window") warnClockDifference(now, result.relayTime);
    const next = now + Math.max(60, result && "retryAfterSeconds" in result ? result.retryAfterSeconds : 0);
    sql
      .prepare("UPDATE mobile_push_installations SET feedback_at = ? WHERE installation_id = ? AND capability_id = ?")
      .run(now >= row.feedback_until! ? null : Math.min(next, Math.max(now + 1, row.feedback_until!)), row.installation_id, row.capability_id);
  }

  async function settle(operations: Promise<void>[]) {
    const outcomes = await Promise.allSettled(operations);
    if (outcomes.some((outcome) => outcome.status === "rejected")) log.warn("Native push background work failed.");
  }

  async function work(currentMs: () => number) {
    let nowMs = currentMs();
    let now = msToSeconds(nowMs);
    sweep(now, nowMs);
    if (!relay || !signer || !binding) return;
    if (now >= probeAt) {
      probeAt = now + 30;
      const version = await relay("/discovery");
      if (!version && reachable !== false) log.warn("Native push relay is unreachable.");
      if (version && reachable === false) log.info("Native push relay is reachable again.");
      reachable = !!version;
      const negotiated = version && negotiatePushContract(version);
      available = negotiated?.state === "compatible";
      if (version) compatible = available;
      if (negotiated?.state === "compatible") taken = pushKindsOf(negotiated.version);
    }
    if (!compatible || stopping) return;
    now = msToSeconds(currentMs());
    const revokes = sql
      .prepare<[string, number, number], Registration>(
        `
      SELECT * FROM mobile_push_installations WHERE binding = ? AND state = 'removing' AND control_at <= ?
      ORDER BY control_at LIMIT ?
    `,
      )
      .all(binding, now, CONTROLS_PER_PASS);
    const redeems = sql
      .prepare<[string, number, number, number], Registration>(
        `
      SELECT * FROM mobile_push_installations WHERE binding = ? AND state <> 'removing'
        AND grant IS NOT NULL AND commit_error IS NULL AND control_at <= ? AND work_until > ?
      ORDER BY control_at LIMIT ?
    `,
      )
      .all(binding, now, now, CONTROLS_PER_PASS);
    // Let control operations finish before sending with the resulting leases.
    await settle([revoke(revokes, now), ...redeems.map((row) => redeem(row, now, currentMs))]);
    if (stopping) return;
    nowMs = currentMs();
    now = msToSeconds(nowMs);
    if (now >= returnedAt) {
      returnedAt = now + RETURNED_EVERY_SECONDS;
      enqueueReturned(db, nowMs);
    }
    // What the relay doesn't take yet waits, until it does or the five minutes are over. It is in the pending list all along.
    const ready = sql
      .prepare<[string, number, number, string, number], PushEvent>(
        `
      SELECT e.* FROM mobile_push_events e JOIN mobile_push_installations i ON i.installation_id = e.installation_id
      WHERE i.binding = ? AND e.retry_at <= ? AND e.expires_at > ? AND e.kind IN (SELECT value FROM json_each(?))
      ORDER BY (e.kind = 'reminder_due') DESC, e.retry_at, e.id LIMIT ?
    `,
      )
      .all(binding, now, now, JSON.stringify(taken), SENDS_PER_PASS);
    const checks = sql
      .prepare<[string, number, number, number], Registration>(
        `
      SELECT * FROM mobile_push_installations WHERE binding = ? AND state = 'active' AND feedback_at <= ? AND lease_until > ?
      ORDER BY feedback_at LIMIT ?
    `,
      )
      .all(binding, now, now, FEEDBACK_PER_PASS);
    await settle([...ready.map((event) => send(event, currentMs)), ...checks.map((row) => feedback(row, now, nowMs))]);
  }

  function drain(nowMs?: number) {
    if (stopping) return Promise.resolve();
    return (running ??= Promise.resolve()
      .then(() => work(nowMs === undefined ? Date.now : () => nowMs))
      .catch(() => {
        log.warn("Native push background work failed.");
      })
      .finally(() => {
        running = undefined;
      }));
  }

  async function start() {
    // The disabled instance still clears stale local state and handles session/account deletion.
    if (relay && !config.appUrl.startsWith("https://")) log.warn("Native push requires an HTTPS APP_URL.");
    if (relay && config.appUrl.startsWith("https://") && mobileIssuerSchema.safeParse(config.appUrl).success) {
      try {
        instanceId = sql.prepare<[], string>("SELECT instance_id FROM mobile_instance WHERE id = 1").pluck().get();
        if (!instanceIdSchema.safeParse(instanceId).success || !instanceId) throw new Error("Missing instance ID");
        signer = await loadPushSigner(config.dataDir, config.appUrl, instanceId);
        binding = digest(JSON.stringify([origin, signer.instanceHandle]));
        sql
          .transaction(() => {
            sql.prepare("DELETE FROM mobile_push_installations WHERE binding <> ?").run(binding);
            sql.prepare("INSERT INTO mobile_push_sender VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET binding = excluded.binding").run(binding);
          })
          .immediate();
      } catch {
        signer = undefined;
        binding = undefined;
        log.warn("Native push sender could not start.");
      }
    }
    if (!binding) sql.prepare("DELETE FROM mobile_push_sender").run();
    if (!transportOverride && (binding || sql.prepare("SELECT 1 FROM mobile_push_installations LIMIT 1").get())) {
      // The relay is never part of Fastify's readiness or any request handler. Tests drive passes explicitly.
      timer = setInterval(() => void drain(), 1_000);
      timer.unref();
    }
  }

  async function stop() {
    stopping = true;
    clearInterval(timer);
    await running;
  }

  return {
    configured: () => binding !== undefined,
    enqueueReminder: (tx: DbLike, reminder: DuePushReminder, now: Date) => enqueueDuePushReminder(tx, reminder, now),
    advertised: () => (available ? { registration: true as const, contractVersion: PUSH_CONTRACT_VERSION, relayOrigin: origin! } : undefined),
    prepare,
    commit,
    state,
    updateCategories,
    devices,
    changeDevice,
    remove,
    pending,
    start,
    stop,
    drain,
  };
}
