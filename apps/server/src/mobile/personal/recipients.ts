import { eq } from "drizzle-orm";
import { atLeast, commentMentions } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { comments, users } from "../../db/schema.js";
import { getPageRole } from "../../permissions.js";

type RecipientEvent =
  | { kind: "reminder"; pageId: string; userId: string }
  | { kind: "comment"; pageId: string; threadId: string; authorId: string; body: string; reply: boolean; skip: readonly string[] };

/** Call when creating or dispatching an event. Page access must still be live. */
export function personalEventRecipients(db: DbLike, event: RecipientEvent): Map<string, "reminder" | "mention" | "reply"> {
  if (event.kind === "reminder") {
    return atLeast(getPageRole(db, event.userId, event.pageId), "viewer") ? new Map([[event.userId, "reminder"]]) : new Map();
  }
  const targets = new Map<string, "mention" | "reply">();
  for (const id of commentMentions(event.body)) if (!event.skip.includes(id)) targets.set(id, "mention");
  if (event.reply) {
    for (const { id } of db.selectDistinct({ id: comments.authorId }).from(comments).where(eq(comments.threadId, event.threadId)).all()) {
      if (!targets.has(id)) targets.set(id, "reply");
    }
  }
  targets.delete(event.authorId);
  for (const id of targets.keys()) {
    if (!db.select({ id: users.id }).from(users).where(eq(users.id, id)).get() || !atLeast(getPageRole(db, id, event.pageId), "viewer")) {
      targets.delete(id);
    }
  }
  return targets;
}
