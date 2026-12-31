import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  atLeast,
  createThreadInput,
  editCommentInput,
  type EmailKind,
  iconText,
  isCommentPicture,
  reactionSign,
  replyInput,
  resolveThreadInput,
  t,
  tIn,
  type CommentFile,
  type CommentNotification,
  type CommentReaction,
  type CommentThread,
  type LinkedPages,
  type Locale,
} from "@nibloft/shared";
import { mentionedIn, pagesLinkedIn, type CommentText } from "@nibloft/shared/comment-format";
import { withoutTokenScope } from "../api-tokens.js";
import { cleanDeletedAttachments, fetchModeOf, sendAttachment } from "../attachments.js";
import { discardWaitingFile, giveFiles, readableCommentFile, receiveCommentFile } from "../comment-files.js";
import { react, reactionsOfComments } from "../comment-reactions.js";
import {
  commentNames,
  commentTexts,
  commentToStore,
  filesOfComments,
  givenThread,
  listComments,
  noteCommentLinks,
  threadsGiven,
  toCommentFile,
  type CommentFileRow,
  type CommentNames,
  type CommentRow,
} from "../comments.js";
import { imageWidth, sendImageVariant } from "../image-variants.js";
import { commentNotifications, comments, commentThreads, pageMentions, pages, users } from "../db/schema.js";
import { assertDocumentBody } from "../page-types.js";
import { listPageMentions } from "../mentions.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { linkedPages, linksQuery } from "../item-links.js";
import { getPageRole, historyStart, requirePageRole } from "../permissions.js";
import { avatarUrl } from "../users.js";
import type { DbLike } from "../db/index.js";
import { personalEventRecipients } from "../mobile/personal/recipients.js";
import { requestChange } from "../change-context.js";
import { announceEvent } from "../event-handlers.js";
import { recordDeletedComment } from "../row-change-log.js";
import { COMMENT_CREATED } from "../notices.js";
import { watchByItself } from "../watching.js";

const EXCERPT = 200;
const shortened = (text: string) => text.slice(0, EXCERPT);

