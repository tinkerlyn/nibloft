import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  atLeast,
  commentBodyInput,
  commentMentions,
  type EmailKind,
  commentPlainText,
  createThreadInput,
  iconText,
  resolveThreadInput,
  t,
  tIn,
  type CommentNotification,
  type CommentThread,
  type Locale,
} from "@nibloft/shared";
import { commentNotifications, comments, commentThreads, pageMentions, pages, users } from "../db/schema.js";
import { assertDocumentBody } from "../page-types.js";
import { listPageMentions } from "../mentions.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getPageRole, requirePageRole } from "../permissions.js";
import { avatarUrl } from "../users.js";
import type { DbLike } from "../db/index.js";
import { personalEventRecipients } from "../mobile/personal/recipients.js";
import { requestChange } from "../change-context.js";
import { announceEvent } from "../event-handlers.js";
import { COMMENT_CREATED } from "../notices.js";
import { watchByItself } from "../watching.js";

const EXCERPT = 200;

/** Comment threads on pages, their replies, and the notifications they send to the people concerned. */
export const commentRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get<{ Params: { pageId: string } }>("/pages/:pageId/comments", async (req) => {
    const user = requireUser(req);
    commentPageAccess(db, user.id, req.params.pageId, false);
    return { threads: listThreads(db, req.params.pageId) };
  });

  app.post<{ Params: { pageId: string } }>("/pages/:pageId/comments", async (req) => {
    const user = requireUser(req);
    const { page } = commentPageAccess(db, user.id, req.params.pageId, true);
    const input = parseBody(createThreadInput, req.body);
    if (input.anchor) assertDocumentBody(page);
    const id = randomUUID();
    await deliverCommentPushes(app, db.transaction((tx) => [...startCommentThread(tx, page.id, user.id, input, id, undefined, requestChange(req).depth).notifications]));
    return { thread: listThreads(db, page.id, id)[0] };
  });

  app.post<{ Params: { threadId: string } }>("/comments/threads/:threadId/replies", async (req) => {
    const user = requireUser(req);
    const thread = commentThread(db, req.params.threadId);
    commentPageAccess(db, user.id, thread.pageId, true);
    const { body } = parseBody(commentBodyInput, req.body);
    await deliverCommentPushes(app, db.transaction((tx) => [...replyToThread(tx, thread, user.id, body, requestChange(req).depth).notifications]));
    return { thread: listThreads(db, thread.pageId, thread.id)[0] };
  });

  app.post<{ Params: { threadId: string } }>("/comments/threads/:threadId/resolve", async (req) => {
    const user = requireUser(req);
    const thread = commentThread(db, req.params.threadId);
    commentPageAccess(db, user.id, thread.pageId, true);
    const { resolved } = parseBody(resolveThreadInput, req.body);
    setThreadResolved(db, thread.id, user.id, resolved);
    return { thread: listThreads(db, thread.pageId, thread.id)[0] };
  });

  function requireOwnComment(userId: string, commentId: string) {
    const comment = findComment(db, commentId);
    if (!comment) throw notFound();
    return ownComment(db, userId, comment);
  }

  app.patch<{ Params: { id: string } }>("/comments/:id", async (req) => {
    const user = requireUser(req);
    const { comment, thread } = requireOwnComment(user.id, req.params.id);
    const { body } = parseBody(commentBodyInput, req.body);
    await deliverCommentPushes(app, db.transaction((tx) => [...editComment(tx, comment, body)]));
    return { thread: listThreads(db, thread.pageId, thread.id)[0] };
  });

  // The last comment of a thread takes the thread with it.
  app.delete<{ Params: { id: string } }>("/comments/:id", async (req) => {
    const user = requireUser(req);
    const { comment, thread } = requireOwnComment(user.id, req.params.id);
    const left = deleteComment(db, comment);
    return { thread: left ? listThreads(db, thread.pageId, thread.id)[0] : null };
  });

  app.get("/comments/notifications", async (req) => {
    const user = requireUser(req);
    return { notifications: listPersonalNotifications(db, user.id, user.locale as Locale) };
  });

  app.post("/comments/notifications/read", async (req) => {
    const user = requireUser(req);
    const { ids } = parseBody(z.object({ ids: z.array(z.string()).max(500).optional() }), req.body ?? {});
    readNotifications(db, user.id, ids);
    return { ok: true };
  });

};

