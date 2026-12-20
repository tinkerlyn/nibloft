import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { MobileDeviceSession, MobileSessionActivity } from "@nibloft/shared";
import { audit } from "../../audit.js";
import { hashToken } from "../../auth/tokens.js";
import type { Db, DbLike } from "../../db/index.js";
import { auditEvents, users } from "../../db/schema.js";
import { guestsAllowed, isGuest } from "../../guests.js";
import {
  deviceAuthorizationCodes,
  deviceRefreshTokens,
  deviceSessions,
  deviceTokenTombstones,
  type DeviceRevokeReason,
  type DeviceTerminalError,
} from "./schema.js";

export const MOBILE_ACCESS_PREFIX = "nm_at_";
export const MOBILE_REFRESH_PREFIX = "nm_rt_";
export const MOBILE_CODE_PREFIX = "nm_code_";
export const ACCESS_SECONDS = 12 * 60;
export const IDLE_MS = 30 * 24 * 60 * 60_000;
export const ABSOLUTE_MS = 90 * 24 * 60 * 60_000;
export const DEVICE_TOMBSTONE_RETENTION_MS = 180 * 24 * 60 * 60_000;

type DeviceRow = typeof deviceSessions.$inferSelect;
type User = typeof users.$inferSelect;

export interface MobilePrincipal {
  kind: "mobile";
  user: User;
  sessionId: string;
  clientId: string;
}

export function eligibleDeviceUser(db: DbLike, user: Pick<User, "disabled" | "role">) {
  return !user.disabled && (!isGuest(user) || guestsAllowed(db));
}

export function deviceSessionError(
  session: Pick<DeviceRow, "revokedAt" | "expiresAt" | "absoluteExpiresAt" | "accessExpiresAt">,
  now: number,
  eligible: () => boolean,
) {
  if (session.revokedAt !== null || !eligible()) return "session_revoked";
  if (session.expiresAt <= now || session.absoluteExpiresAt <= now) return "session_expired";
  if (session.accessExpiresAt <= now) return "access_token_expired";
}

export function describeDevice(row: DeviceRow): MobileDeviceSession {
  return {
    id: row.id,
    clientId: row.clientId,
    ssoIssuer: row.ssoIssuer,
    deviceName: row.deviceName,
    platform: row.platform,
    appVersion: row.appVersion,
    createdAt: new Date(row.createdAt).toISOString(),
    lastUsedAt: new Date(row.lastUsedAt).toISOString(),
    lastIp: row.lastIp,
    lastUserAgent: row.lastUserAgent,
    expiresAt: new Date(row.expiresAt).toISOString(),
    absoluteExpiresAt: new Date(row.absoluteExpiresAt).toISOString(),
  };
}

export function listDevices(db: DbLike, userId: string, now = Date.now()) {
  return db
    .select()
    .from(deviceSessions)
    .where(
      and(eq(deviceSessions.userId, userId), isNull(deviceSessions.revokedAt), gt(deviceSessions.expiresAt, now), gt(deviceSessions.absoluteExpiresAt, now)),
    )
    .orderBy(desc(deviceSessions.lastUsedAt))
    .all()
    .map(describeDevice);
}

/** Shorter policies take effect on existing devices. Increasing a limit never extends an issued session. */
export function capSsoDevices(db: DbLike, provider: { issuer: string; hours: number } | null, now = Date.now()) {
  const deadline = provider
    ? sql`case when ${deviceSessions.ssoIssuer} = ${provider.issuer} then ${deviceSessions.ssoAuthenticatedAt} + ${provider.hours * 3600_000} else ${now} end`
    : now;
  return db
    .update(deviceSessions)
    .set({
      absoluteExpiresAt: sql`min(${deviceSessions.absoluteExpiresAt}, ${deadline})`,
      expiresAt: sql`min(${deviceSessions.expiresAt}, ${deadline})`,
      accessExpiresAt: sql`min(${deviceSessions.accessExpiresAt}, ${deadline})`,
    })
    .where(
      and(
        isNotNull(deviceSessions.ssoIssuer),
        isNull(deviceSessions.revokedAt),
        sql`max(${deviceSessions.expiresAt}, ${deviceSessions.absoluteExpiresAt}, ${deviceSessions.accessExpiresAt}) > ${deadline}`,
      ),
    )
    .returning({ id: deviceSessions.id })
    .all();
}

export function deletionReason(session: Pick<DeviceRow, "revokedAt" | "revokeReason">) {
  return session.revokedAt !== null && session.revokeReason === "account_deleted" ? ("account_deleted" as const) : undefined;
}

export function deviceTerminalError(db: DbLike, tokenHash: string, now: number) {
  return db
    .select({ error: deviceTokenTombstones.error, reason: deviceTokenTombstones.reason })
    .from(deviceTokenTombstones)
    .where(and(eq(deviceTokenTombstones.tokenHash, tokenHash), gt(deviceTokenTombstones.retainUntil, now)))
    .get();
}

type DeviceCredential =
  | { error?: never; principal: MobilePrincipal; session: DeviceRow }
  | { error: "bad_token" | "access_token_expired" | DeviceTerminalError; reason?: "account_deleted" | null; principal?: never; session?: never };

