import { createHmac, timingSafeEqual } from "node:crypto";
import { and, asc, eq, gt } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { audit } from "../../../audit.js";
import type { DbLike } from "../../../db/index.js";
import { loginChallenges, sessions } from "../../../db/schema.js";
import { secretKey } from "../../../secrets.js";
import { revokeDevices } from "../../sessions/store.js";

/** What a device sees of a browser session: the web's own list shows the same sign-in and end times, nothing else. */
export interface BrowserSessionSummary {
  id: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * A browser session is stored under the SHA-256 of its cookie, which is also how the server looks it up. A device gets
 * a keyed digest of that instead, stable for the life of the session: it names the session without being usable to find
 * or present it anywhere else.
 */
function browserSessionId(appSecret: string, tokenHash: string) {
  return createHmac("sha256", secretKey(appSecret, "mobile-browser-session-id")).update(tokenHash).digest("base64url").slice(0, 32);
}

function liveBrowserSessions(db: DbLike, userId: string) {
  return db
    .select({ tokenHash: sessions.tokenHash, createdAt: sessions.createdAt, expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))
    .orderBy(asc(sessions.createdAt), asc(sessions.tokenHash))
    .all();
}

export function listBrowserSessions(db: DbLike, appSecret: string, userId: string): BrowserSessionSummary[] {
  return liveBrowserSessions(db, userId).map(({ tokenHash, createdAt, expiresAt }) => ({
    id: browserSessionId(appSecret, tokenHash),
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  }));
}

/** The stored digest of the caller's own live browser session with this ID, if there is one. */
export function findBrowserSession(db: DbLike, appSecret: string, userId: string, id: string): string | undefined {
  const wanted = Buffer.from(id);
  return liveBrowserSessions(db, userId).find(({ tokenHash }) => {
    const candidate = Buffer.from(browserSessionId(appSecret, tokenHash));
    return candidate.length === wanted.length && timingSafeEqual(candidate, wanted);
  })?.tokenHash;
}

/** Ends one of the caller's browser sessions. Returns false when it has already ended. */
export function endBrowserSession(db: DbLike, req: FastifyRequest, userId: string, id: string): boolean {
  const tokenHash = findBrowserSession(db, req.server.config.appSecret, userId, id);
  if (!tokenHash) return false;
  db.delete(sessions)
    .where(and(eq(sessions.userId, userId), eq(sessions.tokenHash, tokenHash)))
    .run();
  audit(db, req, { action: "auth.logout", details: { browserSession: id } }, { atomic: true });
  return true;
}

/**
 * Signs out everywhere except the calling device: every browser session, every other device session and the account's
 * pending two-factor sign-ins, as the web's sign-out everywhere does. The browser count is of live sessions only.
 * Personal API tokens and agent connections stay, as they do on the web, where they are revoked one by one in the
 * account's API section.
 */
export function endOtherSessions(db: DbLike, req: FastifyRequest, userId: string, keepSessionId: string) {
  // Expired rows not yet purged go too, as on the web, but only live sessions count: the ones the list showed.
  const now = Date.now();
  const browserSessions = db
    .delete(sessions)
    .where(eq(sessions.userId, userId))
    .returning({ expiresAt: sessions.expiresAt })
    .all()
    .filter(({ expiresAt }) => expiresAt.getTime() > now).length;
  db.delete(loginChallenges).where(eq(loginChallenges.userId, userId)).run();
  const deviceSessions = revokeDevices(db, req, { userId, exceptSessionId: keepSessionId }, "signed_out_everywhere");
  audit(db, req, { action: "auth.logout", details: { everywhere: true, exceptDeviceSession: keepSessionId } }, { atomic: true });
  return { browserSessions, deviceSessions };
}