export function commentPageAccess(db: DbLike, userId: string, pageId: string, write: boolean, opts?: { includeTrashed?: boolean }) {
  const access = requirePageRole(db, userId, pageId, "viewer", opts);
  if (access.page.kind === "database") throw new HttpError(400, "not_a_page", t("error.notAPage"));
  if (write && !atLeast(access.role, "commenter")) throw new HttpError(403, "forbidden", t("error.cannotComment"));
  return access;
}

export function commentThread(db: DbLike, threadId: string) {
  const thread = db.select().from(commentThreads).where(eq(commentThreads.id, threadId)).get();
  if (!thread) throw notFound();
  return thread;
}

export function findComment(db: DbLike, id: string) {
  return db.select().from(comments).where(eq(comments.id, id)).get();
}

/** Only its author changes or deletes a comment. */
export function ownComment(db: DbLike, userId: string, comment: typeof comments.$inferSelect, checkPage = commentPageAccess) {
  const thread = commentThread(db, comment.threadId);
  checkPage(db, userId, thread.pageId, true);
  if (comment.authorId !== userId) throw new HttpError(403, "forbidden", t("error.notYourComment"));
  return { comment, thread };
}

/** In a transaction, as for `replyToThread` and `editComment`. Going through `notifications` makes them, so do that in it, too. */
export function startCommentThread(
  db: DbLike,
  pageId: string,
  authorId: string,
  input: { body: string; anchor?: CommentThread["anchor"]; quote?: string },
  threadId: string,
  commentId?: string,
  depth = 0,
) {
  db.insert(commentThreads)
    .values({ id: threadId, pageId, anchorStart: input.anchor?.start ?? null, anchorEnd: input.anchor?.end ?? null, quote: input.anchor ? input.quote : "" })
    .run();
  return addThreadComment(db, threadId, authorId, input.body, commentId, depth);
}

export function editComment(db: DbLike, comment: typeof comments.$inferSelect, body: string, now = new Date()) {
  db.update(comments).set({ body, editedAt: now }).where(eq(comments.id, comment.id)).run();
  // Only the people newly mentioned hear about it.
  return commentPushes(db, comment.id, comment.authorId, body, comment.threadId, { reply: false, skip: commentMentions(comment.body) });
}

export function deleteComment(db: DbLike, comment: typeof comments.$inferSelect) {
  db.delete(comments).where(eq(comments.id, comment.id)).run();
  const left = db.select({ id: comments.id }).from(comments).where(eq(comments.threadId, comment.threadId)).get();
  if (!left) db.delete(commentThreads).where(eq(commentThreads.id, comment.threadId)).run();
  return !!left;
}

export function listPersonalNotifications(db: DbLike, userId: string, locale: Locale, references?: Set<string>) {
  const all = [...listNotifications(db, userId), ...listPageMentions(db, userId, locale, references)];
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 50);
}

export function readNotifications(db: DbLike, userId: string, ids?: string[], now = new Date()) {
  db.update(commentNotifications)
    .set({ readAt: now })
    .where(and(eq(commentNotifications.userId, userId), isNull(commentNotifications.readAt), ids ? inArray(commentNotifications.id, ids) : undefined))
    .run();
  db.update(pageMentions)
    .set({ readAt: now })
    .where(and(eq(pageMentions.userId, userId), isNull(pageMentions.readAt), ids ? inArray(pageMentions.id, ids) : undefined))
    .run();
}