export function deviceCredential(db: DbLike, token: string, now = Date.now()): DeviceCredential {
  if (!/^nm_at_[A-Za-z0-9_-]{43}$/.test(token)) return { error: "bad_token" } as const;
  return deviceCredentialByHash(db, hashToken(token), now);
}

export function deviceCredentialByHash(db: DbLike, tokenHash: string, now = Date.now()) {
  const row = db
    .select({ session: deviceSessions, user: users })
    .from(deviceSessions)
    .innerJoin(users, eq(users.id, deviceSessions.userId))
    .where(eq(deviceSessions.accessHash, tokenHash))
    .get();
  if (!row) return deviceTerminalError(db, tokenHash, now) ?? ({ error: "bad_token" } as const);
  const { session, user } = row;
  const error = deviceSessionError(session, now, () => eligibleDeviceUser(db, user));
  if (error === "session_revoked") return { error, reason: deletionReason(session) } as const;
  if (error) return { error } as const;
  const principal: MobilePrincipal = { kind: "mobile", user, sessionId: session.id, clientId: session.clientId };
  return { principal, session } as const;
}

export function deviceRequestDetails(req: FastifyRequest) {
  return { lastIp: req.ip, lastUserAgent: req.headers["user-agent"]?.slice(0, 512) ?? null };
}

export function noteDeviceUse(db: DbLike, session: DeviceRow, req: FastifyRequest, now = Date.now()) {
  const details = deviceRequestDetails(req);
  if (now - session.lastUsedAt < 60_000 && details.lastIp === session.lastIp && details.lastUserAgent === session.lastUserAgent) return;
  db.update(deviceSessions)
    .set({ lastUsedAt: now, ...details })
    .where(and(eq(deviceSessions.id, session.id), isNull(deviceSessions.revokedAt), eq(deviceSessions.generation, session.generation)))
    .run();
}

export function revokeDevices(
  db: DbLike,
  req: FastifyRequest | null,
  selector: { userId: string; sessionId?: string; exceptSessionId?: string },
  reason: DeviceRevokeReason,
  now = Date.now(),
) {
  const { userId, sessionId, exceptSessionId } = selector;
  // Ending more than one session also discards the account's sign-in approvals that no device has exchanged yet.
  if (!sessionId)
    db.delete(deviceAuthorizationCodes)
      .where(and(eq(deviceAuthorizationCodes.userId, userId), isNull(deviceAuthorizationCodes.sessionId)))
      .run();
  const scope = and(
    eq(deviceSessions.userId, userId),
    sessionId ? eq(deviceSessions.id, sessionId) : undefined,
    exceptSessionId ? ne(deviceSessions.id, exceptSessionId) : undefined,
  );
  return markDevicesRevoked(db, req, scope, reason, now).length;
}

/** Returns the audit ID only if this call ends a live device session. */
export function revokeReusedDevice(
  db: DbLike,
  req: FastifyRequest,
  selector: { userId: string; sessionId: string },
  reason: "code_reused" | "refresh_reused",
  now: number,
): string | undefined {
  const scope = and(eq(deviceSessions.userId, selector.userId), eq(deviceSessions.id, selector.sessionId));
  return markDevicesRevoked(db, req, scope, reason, now)[0];
}

export function revokeGuestDevices(db: DbLike, req: FastifyRequest) {
  const guestIds = db.select({ id: users.id }).from(users).where(eq(users.role, "guest"));
  db.delete(deviceAuthorizationCodes)
    .where(and(inArray(deviceAuthorizationCodes.userId, guestIds), isNull(deviceAuthorizationCodes.sessionId)))
    .run();
  return markDevicesRevoked(db, req, inArray(deviceSessions.userId, guestIds), "guests_disabled", Date.now()).length;
}

export function revokeAllDevices(db: DbLike, req: FastifyRequest) {
  db.delete(deviceAuthorizationCodes).where(isNull(deviceAuthorizationCodes.sessionId)).run();
  return markDevicesRevoked(db, req, undefined, "admin_revoked_all", Date.now()).length;
}

function markDevicesRevoked(db: DbLike, req: FastifyRequest | null, scope: SQL | undefined, reason: DeviceRevokeReason, now: number) {
  const revoked = db
    .update(deviceSessions)
    .set({ revokedAt: now, revokeReason: reason })
    .where(and(scope, isNull(deviceSessions.revokedAt), gt(deviceSessions.expiresAt, now), gt(deviceSessions.absoluteExpiresAt, now)))
    .returning({ id: deviceSessions.id, userId: deviceSessions.userId })
    .all();
  const auditIds = revoked.map(({ id, userId }) =>
    audit(
      db,
      req,
      {
        action: reason === "refresh_reused" ? "account.device_refresh_reused" : "account.device_session_revoked",
        target: { type: "session", id },
        details: { userId, reason },
      },
      { atomic: true },
    ),
  );
  tombstoneEndedDevices(db, now, scope);
  if (revoked.length) req?.server?.collab?.mobileAccess.deviceSessionsChanged(revoked.map(({ id }) => id));
  return auditIds;
}

