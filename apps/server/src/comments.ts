import { and, asc, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { commentBodyInput, commentFileUrl, currentLocale, isCommentPicture, tIn, type CommentFile, type Locale } from "@nibloft/shared";
import { commentAsText, commentFileSign, mentionedIn, pagesLinkedIn, storedComment, type CommentText } from "@nibloft/shared/comment-format";
import type { DbLike } from "./db/index.js";
import { commentAttachments, commentLinks, comments, commentThreads, users } from "./db/schema.js";
import { parseBody } from "./http.js";
import { readablePageLabels } from "./item-links.js";

export type CommentRow = typeof comments.$inferSelect;
export type CommentFileRow = typeof commentAttachments.$inferSelect;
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

/** The files of comments that somebody was given (`listComments`), by comment, each in the order of its comment. */
export function filesOfComments(db: DbLike, commentIds: string[]): Map<string, CommentFileRow[]> {
  const found = new Map<string, CommentFileRow[]>();
  if (!commentIds.length) return found;
  const rows = db
    .select()
    .from(commentAttachments)
    .where(sql`${commentAttachments.commentId} IN (SELECT value FROM json_each(${JSON.stringify(commentIds)}))`)
    .orderBy(asc(commentAttachments.position))
    .all();
  for (const row of rows) {
    const list = found.get(row.commentId!);
    if (list) list.push(row);
    else found.set(row.commentId!, [row]);
  }
  return found;
}

export const toCommentFile = ({ id, filename, mimeType, size, width, height }: CommentFileRow): CommentFile => ({
  id,
  filename,
  mimeType,
  size,
  url: commentFileUrl(id),
  width,
  height,
});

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
 *
 * That it has pictures or files is said after the text, never what they are called. `fit` shortens the text before that, so
 * that it isn't cut off. The words are in `locale`, that of the request if not given.
 */
export function commentTexts(
  db: DbLike,
  userId: string,
  list: (CommentText & { id: string })[],
  { fit = (text) => text, locale = currentLocale() }: { fit?: (text: string) => string; locale?: Locale } = {},
): string[] {
  const names = commentNames(db, list.flatMap(mentionedIn));
  const linked = new Set(list.flatMap(pagesLinkedIn));
  const labels = linked.size ? readablePageLabels(db, userId, linked) : new Map<string, string>();
  const files = filesOfComments(
    db,
    list.map(({ id }) => id),
  );
  return list.map((comment) => {
    const text = fit(commentAsText(comment, { person: (id) => names.get(id)?.name, page: (id) => labels.get(id), file: () => "" }));
    const has = files.get(comment.id);
    return has ? `${text}${text && " "}[${sayFiles(has, locale)}]` : text;
  });
}

/** "2 pictures, file" */
function sayFiles(files: CommentFileRow[], locale: Locale): string {
  const pictures = files.filter(isCommentPicture).length;
  return [
    ...(pictures ? [tIn(locale, "comments.somePictures", { count: pictures })] : []),
    ...(files.length > pictures ? [tIn(locale, "comments.someFiles", { count: files.length - pictures })] : []),
  ].join(", ");
}

/**
 * What is stored of a comment somebody sends. One of nothing but files is the places of these files, so that no comment is
 * without a text, for whoever reads only that.
 */
export function commentToStore(sent: CommentText, appUrl: string, files: string[] = []): CommentText {
  if (!sent.body && files.length) return { body: files.map(commentFileSign).join("\n"), format: "markdown" };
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
