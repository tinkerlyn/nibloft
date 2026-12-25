import { and, eq } from "drizzle-orm";
import type { DbLike } from "../db/index.js";
import { accountMailboxes } from "../db/schema.js";
import type { UserRow } from "../users.js";

export function hasVerifiedMailbox(db: DbLike, user: Pick<UserRow, "id" | "email" | "emailVerified">): boolean {
  return (
    user.emailVerified &&
    !!db
      .select({ id: accountMailboxes.userId })
      .from(accountMailboxes)
      .where(and(eq(accountMailboxes.userId, user.id), eq(accountMailboxes.email, user.email.toLowerCase())))
      .get()
  );
}

/** Record successful redemption of an account verification message inside the redemption transaction. */
export function verifyAccountMailbox(db: DbLike, userId: string, address: string) {
  const email = address.toLowerCase();
  db.insert(accountMailboxes).values({ userId, email }).onConflictDoUpdate({ target: accountMailboxes.userId, set: { email } }).run();
}
