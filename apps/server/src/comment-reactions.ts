import { REACTION_SIGNS, type CommentReaction, type ReactionSign } from "@nibloft/shared";
import { and, asc, eq, sql } from "drizzle-orm";
import { withoutTokenScope } from "./api-tokens.js";
import { commentNames, type CommentRow } from "./comments.js";
import type { DbLike } from "./db/index.js";
import { commentReactions } from "./db/schema.js";
import { noteReaction } from "./notices.js";

/** The reactions to comments that somebody was given (`listComments`), by comment. */
export function reactionsOfComments(db: DbLike, commentIds: string[]): Map<string, CommentReaction[]> {
  const found = new Map<string, CommentReaction[]>();
  if (!commentIds.length) return found;
  const rows = db
    .select()
    .from(commentReactions)
    .where(sql`${commentReactions.commentId} IN (SELECT value FROM json_each(${JSON.stringify(commentIds)}))`)
    .orderBy(asc(commentReactions.createdAt), sql`rowid`)
    .all();
  const names = commentNames(
    db,
    rows.map(({ userId }) => userId),
  );
  const bySign = new Map<string, CommentReaction["people"]>();
  for (const { commentId, sign, userId } of rows) {
    const key = `${commentId} ${sign}`;
    const people = bySign.get(key);
    const person = { id: userId, name: names.get(userId)?.name ?? "?" };
    if (people) people.push(person);
    else bySign.set(key, [person]);
  }
  for (const id of new Set(rows.map(({ commentId }) => commentId)))
    found.set(
      id,
      REACTION_SIGNS.flatMap((sign) => {
        const people = bySign.get(`${id} ${sign}`);
        return people ? [{ sign, people }] : [];
      }),
    );
  return found;
}

/** Gives a comment a sign, or takes it back. Doing it twice changes nothing. That they may is asked before. */
export function react(tx: DbLike, comment: CommentRow, pageId: string, userId: string, sign: ReactionSign, given: boolean) {
  const own = and(eq(commentReactions.commentId, comment.id), eq(commentReactions.userId, userId), eq(commentReactions.sign, sign));
  if (!given) return void tx.delete(commentReactions).where(own).run();
  const { changes } = tx.insert(commentReactions).values({ commentId: comment.id, userId, sign }).onConflictDoNothing().run();
  if (!changes || comment.authorId === userId) return;
  const about = { userId: comment.authorId, pageId, actorId: userId, at: Date.now() };
  // What the author may know of has nothing to do with the token of whoever reacts.
  withoutTokenScope(() => noteReaction(tx, about, comment.id, sign));
}
