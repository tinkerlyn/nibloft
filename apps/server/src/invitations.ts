import { and, eq, gt, isNull } from "drizzle-orm";
import type { Db, DbLike } from "./db/index.js";
import { invitations } from "./db/schema.js";
import { grantInvitedPage, guestInvitationStatus } from "./guests.js";
import { insertUser } from "./users.js";

export const openInvitation = (now = new Date()) => and(isNull(invitations.usedAt), gt(invitations.expiresAt, now));

export function invitationAcceptanceStatus(db: DbLike, invitation: typeof invitations.$inferSelect) {
  const status = guestInvitationStatus(db, invitation);
  if (status === "inviter_lost_access") {
    db.delete(invitations)
      .where(and(eq(invitations.id, invitation.id), isNull(invitations.usedAt)))
      .run();
  }
  return status;
}

export function redeemInvitation(db: Db, id: string, input: Omit<Parameters<typeof insertUser>[1], "role">) {
  return db.transaction(
    (tx) => {
      const now = new Date();
      const invitation = tx
        .select()
        .from(invitations)
        .where(and(eq(invitations.id, id), openInvitation(now)))
        .get();
      if (!invitation || invitationAcceptanceStatus(tx, invitation) !== "usable") return;
      const user = insertUser(tx, { ...input, role: invitation.role });
      grantInvitedPage(tx, invitation, user.id);
      tx.update(invitations).set({ usedAt: now, usedBy: user.id }).where(eq(invitations.id, id)).run();
      return user;
    },
    { behavior: "immediate" },
  );
}
