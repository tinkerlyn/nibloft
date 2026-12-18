import type { FastifyRequest } from "fastify";
import { and, eq, gt, lt } from "drizzle-orm";
import type { Db, DbLike } from "../db/index.js";
import { loginChallenges, sessions, users } from "../db/schema.js";
import { purgeDeviceSessions, revokeDevices } from "../mobile/sessions/store.js";
import type { DeviceRevokeReason } from "../mobile/sessions/schema.js";
import { hashToken, newToken } from "./tokens.js";

export const SESSION_COOKIE = "nibloft_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** What a session made from another one (the desktop app's sign-in through the browser) takes over from it. */
export interface SessionOrigin {
  /** When the sign-in behind it happened: stored as the new session's `createdAt`. */
  authenticatedAt: Date;
  /** The new session ends then at the latest. */
  expiresAt: Date;
}

/**
 * A new browser session from now for `ttlMs`. The session's `createdAt` is when its sign-in happened, which the approval
 * policy for the apps reads (`browser-approval.ts`): a session made from another one (`from`) keeps that one's time and
 * ends no later than `from.expiresAt`, so it never looks fresher nor lasts longer.
 */
export function createSession(
  db: Db,
  userId: string,
  ttlMs = SESSION_TTL_MS,
  authSource: string | null = "local",
  from?: SessionOrigin,
): { token: string; expiresAt: Date } {
  const token = newToken();
  const now = Date.now();
  const createdAt = new Date(Math.min(from?.authenticatedAt.getTime() ?? now, now));
  const expiresAt = new Date(Math.min(now + ttlMs, from?.expiresAt.getTime() ?? Infinity));
  db.insert(sessions)
    .values({ tokenHash: hashToken(token), userId, expiresAt, authSource, createdAt })
    .run();
  return { token, expiresAt };
}

export function findSessionUser(db: DbLike, token: string) {
  return findSessionCredential(db, hashToken(token));
}

export function findSessionCredential(db: DbLike, digest: string) {
  return browserSessionCredential(db, digest)?.user ?? null;
}

export function browserSessionCredential(db: DbLike, digest: string) {
  const row = db
    .select({ user: users, authSource: sessions.authSource, authenticatedAt: sessions.createdAt, expiresAt: sessions.expiresAt })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.tokenHash, digest), gt(sessions.expiresAt, new Date())))
    .get();
  if (!row || row.user.disabled) return null;
  return row;
}

export function deleteSession(db: Db, token: string): void {
  db.delete(sessions)
    .where(eq(sessions.tokenHash, hashToken(token)))
    .run();
}

/**
 * Use the same transaction as the account change that ends these sessions. Pending two-factor challenges end too, in the
 * browser and on the iPad, so a password checked before a change or reset cannot complete afterwards.
 */
export function deleteUserSessions(db: DbLike, userId: string, req: FastifyRequest | null, reason: DeviceRevokeReason): void {
  db.delete(sessions).where(eq(sessions.userId, userId)).run();
  db.delete(loginChallenges).where(eq(loginChallenges.userId, userId)).run();
  revokeDevices(db, req, { userId }, reason);
}

export function purgeExpiredSessions(db: Db): void {
  db.delete(sessions).where(lt(sessions.expiresAt, new Date())).run();
  purgeDeviceSessions(db);
}