const DEVICE_ACTIVITY = ["account.device_session_created", "account.device_session_revoked", "account.device_refresh_reused"] as const;

export function listDeviceActivity(db: DbLike, userId: string): MobileSessionActivity[] {
  return db
    .select({
      id: auditEvents.id,
      action: auditEvents.action,
      createdAt: auditEvents.createdAt,
      deviceName: deviceSessions.deviceName,
    })
    .from(auditEvents)
    .leftJoin(deviceSessions, and(eq(deviceSessions.id, auditEvents.targetId), eq(deviceSessions.userId, userId)))
    .where(
      and(
        inArray(auditEvents.action, DEVICE_ACTIVITY),
        or(
          and(eq(auditEvents.action, "account.device_session_created"), eq(auditEvents.actorId, userId)),
          sql`json_extract(${auditEvents.details}, '$.userId') = ${userId}`,
        ),
      ),
    )
    .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
    .limit(20)
    .all()
    .map(({ action, createdAt, ...entry }) => ({ ...entry, action: action as MobileSessionActivity["action"], createdAt: createdAt.toISOString() }));
}

export function revokeDeviceToken(db: Db, req: FastifyRequest, token: string) {
  if (token.length > 200) return;
  const digest = hashToken(token);
  db.transaction(
    (tx) => {
      const sessionId = token.startsWith(MOBILE_REFRESH_PREFIX)
        ? tx.select({ id: deviceRefreshTokens.sessionId }).from(deviceRefreshTokens).where(eq(deviceRefreshTokens.tokenHash, digest)).get()?.id
        : tx.select({ id: deviceSessions.id }).from(deviceSessions).where(eq(deviceSessions.accessHash, digest)).get()?.id;
      if (!sessionId) return;
      const session = tx.select({ userId: deviceSessions.userId }).from(deviceSessions).where(eq(deviceSessions.id, sessionId)).get();
      if (session) revokeDevices(tx, req, { userId: session.userId, sessionId }, "oauth_revoked");
    },
    { behavior: "immediate" },
  );
}

/** Called within the maintenance or revocation transaction. Remove the family and keep only token digests and their outcome. */
function tombstoneEndedDevices(db: DbLike, now: number, scope?: SQL) {
  const ended = and(scope, or(isNotNull(deviceSessions.revokedAt), lte(deviceSessions.expiresAt, now), lte(deviceSessions.absoluteExpiresAt, now)));
  const error = sql<DeviceTerminalError>`case when ${deviceSessions.revokedAt} is null then 'session_expired' else 'session_revoked' end`;
  const retainUntil = sql<number>`coalesce(${deviceSessions.revokedAt}, min(${deviceSessions.expiresAt}, ${deviceSessions.absoluteExpiresAt})) + ${DEVICE_TOMBSTONE_RETENTION_MS}`;
  const reason = sql<
    string | null
  >`case when ${deviceSessions.revokedAt} is not null and ${deviceSessions.revokeReason} = 'account_deleted' then 'account_deleted' end`;
  const terminal = { error: error.as("error"), retainUntil: retainUntil.as("retain_until"), reason: reason.as("reason") };
  db.insert(deviceTokenTombstones)
    .select(
      db
        .select({ tokenHash: deviceSessions.accessHash, ...terminal })
        .from(deviceSessions)
        .where(and(ended, gt(retainUntil, now))),
    )
    .run();
  db.insert(deviceTokenTombstones)
    .select(
      db
        .select({ tokenHash: deviceRefreshTokens.tokenHash, ...terminal })
        .from(deviceRefreshTokens)
        .innerJoin(deviceSessions, eq(deviceRefreshTokens.sessionId, deviceSessions.id))
        .where(and(ended, gt(retainUntil, now))),
    )
    .run();
  // Refresh recovery fields and consumed approvals are removed by foreign-key cascades.
  db.delete(deviceSessions).where(ended).run();
}

export function deviceRevocationRecorded(db: DbLike, userId: string, sessionId: string) {
  return !!db
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(
      and(
        // Match the partial index predicate in 0020_s02d_revocation_lookup. SQLite needs these constants at prepare time.
        sql`${auditEvents.targetType} = 'session' AND ${auditEvents.action} IN ('account.device_session_revoked', 'account.device_refresh_reused')`,
        eq(auditEvents.targetId, sessionId),
        sql`json_extract(${auditEvents.details}, '$.userId') = ${userId}`,
      ),
    )
    .get();
}

export function purgeDeviceSessions(db: Db, now = Date.now()) {
  db.transaction(
    (tx) => {
      tx.delete(deviceAuthorizationCodes)
        .where(and(isNull(deviceAuthorizationCodes.sessionId), lt(deviceAuthorizationCodes.expiresAt, now)))
        .run();
      tombstoneEndedDevices(tx, now);
      tx.delete(deviceTokenTombstones).where(lte(deviceTokenTombstones.retainUntil, now)).run();
    },
    { behavior: "immediate" },
  );
}
