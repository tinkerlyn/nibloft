import { and, eq, gt, lte, sql, type SQL } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { teamInvitations } from "./db/schema.js";

export const openTeamInvitation = (now = new Date()) => and(eq(teamInvitations.status, "pending"), gt(teamInvitations.expiresAt, now));
export const addressedTeamInvitation = (email: string) => sql`lower(${teamInvitations.email}) = ${email.toLowerCase()}`;

/** Record expiry in the same revision stream as other changes to the pending set. */
export function expireTeamInvitations(db: DbLike, scope: SQL, now: Date) {
  db.update(teamInvitations)
    .set({ status: "expired" })
    .where(and(scope, eq(teamInvitations.status, "pending"), lte(teamInvitations.expiresAt, now)))
    .run();
}