/** Comment threads on pages, their replies, and the notifications they send to the people concerned. */
export const commentRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const { dataDir } = app.config;
  /** Their records are gone, and with them all access. What can't be removed from the store now goes with the next sweep. */
  const removeFiles = (ids: string[]) =>
    cleanDeletedAttachments(db, dataDir, ids).catch((err) => app.log.warn({ err }, "Couldn't remove the files of a comment"));

  app.get<{ Params: { pageId: string } }>("/pages/:pageId/comments", async (req) => {
    const user = requireUser(req);
    commentPageAccess(db, user.id, req.params.pageId, false);
    return { threads: listThreads(db, user.id, req.params.pageId) };
  });

  // The pages that the comments of a page link to, as `GET /pages/:id/links` has those of its text.
  app.get<{ Params: { pageId: string }; Querystring: { ids?: string } }>("/pages/:pageId/comments/links", async (req): Promise<LinkedPages> => {
    const user = requireUser(req);
    commentPageAccess(db, user.id, req.params.pageId, false);
    const { ids } = parseBody(linksQuery, req.query);
    return linkedPages(db, user.id, ids ?? listComments(db, { userId: user.id, page: req.params.pageId }).flatMap(({ row }) => pagesLinkedIn(row)));
  });

  // A picture or a file for a comment that is being written: sent first, and named in `files` when the comment is.
  app.post<{ Params: { pageId: string } }>("/pages/:pageId/comments/files", async (req): Promise<{ file: CommentFile }> => {
    const user = requireUser(req);
    return { file: await receiveCommentFile(req, user.id, (db) => commentPageAccess(db, user.id, req.params.pageId, true)) };
  });

  // Pictures are shown, `?w=640` at most that wide. Anything else is only ever saved, so that nothing in it can run here.
  app.get<{ Params: { id: string }; Querystring: { download?: string; w?: string } }>("/comments/files/:id", async (req, reply) => {
    const user = requireUser(req);
    const file = readableCommentFile(db, user.id, req.params.id);
    const download = req.query.download !== undefined || !isCommentPicture(file);
    const width = download ? null : imageWidth(req.query.w);
    if (width && (await sendImageVariant(reply, dataDir, file, width))) return reply;
    return sendAttachment(reply, dataDir, file, { download, range: req.headers.range, fetchMode: fetchModeOf(req) });
  });

  // One that waits for a comment and isn't wanted any more. Those of a comment go by changing or deleting it.
  app.delete<{ Params: { id: string } }>("/comments/files/:id", async (req) => {
    const user = requireUser(req);
    discardWaitingFile(db, user.id, req.params.id);
    await removeFiles([req.params.id]);
    return { ok: true };
  });

  app.post<{ Params: { pageId: string } }>("/pages/:pageId/comments", async (req) => {
    const user = requireUser(req);
    const { page } = commentPageAccess(db, user.id, req.params.pageId, true);
    const { anchor, quote, files, ...sent } = parseBody(createThreadInput, req.body);
    if (anchor) assertDocumentBody(page);
    const input = { anchor, quote, files, ...commentToStore(sent, app.config.appUrl, files) };
    const id = randomUUID();
    await deliverCommentPushes(app, db.transaction((tx) => [...startCommentThread(tx, page.id, user.id, input, id, undefined, requestChange(req).depth).notifications]));
    return { thread: listThreads(db, user.id, page.id, id)[0] };
  });

  app.post<{ Params: { threadId: string } }>("/comments/threads/:threadId/replies", async (req) => {
    const user = requireUser(req);
    const thread = threadForReader(db, user.id, req.params.threadId, true);
    const { files, ...sent } = parseBody(replyInput, req.body);
    const input = { files, ...commentToStore(sent, app.config.appUrl, files) };
    await deliverCommentPushes(app, db.transaction((tx) => [...replyToThread(tx, thread, user.id, input, requestChange(req).depth).notifications]));
    return { thread: listThreads(db, user.id, thread.pageId, thread.id)[0] };
  });

  app.post<{ Params: { threadId: string } }>("/comments/threads/:threadId/resolve", async (req) => {
    const user = requireUser(req);
    const thread = threadForReader(db, user.id, req.params.threadId, true);
    const { resolved } = parseBody(resolveThreadInput, req.body);
    setThreadResolved(db, thread.id, user.id, resolved);
    return { thread: listThreads(db, user.id, thread.pageId, thread.id)[0] };
  });

  function requireOwnComment(userId: string, commentId: string) {
    return ownComment(db, userId, findComment(db, commentId));
  }

  app.patch<{ Params: { id: string } }>("/comments/:id", async (req) => {
    const user = requireUser(req);
    const { comment, thread } = requireOwnComment(user.id, req.params.id);
    const { body, format = comment.format, files } = parseBody(editCommentInput, req.body);
    const input = commentToStore({ body, format }, app.config.appUrl, files);
    const { removed, deliveries } = db.transaction((tx) => {
      const removed = files ? giveFiles(tx, { ...comment, pageId: thread.pageId }, files) : [];
      return { removed, deliveries: [...editComment(tx, comment, input)] };
    });
    await removeFiles(removed);
    await deliverCommentPushes(app, deliveries);
    return { thread: listThreads(db, user.id, thread.pageId, thread.id)[0] };
  });

  // The last comment of a thread takes the thread with it.
  app.delete<{ Params: { id: string } }>("/comments/:id", async (req) => {
    const user = requireUser(req);
    const { thread, left, files } = db.transaction((tx) => {
      const { comment, thread } = ownComment(tx, user.id, findComment(tx, req.params.id), undefined, undefined, "full");
      const files = filesOfComments(tx, [comment.id]).get(comment.id) ?? [];
      if (comment.authorId !== user.id) recordDeletedComment(tx, requestChange(req), thread.pageId, comment);
      return { thread, files, left: deleteComment(tx, comment) };
    });
    await removeFiles(files.map(({ id }) => id));
    // Null also if only comments are left that they aren't given: that there are some isn't theirs to know.
    return { thread: (left && listThreads(db, user.id, thread.pageId, thread.id)[0]) || null };
  });

  // Whoever may comment may react, also on a locked page. A sign that is given twice, or taken back twice, is so once.
  for (const [method, given] of [["PUT", true], ["DELETE", false]] as const)
    app.route<{ Params: { id: string; sign: string } }>({
      ...{ method, url: "/comments/:id/reactions/:sign" },
      handler: async (req) => {
        const user = requireUser(req);
        const sign = parseBody(reactionSign, req.params.sign);
        const thread = db.transaction((tx) => {
          const comment = findComment(tx, req.params.id);
          if (!comment) throw notFound();
          const { pageId, id } = commentThread(tx, comment.threadId);
          // Before "you may not comment here", which would say that there is such a comment.
          if (!listComments(tx, { userId: user.id, ids: [comment.id] }).length) throw notFound();
          commentPageAccess(tx, user.id, pageId, true);
          react(tx, comment, pageId, user.id, sign, given);
          return { pageId, id };
        });
        return { thread: listThreads(db, user.id, thread.pageId, thread.id)[0] };
      },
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

/** The thread, for somebody who is given some of it: any other is answered like one that isn't there, before all else. */
export function threadForReader(db: DbLike, userId: string, threadId: string, write: boolean) {
  const thread = givenThread(db, userId, commentThread(db, threadId));
  if (!thread) throw notFound();
  commentPageAccess(db, userId, thread.pageId, write);
  return thread;
}

export function findComment(db: DbLike, id: string) {
  return db.select().from(comments).where(eq(comments.id, id)).get();
}

/**
 * Only its author changes or deletes a comment, or somebody with the role `others` on the page. One that isn't there, and one that
 * they aren't given, are `missing` alike.
 */
export function ownComment(db: DbLike, userId: string, comment: CommentRow | undefined, checkPage = commentPageAccess, missing = notFound, others?: "full") {
  if (!comment) throw missing();
  const thread = commentThread(db, comment.threadId);
  const start = historyStart(db, userId, thread.pageId);
  if (start && !listComments(db, { userId, ids: [comment.id] }).length) throw missing();
  const { role } = checkPage(db, userId, thread.pageId, true);
  if (comment.authorId !== userId && !(others && start !== null && atLeast(role, others))) throw new HttpError(403, "forbidden", t("error.notYourComment"));
  return { comment, thread };
}

/** A comment that somebody writes, with the ids of its files. */
type Said = CommentText & { files?: string[] };

/** In a transaction, as for `replyToThread` and `editComment`. Going through `notifications` makes them, so do that in it, too. */
export function startCommentThread(
  db: DbLike,
  pageId: string,
  authorId: string,
  input: Said & { anchor?: CommentThread["anchor"]; quote?: string },
  threadId: string,
  commentId?: string,
  depth = 0,
) {
  db.insert(commentThreads)
    .values({ id: threadId, pageId, anchorStart: input.anchor?.start ?? null, anchorEnd: input.anchor?.end ?? null, quote: input.anchor ? input.quote : "" })
    .run();
  return addThreadComment(db, threadId, authorId, input, commentId, depth);
}

export function editComment(db: DbLike, comment: CommentRow, { body, format }: CommentText, now = new Date()) {
  db.update(comments).set({ body, format, editedAt: now }).where(eq(comments.id, comment.id)).run();
  noteCommentLinks(db, comment.id, { body, format });
  // Only the people newly mentioned hear about it.
  return commentPushes(db, comment.id, comment.authorId, { body, format }, comment.threadId, { reply: false, skip: mentionedIn(comment) });
}

export function deleteComment(db: DbLike, comment: CommentRow) {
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

export function replyToThread(db: DbLike, thread: typeof commentThreads.$inferSelect, authorId: string, input: Said, depth = 0) {
  if (thread.resolvedAt) setThreadResolved(db, thread.id, authorId, false);
  return addThreadComment(db, thread.id, authorId, input, undefined, depth);
}

function addThreadComment(db: DbLike, threadId: string, authorId: string, { body, format, files = [] }: Said, id: string = randomUUID(), depth = 0) {
  const reply = !!db.select({ id: comments.id }).from(comments).where(eq(comments.threadId, threadId)).get();
  db.insert(comments).values({ id, threadId, authorId, body, format }).run();
  noteCommentLinks(db, id, { body, format });
  const { pageId } = commentThread(db, threadId);
  giveFiles(db, { id, pageId, authorId }, files);
  watchByItself(db, pageId, [authorId], "commented");
  announceEvent(db, { kind: COMMENT_CREATED, pageId, actorId: authorId, depth, content: { commentId: id } });
  return { id, notifications: commentPushes(db, id, authorId, { body, format }, threadId, { reply, skip: [] }) };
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

function* commentPushes(db: DbLike, commentId: string, authorId: string, comment: CommentText, threadId: string, opts: { reply: boolean; skip: string[] }): Generator<CommentPush> {
  const thread = commentThread(db, threadId);
  const targets = personalEventRecipients(db, { kind: "comment", pageId: thread.pageId, threadId, authorId, mentioned: mentionedIn(comment), ...opts });
  if (!targets.size) return;
  const page = db.select({ title: pages.title, icon: pages.icon }).from(pages).where(eq(pages.id, thread.pageId)).get()!;
  const names = userNames(db);
  const author = names.get(authorId)?.name ?? "?";

  for (const [userId, kind] of targets) {
    const target = names.get(userId);
    if (!target || kind === "reminder" || !atLeast(getPageRole(db, userId, thread.pageId), "viewer")) continue;
    // Changed to name somebody who isn't given it: it is from before the item came to them.
    if (!listComments(db, { userId, ids: [commentId] }).length) continue;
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
        // What it links to, each may see for themselves, whatever the token reaches with which it was written.
        body: withoutTokenScope(() => commentTexts(db, userId, [{ ...comment, id: commentId }], { fit: shortened, locale }))[0]!,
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

export function projectCommentThread(
  th: typeof commentThreads.$inferSelect,
  list: CommentRow[],
  names: CommentNames,
  files: ReadonlyMap<string, CommentFileRow[]>,
  reactions?: ReadonlyMap<string, CommentReaction[]>,
): CommentThread {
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
        format: c.format,
        files: (files.get(c.id) ?? []).map(toCommentFile),
        reactions: reactions?.get(c.id) ?? [],
        createdAt: c.createdAt.toISOString(),
        editedAt: c.editedAt?.toISOString() ?? null,
      };
    }),
  };
}

/** A page's threads (or one of them), the open ones first, each with its comments in order. */
export function listThreads(db: DbLike, userId: string, pageId: string, onlyThread?: string, limit = -1): CommentThread[] {
  const start = historyStart(db, userId, pageId);
  if (start === null) return [];
  const threads = db
    .select()
    .from(commentThreads)
    .where(and(eq(commentThreads.pageId, pageId), onlyThread ? eq(commentThreads.id, onlyThread) : undefined, threadsGiven(userId, start)))
    .orderBy(asc(commentThreads.createdAt))
    .limit(limit)
    .all()
    .flatMap((thread) => givenThread(db, userId, thread, start) ?? []);
  if (!threads.length) return [];
  const list = listComments(db, { userId, threads: threads.map((th) => th.id), start }).map(({ row }) => row);
  const names = userNames(db);
  const ids = list.map(({ id }) => id);
  const [files, reactions] = [filesOfComments(db, ids), reactionsOfComments(db, ids)];
  const byThread = new Map<string, typeof list>();
  for (const comment of list) {
    const thread = byThread.get(comment.threadId);
    if (thread) thread.push(comment);
    else byThread.set(comment.threadId, [comment]);
  }
  return threads
    .map((th) => projectCommentThread(th, byThread.get(th.id) ?? [], names, files, reactions))
    .sort((a, b) => Number(!!a.resolvedAt) - Number(!!b.resolvedAt));
}

/** The user's latest mentions and replies, on pages they can still read, or those with these ids. */
export function listNotifications(db: DbLike, userId: string, ids?: string[]): CommentNotification[] {
  const rows = db
    .select({ n: commentNotifications, pageId: commentThreads.pageId, title: pages.title, icon: pages.icon })
    .from(commentNotifications)
    .innerJoin(comments, eq(comments.id, commentNotifications.commentId))
    .innerJoin(commentThreads, eq(commentThreads.id, comments.threadId))
    .innerJoin(pages, eq(pages.id, commentThreads.pageId))
    .where(and(eq(commentNotifications.userId, userId), ids && inArray(commentNotifications.id, ids)))
    .orderBy(desc(commentNotifications.createdAt))
    .limit(ids ? -1 : 50)
    .all()
    .filter((r) => atLeast(getPageRole(db, userId, r.pageId), "viewer"));
  if (!rows.length) return [];
  const about = listComments(db, { userId, ids: rows.map(({ n }) => n.commentId) }).map(({ row }) => row);
  const texts = commentTexts(db, userId, about, { fit: shortened });
  const byId = new Map(about.map((comment, i) => [comment.id, { comment, text: texts[i]! }]));
  const names = commentNames(db, about.map(({ authorId }) => authorId));
  return rows.flatMap((r) => {
    const found = byId.get(r.n.commentId);
    if (!found) return [];
    return [
      {
        id: r.n.id,
        kind: r.n.kind,
        pageId: r.pageId,
        pageTitle: r.title,
        pageIcon: r.icon,
        threadId: found.comment.threadId,
        actorName: names.get(found.comment.authorId)?.name ?? "?",
        excerpt: found.text,
        createdAt: r.n.createdAt.toISOString(),
        read: !!r.n.readAt,
      },
    ];
  });
}
