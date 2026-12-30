import { and, asc, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { commentBodyInput } from "@nibloft/shared";
import { commentAsText, mentionedIn, pagesLinkedIn, storedComment, type CommentText } from "@nibloft/shared/comment-format";
import type { DbLike } from "./db/index.js";
import { commentLinks, comments, commentThreads, users } from "./db/schema.js";
import { parseBody } from "./http.js";
import { readablePageLabels } from "./item-links.js";

export type CommentRow = typeof comments.$inferSelect;
type Which = { page: string } | { threads: string[] } | { ids: string[] } | { linkingTo: string };
type Asked = Which & {
  /** Who gets to read them. That they may read the page is asked before. */
  userId: string;
  /** From this moment on (ms). */
  since?: number;
  /** "place": in the order they were stored, from the one after `after`, for lists read in portions. Else by time. */
  order?: "oldest" | "newest" | "place";
  after?: number;
  limit?: number;
};

const place = sql<number>`"comments".rowid`;
const among = (column: SQL | typeof comments.id | typeof comments.threadId, ids: string[]) =>
  sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/**
 * The comments that somebody is given. Every list of comments is made from these: the panel on the web, both copies of the
 * iPad, the activity list, notices and their e-mails, backlinks. A rule on which comments a person may see (`historyStart`
 * for who came into a project later, C28.6) belongs here and nowhere else. Counting them, or finding a thread or somebody's
 * own comment by its id, says nothing of what is in them and doesn't come here.
 */
export function listComments(db: DbLike, { since, order = "oldest", after, limit = -1, ...which }: Asked) {
  const wanted =
    "page" in which
      ? eq(commentThreads.pageId, which.page)
      : "threads" in which
        ? among(comments.threadId, which.threads)
        : "ids" in which
          ? among(comments.id, which.ids)
          : inArray(comments.id, db.select({ id: commentLinks.commentId }).from(commentLinks).where(eq(commentLinks.targetId, which.linkingTo)));
  return db
    .select({ row: comments, pageId: commentThreads.pageId, place })
    .from(comments)
    .innerJoin(commentThreads, eq(commentThreads.id, comments.threadId))
    .where(
      and(
        wanted,
        since === undefined ? undefined : gte(comments.createdAt, new Date(since)),
        after === undefined ? undefined : sql`${place} > ${after}`,
      ),
    )
    .orderBy(...(order === "place" ? [place] : order === "newest" ? [desc(comments.createdAt), desc(place)] : [asc(comments.createdAt), place]))
    .limit(limit)
    .all();
}

type CommentUser = { id: string; name: string; avatar: string | null };
export type CommentNames = ReadonlyMap<string, CommentUser>;

export function commentNames(db: DbLike, ids: string[]): CommentNames {
  if (!ids.length) return new Map();
  return new Map(
    db
      .select({ id: users.id, name: users.name, avatar: users.avatar })
      .from(users)
      .where(inArray(users.id, [...new Set(ids)]))
      .all()
      .map((user) => [user.id, user]),
  );
}

/**
 * These comments as text without formatting, as a person reads them: whom they mention by name, and the pages they link to
 * by key and title as far as that person may see them, and the token of the request if it was made with one: what is made
 * for somebody else goes through `withoutTokenScope`. For every place that shows a comment without its formatting.
 */
export function commentTexts(db: DbLike, userId: string, list: CommentText[]): string[] {
  const names = commentNames(db, list.flatMap(mentionedIn));
  const linked = new Set(list.flatMap(pagesLinkedIn));
  const labels = linked.size ? readablePageLabels(db, userId, linked) : new Map<string, string>();
  return list.map((comment) => commentAsText(comment, { person: (id) => names.get(id)?.name, page: (id) => labels.get(id) }));
}

/** What is stored of a comment somebody sends. */
export function commentToStore(sent: CommentText, appUrl: string): CommentText {
  const { body, format } = storedComment(sent, appUrl);
  // Written anew, it can have become longer than a comment may be.
  return body === sent.body ? { body, format } : { ...parseBody(commentBodyInput, { body }), format };
}

/** Notes which pages a comment links to, for their backlinks. With the comment, its links go by themselves. */
export function noteCommentLinks(db: DbLike, commentId: string, comment: CommentText) {
  db.delete(commentLinks).where(eq(commentLinks.commentId, commentId)).run();
  const targets = pagesLinkedIn(comment);
  if (targets.length)
    db.insert(commentLinks)
      .values(targets.map((targetId) => ({ commentId, targetId })))
      .run();
}