export function setThreadResolved(db: DbLike, id: string, userId: string, resolved: boolean, now = new Date()) {
  db.update(commentThreads)
    .set(resolved ? { resolvedAt: now, resolvedBy: userId } : { resolvedAt: null, resolvedBy: null })
    .where(eq(commentThreads.id, id))
    .run();
}

export function replyToThread(db: DbLike, thread: typeof commentThreads.$inferSelect, authorId: string, body: string, depth = 0) {
  if (thread.resolvedAt) setThreadResolved(db, thread.id, authorId, false);
  return addThreadComment(db, thread.id, authorId, body, undefined, depth);
}

function addThreadComment(db: DbLike, threadId: string, authorId: string, body: string, id: string = randomUUID(), depth = 0) {
  const reply = !!db.select({ id: comments.id }).from(comments).where(eq(comments.threadId, threadId)).get();
  db.insert(comments).values({ id, threadId, authorId, body }).run();
  const { pageId } = commentThread(db, threadId);
  watchByItself(db, pageId, [authorId], "commented");
  announceEvent(db, { kind: COMMENT_CREATED, pageId, actorId: authorId, depth, content: { commentId: id } });
  return { id, notifications: commentPushes(db, id, authorId, body, threadId, { reply, skip: [] }) };
}

export type CommentPush = {
  userId: string;
  pageId: string;
  payload: { title: string; body: string; url: string; tag: string };
  kind: Extract<EmailKind, "mentions" | "replies">;
};

export async function deliverCommentPushes(app: FastifyInstance, deliveries: Iterable<CommentPush>) {
  for (const { userId, payload, kind } of deliveries) await app.notifier.push(userId, payload, kind);
}

function* commentPushes(db: DbLike, commentId: string, authorId: string, body: string, threadId: string, opts: { reply: boolean; skip: string[] }): Generator<CommentPush> {
  const thread = commentThread(db, threadId);
  const targets = personalEventRecipients(db, { kind: "comment", pageId: thread.pageId, threadId, authorId, body, ...opts });
  if (!targets.size) return;
  const page = db.select({ title: pages.title, icon: pages.icon }).from(pages).where(eq(pages.id, thread.pageId)).get()!;
  const names = userNames(db);
  const author = names.get(authorId)?.name ?? "?";
  const text = commentPlainText(body, (id) => names.get(id)?.name);

  for (const [userId, kind] of targets) {
    const target = names.get(userId);
    if (!target || kind === "reminder" || !atLeast(getPageRole(db, userId, thread.pageId), "viewer")) continue;
    const inserted = db
      .insert(commentNotifications)
      .values({ id: randomUUID(), userId, commentId, kind })
      .onConflictDoNothing()
      .returning({ id: commentNotifications.id })
      .get();
    if (!inserted) continue;
    if (kind === "mention") watchByItself(db, thread.pageId, [userId], "mentioned");
    const locale = target.locale as Locale;
    yield {
      userId,
      pageId: thread.pageId,
      payload: {
        title: tIn(locale, kind === "mention" ? "comments.pushMention" : "comments.pushReply", {
          name: author,
          page: `${iconText(page.icon)}${page.title || tIn(locale, "common.untitled")}`,
        }),
        body: text.slice(0, EXCERPT),
        url: `/page/${thread.pageId}?comment=${threadId}`,
        tag: commentId,
      },
      kind: kind === "mention" ? "mentions" : "replies",
    };
  }
}

function userNames(db: DbLike) {
  return new Map(
    db
      .select({ id: users.id, name: users.name, avatar: users.avatar, locale: users.locale })
      .from(users)
      .all()
      .map((u) => [u.id, u]),
  );
}

type CommentUser = { id: string; name: string; avatar: string | null };
type CommentNames = ReadonlyMap<string, CommentUser>;

export function commentNames(db: DbLike, ids: string[]): CommentNames {
  if (!ids.length) return new Map();
  return new Map(db.select({ id: users.id, name: users.name, avatar: users.avatar }).from(users)
    .where(inArray(users.id, [...new Set(ids)])).all().map((user) => [user.id, user]));
}

