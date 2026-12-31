import { and, eq, sql } from "drizzle-orm";
import { t, type MobileCommandTarget } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { pageTasks, reminders, type comments } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { requirePageRole } from "../../permissions.js";
import { threadForReader, type commentThread } from "../../routes/comments.js";
import type { createRevisions } from "../commands/revisions.js";
import { personalTarget } from "./revisions.js";
import { taskAssignees } from "./task-assignees.js";

type Revisions = ReturnType<typeof createRevisions>;

export const deletedPersonalTarget = () => new HttpError(404, "target_deleted", t("error.notFound"));

export function taskState(
  revisions: Revisions,
  id: string,
  created: Date,
  task: { checked: boolean; date: string | null; mentions: string[] },
  lineIdentity: string,
  text: string,
) {
  type Value = MobileCommandTarget["fields"][string]["value"];
  const values: [string, Value, unknown][] = [
    ["checked", task.checked, [lineIdentity, text]],
    ["dueDate", task.date, lineIdentity],
    ["assignees", taskAssignees(task.mentions), lineIdentity],
  ];
  // The line identity includes unrendered document content. Only the keyed digest crosses the wire.
  const cells = new Map(
    values.map(([field, value, identity]) => [field, { value, clock: 0, hash: revisions.privateTaskHash(id, field, value, identity) }]),
  );
  return revisions.project(id, created.getTime(), 0, cells);
}

export function indexedTask(db: DbLike, pageId: string, key: string) {
  return db
    .select()
    .from(pageTasks)
    .where(and(eq(pageTasks.pageId, pageId), key.startsWith("b:") ? eq(pageTasks.blockId, key.slice(2)) : eq(pageTasks.position, Number(key.slice(2)))))
    .get();
}

export function indexedTaskIdentity(db: DbLike, pageId: string, position: number) {
  return db.get<{ identity: string }>(sql`
    SELECT identity FROM mobile_personal_task_lines WHERE page_id = ${pageId} AND position = ${position}
  `)?.identity;
}

export function threadAccess(db: DbLike, userId: string, id: string, write: boolean) {
  return threadForReader(db, userId, id, write);
}

export function threadState(db: DbLike, revisions: Revisions, thread: ReturnType<typeof commentThread>, commentId?: string) {
  const event = db.get<{ created_at: number; id: string }>(sql`
    SELECT created_at, id FROM mobile_personal_thread_events
    WHERE thread_id = ${thread.id} AND kind IN ('resolve', 'reopen') ORDER BY seq DESC LIMIT 1
  `);
  const created = thread.createdAt.getTime();
  return personalTarget(db, revisions, "thread", thread.id, created, {
    // Never older than the thread, which for some begins later (`givenThread`). That it was resolved and opened again before is of its past.
    resolved:
      event && (thread.resolvedAt || event.created_at >= created)
        ? { value: !!thread.resolvedAt, clock: Math.max(event.created_at, created), identity: event.id }
        : { value: !!thread.resolvedAt, clock: 0 },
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
