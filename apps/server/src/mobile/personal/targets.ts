import { and, eq, sql } from "drizzle-orm";
import { t } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { pages, pageTasks, reminders, type comments } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { requirePageRole } from "../../permissions.js";
import { commentPageAccess, commentThread } from "../../routes/comments.js";
import type { createRevisions } from "../commands/revisions.js";
import { personalTarget, taskTargetId } from "./revisions.js";

type Revisions = ReturnType<typeof createRevisions>;

export const deletedPersonalTarget = () => new HttpError(404, "target_deleted", t("error.notFound"));

export function taskState(
  db: DbLike,
  revisions: Revisions,
  page: Pick<typeof pages.$inferSelect, "id" | "createdAt">,
  key: string,
  task: {
    position: number;
    checked: boolean;
    blockId: string | null;
    text: string;
    date: string | null;
    repeat: string | null;
  },
) {
  const taskFields = [Number(task.checked), task.date, task.repeat];
  const identity = [task.blockId, task.text, ...taskFields];
  const stored = db.get<{ state: string; clock: number }>(sql`
    SELECT state, clock FROM mobile_personal_task_clocks WHERE page_id = ${page.id} AND position = ${task.position}
  `);
  const clock = stored?.state === JSON.stringify(identity) ? stored.clock : Math.max(Date.now(), (stored?.clock ?? 0) + 1);
  // The database clock follows the true text. The wire revision binds it without exposing a guessable hash.
  const wireIdentity = [task.blockId, revisions.privateTaskText(task.text), ...taskFields];
  return personalTarget(db, revisions, "task", taskTargetId(page.id, key), page.createdAt.getTime(), {
    checked: { value: task.checked, clock, identity, wireIdentity },
  });
}

export function taskStateFromList(db: DbLike, revisions: Revisions, pageId: string, key: string) {
  const page = db.select({ id: pages.id, createdAt: pages.createdAt }).from(pages).where(eq(pages.id, pageId)).get();
  const task = db
    .select()
    .from(pageTasks)
    .where(and(eq(pageTasks.pageId, pageId), key.startsWith("b:") ? eq(pageTasks.blockId, key.slice(2)) : eq(pageTasks.position, Number(key.slice(2)))))
    .get();
  return page && task ? taskState(db, revisions, page, key, task).snapshot() : null;
}

export function threadAccess(db: DbLike, userId: string, id: string, write: boolean) {
  const thread = commentThread(db, id);
  commentPageAccess(db, userId, thread.pageId, write);
  return thread;
}

export function threadState(db: DbLike, revisions: Revisions, thread: ReturnType<typeof commentThread>, commentId?: string) {
  const event = db.get<{ created_at: number; id: string }>(sql`
    SELECT created_at, id FROM mobile_personal_thread_events
    WHERE thread_id = ${thread.id} AND kind IN ('resolve', 'reopen') ORDER BY seq DESC LIMIT 1
  `);
  return personalTarget(db, revisions, "thread", thread.id, thread.createdAt.getTime(), {
    resolved: { value: !!thread.resolvedAt, clock: event?.created_at ?? 0, identity: event?.id },
    ...(commentId === undefined ? {} : { commentId: { value: commentId, clock: 0 } }),
  });
}

export function commentState(db: DbLike, revisions: Revisions, comment: typeof comments.$inferSelect) {
  return personalTarget(db, revisions, "comment", comment.id, comment.createdAt.getTime(), {
    body: { value: comment.body, clock: comment.editedAt?.getTime() ?? 0, identity: comment.syncClock },
  });
}

export function reminderAccess(db: DbLike, userId: string, id: string) {
  const row = db
    .select()
    .from(reminders)
    .where(and(eq(reminders.id, id), eq(reminders.userId, userId)))
    .get();
  if (!row) throw deletedPersonalTarget();
  requirePageRole(db, userId, row.pageId, "viewer");
  return row;
}

export function reminderState(db: DbLike, revisions: Revisions, row: typeof reminders.$inferSelect) {
  const changed = db.get<{ clock: number }>(sql`SELECT clock FROM mobile_personal_reminder_clocks WHERE id = ${row.id}`);
  return personalTarget(db, revisions, "reminder", row.id, row.createdAt.getTime(), {
    dismissed: { value: !!row.dismissedAt, clock: changed?.clock ?? 0, identity: row.remindAt.getTime() },
  });
}

export function notificationAccess(db: DbLike, userId: string, id: string) {
  const row = db.get<{ pageId: string; readAt: number | null; createdAt: number }>(sql`
    SELECT t.page_id AS pageId, n.read_at AS readAt, n.created_at AS createdAt
    FROM comment_notifications n JOIN comments c ON c.id = n.comment_id JOIN comment_threads t ON t.id = c.thread_id
    WHERE n.user_id = ${userId} AND n.id = ${id}
    UNION ALL
    SELECT page_id, read_at, created_at FROM page_mentions WHERE user_id = ${userId} AND id = ${id}
    LIMIT 1
  `);
  if (!row) throw deletedPersonalTarget();
  requirePageRole(db, userId, row.pageId, "viewer");
  return row;
}

export function notificationState(db: DbLike, revisions: Revisions, userId: string, id: string, row: ReturnType<typeof notificationAccess>) {
  const dismissed = db.get<{ clock: number }>(sql`
    SELECT dismissed_at AS clock FROM mobile_personal_notification_dismissals WHERE user_id = ${userId} AND notification_id = ${id}
  `);
  return personalTarget(db, revisions, "notification", id, row.createdAt, {
    read: { value: row.readAt !== null, clock: row.readAt ?? 0 },
    dismissed: { value: !!dismissed, clock: dismissed?.clock ?? 0 },
  });
}