export function projectCommentThread(th: typeof commentThreads.$inferSelect, list: (typeof comments.$inferSelect)[], names: CommentNames): CommentThread {
  return {
    id: th.id,
    pageId: th.pageId,
    anchor: th.anchorStart && th.anchorEnd ? { start: th.anchorStart, end: th.anchorEnd } : null,
    quote: th.quote,
    resolvedAt: th.resolvedAt?.toISOString() ?? null,
    resolvedByName: th.resolvedBy ? (names.get(th.resolvedBy)?.name ?? null) : null,
    comments: list.map((c) => {
      const author = names.get(c.authorId);
      return {
        id: c.id,
        authorId: c.authorId,
        authorName: author?.name ?? "?",
        authorAvatarUrl: author ? avatarUrl(author) : null,
        body: c.body,
        createdAt: c.createdAt.toISOString(),
        editedAt: c.editedAt?.toISOString() ?? null,
      };
    }),
  };
}

/** A page's threads (or one of them), the open ones first, each with its comments in order. */
export function listThreads(db: DbLike, pageId: string, onlyThread?: string, limit = -1): CommentThread[] {
  const threads = db
    .select()
    .from(commentThreads)
    .where(onlyThread ? and(eq(commentThreads.pageId, pageId), eq(commentThreads.id, onlyThread)) : eq(commentThreads.pageId, pageId))
    .orderBy(asc(commentThreads.createdAt))
    .limit(limit)
    .all();
  if (!threads.length) return [];
  const list = db
    .select()
    .from(comments)
    .where(
      inArray(
        comments.threadId,
        threads.map((th) => th.id),
      ),
    )
    .orderBy(asc(comments.createdAt))
    .all();
  const names = userNames(db);
  const byThread = new Map<string, typeof list>();
  for (const comment of list) {
    const thread = byThread.get(comment.threadId);
    if (thread) thread.push(comment);
    else byThread.set(comment.threadId, [comment]);
  }
  return threads
    .map((th) => projectCommentThread(th, byThread.get(th.id) ?? [], names))
    .sort((a, b) => Number(!!a.resolvedAt) - Number(!!b.resolvedAt));
}

/** The user's latest mentions and replies, on pages they can still read, or those with these ids. */
export function listNotifications(db: DbLike, userId: string, ids?: string[]): CommentNotification[] {
  const rows = db
    .select({
      n: commentNotifications,
      body: comments.body,
      actorId: comments.authorId,
      threadId: comments.threadId,
      pageId: commentThreads.pageId,
      title: pages.title,
      icon: pages.icon,
    })
    .from(commentNotifications)
    .innerJoin(comments, eq(comments.id, commentNotifications.commentId))
    .innerJoin(commentThreads, eq(commentThreads.id, comments.threadId))
    .innerJoin(pages, eq(pages.id, commentThreads.pageId))
    .where(and(eq(commentNotifications.userId, userId), ids && inArray(commentNotifications.id, ids)))
    .orderBy(desc(commentNotifications.createdAt))
    .limit(ids ? -1 : 50)
    .all();
  const names = commentNames(db, rows.flatMap(({ actorId, body }) => [actorId, ...commentMentions(body)]));
  return rows
    .filter((r) => atLeast(getPageRole(db, userId, r.pageId), "viewer"))
    .map((r) => ({
      id: r.n.id,
      kind: r.n.kind,
      pageId: r.pageId,
      pageTitle: r.title,
      pageIcon: r.icon,
      threadId: r.threadId,
      actorName: names.get(r.actorId)?.name ?? "?",
      excerpt: commentPlainText(r.body, (id) => names.get(id)?.name).slice(0, EXCERPT),
      createdAt: r.n.createdAt.toISOString(),
      read: !!r.n.readAt,
    }));
}
