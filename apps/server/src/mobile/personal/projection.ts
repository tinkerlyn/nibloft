import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  atLeast,
  deviceComment,
  hasDocumentBody,
  MOBILE_PERSONAL_CATEGORIES,
  TASKS_DONE_DAYS,
  type Locale,
  type DeviceNotice,
  type MobileFeatureSpace,
  type MobileSavedSearch,
  type MobilePersonalCategory,
  type MobilePersonalFrame,
  type MobilePersonalItem,
} from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { reactionsOfComments } from "../../comment-reactions.js";
import { commentNames, filesOfComments, givenThread, listComments, threadsGiven, type ThreadRow } from "../../comments.js";
import { commentThreads } from "../../db/schema.js";
import { getPageMeta } from "../../pages.js";
import { getPageRole, historyStarts } from "../../permissions.js";
import type { MobileTimerHandlers } from "../../plugins.js";
import { listReminders, ReminderProjectionLimit } from "../../reminders.js";
import { listPersonalNotifications, projectCommentThread } from "../../routes/comments.js";
import { listOrderedTasks, TaskProjectionLimit } from "../../tasks.js";
import { createRevisions } from "../commands/revisions.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { taskTargetId } from "./revisions.js";
import {
  commentState,
  indexedTask,
  indexedTaskIdentity,
  notificationAccess,
  notificationState,
  reminderAccess,
  reminderState,
  taskState,
  threadState,
} from "./targets.js";
import { taskAssignees, type TaskMentionDirectory } from "./task-assignees.js";
import { projectTimer } from "./timer.js";

type ThreadEvent = Extract<MobilePersonalItem, { kind: "event" }>["value"];
const MAX_BYTES = 8 * 1024 * 1024;
const COMMENT_THREADS = 2400;
const COMMENT_FRAMES = 12_000;
const TASK_WORK = 20_000;
const REMINDER_FRAMES = 2000;
export const PERSONAL_PAGE_BYTES = 512 * 1024;
class PersonalProjectionLimit extends Error {}

function frame(item: MobilePersonalItem) {
  const encoded = JSON.stringify(item);
  return { size: Buffer.byteLength(encoded) + 128, value: { ...item, fingerprint: createHash("sha256").update(encoded).digest("base64url") } };
}

/** `row`: as the person is given it (`givenThread`), whose past of its page begins at `start`. */
function threadFrames(db: Db, userId: string, row: ThreadRow, start: number, editable: boolean, revisions: ReturnType<typeof createRevisions>) {
  const { id: threadId, pageId } = row;
  // Also of what they aren't given nothing is counted: that a limit was reached would tell of it, and take the thread from them.
  const theirs = sql`(created_at >= ${start} OR author_id = ${userId})`;
  const given = start ? sql`AND ${theirs}` : sql``;
  // What happened to a comment that they aren't given, and to the thread before it came to them.
  const told = start
    ? sql`AND CASE WHEN comment_id IS NULL THEN created_at >= ${start}
        ELSE comment_id IN (SELECT id FROM comments WHERE thread_id = ${threadId} AND ${theirs}) END`
    : sql``;
  const size = db.get<{ count: number; bytes: number }>(sql`
    SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes FROM (
      SELECT length(CAST(body AS BLOB)) AS bytes FROM comments WHERE thread_id = ${threadId} ${given}
      LIMIT ${COMMENT_FRAMES}
    )
  `)!;
  if (size.count >= COMMENT_FRAMES || size.bytes > MAX_BYTES) return;
  const eventLimit = COMMENT_FRAMES - size.count;
  const events = db.all<Omit<ThreadEvent, "createdAt"> & { at: number }>(sql`
    SELECT id, thread_id AS threadId, comment_id AS commentId, kind, created_at AS at FROM (
      SELECT * FROM (SELECT * FROM mobile_personal_thread_events
        WHERE recipient_id IS NULL AND thread_id = ${threadId} ${told} ORDER BY seq LIMIT ${eventLimit})
      UNION ALL
      SELECT * FROM (SELECT * FROM mobile_personal_thread_events
        WHERE recipient_id = ${userId} AND thread_id = ${threadId} ${told} ORDER BY seq LIMIT ${eventLimit})
    ) ORDER BY seq LIMIT ${eventLimit}
  `);
  if (events.length === eventLimit) return;

  const list = listComments(db, { userId, threads: [threadId], start }).map(({ row }) => row);
  const names = commentNames(db, [...list.map(({ authorId }) => authorId), ...(row.resolvedBy ? [row.resolvedBy] : [])]);
  const ids = list.map(({ id }) => id);
  const { comments: projected, ...thread } = projectCommentThread(row, list, names, filesOfComments(db, ids), reactionsOfComments(db, ids));
  const target = editable ? threadState(db, revisions, row).snapshot() : null;
  const items = [frame({ kind: "thread", id: threadId, pageId, value: thread, target })];
  let total = items[0]!.size;
  if (total > PERSONAL_PAGE_BYTES) return;
  for (const [i, comment] of projected.entries()) {
    const target = editable && comment.authorId === userId ? commentState(db, revisions, list[i]!).snapshot() : null;
    const item = frame({ kind: "comment", id: comment.id, pageId, value: { ...deviceComment(comment), threadId }, target });
    total += item.size;
    if (item.size > PERSONAL_PAGE_BYTES || total > MAX_BYTES) return;
    items.push(item);
  }
  for (const { at, ...event } of events) {
    // The first they are given begins the thread for them, as in the history.
    const kind = start && event.kind === "reply" && event.commentId === ids[0] ? "new_comment" : event.kind;
    const item = frame({ kind: "event", id: event.id, pageId, value: { ...event, kind, createdAt: new Date(at).toISOString() } });
    total += item.size;
    if (total > MAX_BYTES) return;
    items.push(item);
  }
  return { bytes: total, items };
}

function activity(db: Db, principal: MobilePrincipal, revisions: ReturnType<typeof createRevisions>) {
  const { id: userId } = principal.user;
  // SQLite orders account activity. Only readable threads spend the projection budget.
  const source = db.$client.prepare<[string, string, string, string], { threadId: string; pageId: string }>(`
    WITH participation(thread_id) AS (
      SELECT thread_id FROM mobile_personal_thread_starters WHERE user_id = ?
      UNION SELECT thread_id FROM comments WHERE author_id = ?
      UNION SELECT thread_id FROM mobile_personal_comment_mentions WHERE user_id = ?
      UNION SELECT thread_id FROM mobile_personal_notified_threads WHERE user_id = ?
    )
    SELECT t.id AS threadId, t.page_id AS pageId
    FROM participation
    JOIN comment_threads t ON t.id = participation.thread_id
    JOIN mobile_personal_thread_activity a ON a.thread_id = t.id
    JOIN pages p ON p.id = t.page_id
    WHERE p.deleted_at IS NULL AND p.kind <> 'database'
    ORDER BY a.last_at DESC, t.rowid DESC
  `);
  const roles = new Map<string, ReturnType<typeof getPageRole>>();
  const starts = historyStarts(db, userId);
  const given = new Map<string, Set<string>>();
  /** Asked once for each page, so that it doesn't take the longer, the more threads there are that they aren't told of. */
  const givenOf = (pageId: string, start: number) => {
    let ids = given.get(pageId);
    if (!ids) {
      const on = and(eq(commentThreads.pageId, pageId), threadsGiven(userId, start));
      const found = db.select({ id: commentThreads.id }).from(commentThreads).where(on).all();
      given.set(pageId, (ids = new Set(found.map(({ id }) => id))));
    }
    return ids;
  };
  const frames: MobilePersonalFrame[] = [];
  let threads = 0;
  let bytes = 0;
  let limited = false;

  for (const { threadId, pageId } of source.iterate(userId, userId, userId, userId)) {
    if (!roles.has(pageId)) roles.set(pageId, getPageRole(db, userId, pageId));
    const role = roles.get(pageId) ?? null;
    if (!atLeast(role, "viewer")) continue;
    const start = starts(pageId);
    if (start && !givenOf(pageId, start).has(threadId)) continue;
    const row = givenThread(db, userId, db.select().from(commentThreads).where(eq(commentThreads.id, threadId)).get()!, start);
    // Before it is counted: that the limit was reached would tell of threads that they aren't given.
    if (start === null || !row) continue;
    if (++threads > COMMENT_THREADS || frames.length === COMMENT_FRAMES || bytes === MAX_BYTES) return { frames, limited: true };
    const projected = threadFrames(db, userId, row, start, atLeast(role, "commenter"), revisions);
    // Skip a thread that cannot fit on its own. Otherwise keep the prefix that fits.
    if (!projected) {
      limited = true;
      continue;
    }
    if (frames.length + projected.items.length > COMMENT_FRAMES || bytes + projected.bytes > MAX_BYTES) return { frames, limited: true };
    bytes += projected.bytes;
    for (const { value } of projected.items) frames.push(value);
  }
  return { frames, limited };
}

/** With `includeNotices`: every kind of notice, and what a device needs to know of the reminders beside their frames. */
export interface PersonalNotices {
  notices: { pageId: string; value: DeviceNotice }[];
  limited: boolean;
  reminders: ReadonlyMap<string, { laterUntil?: string; databaseId?: string; source?: string }>;
}

export function projectPersonal(
  db: Db,
  principal: MobilePrincipal,
  incarnation: string,
  secret: string,
  now: number,
  directory: TaskMentionDirectory,
  timer?: { handlers: MobileTimerHandlers; prefsRev: number },
  searches?: MobileSavedSearch[],
  notices?: PersonalNotices,
  featureSpaces: MobileFeatureSpace[] = [],
) {
  const { user, sessionId } = principal;
  const revisions = createRevisions({ userId: user.id, sessionId, incarnation }, secret);
  const frames: MobilePersonalFrame[] = [];
  const limited: MobilePersonalCategory[] = [];
  const references = new Set<string>();
  let tasksTruncated = false;
  let next = 0;
  function transition(at: number) {
    if (at > now && (next === 0 || at < next)) next = at;
  }

  function* tasks(): Generator<MobilePersonalItem> {
    const result = listOrderedTasks(db, user.id, {}, new Date(now), TASK_WORK, references, directory.canShowMention);
    tasksTruncated = result.truncated;
    const metadata = new Map<string, ReturnType<typeof getPageMeta>>();
    for (const entry of [...result.tasks, ...result.done]) {
      // Open tasks carry the browser's order. Checked ones sort by their completion time on every client.
      const { order, ...task } = entry as typeof entry & { order?: { updatedAt: number; position: number } };
      if (task.checkedAt) transition(Date.parse(task.checkedAt) + TASKS_DONE_DAYS * 86_400_000 + 1);
      const id = taskTargetId(task.pageId, task.key);
      const { pageId, key } = task;
      const indexed = indexedTask(db, pageId, key);
      if (!metadata.has(pageId)) metadata.set(pageId, getPageMeta(db, pageId));
      const page = metadata.get(pageId);
      const canEdit = task.canEdit && !!page && hasDocumentBody(page);
      const identity = indexed && canEdit ? indexedTaskIdentity(db, pageId, indexed.position) : undefined;
      const target = page && indexed && identity ? taskState(revisions, id, page.createdAt, indexed, identity, task.text).snapshot() : null;
      const assignees = taskAssignees(indexed?.mentions ?? []);
      yield { kind: "task", id, pageId, value: { ...task, canEdit: !!target }, assignees, target, ...(order && { order }) };
    }
  }

  function* reminders(): Generator<MobilePersonalItem> {
    let time: string | undefined;
    let tieOrder = 0;
    for (const reminder of listReminders(db, user.id, new Date(now), REMINDER_FRAMES, references)) {
      if (!reminder.due) transition(Date.parse(reminder.remindAt));
      const target = reminderState(db, revisions, reminderAccess(db, user.id, reminder.id)).snapshot();
      tieOrder = reminder.remindAt === time ? tieOrder + 1 : 0;
      time = reminder.remindAt;
      yield { kind: "reminder", id: reminder.id, pageId: reminder.pageId, value: reminder, target, tieOrder, ...notices?.reminders.get(reminder.id) };
    }
  }

  function* notifications(): Generator<MobilePersonalItem> {
    if (notices) {
      for (const { pageId, value } of notices.notices) yield { kind: "notice", id: value.id, pageId, value };
      return;
    }
    for (const notification of listPersonalNotifications(db, user.id, user.locale as Locale, references)) {
      const row = notificationAccess(db, user.id, notification.id);
      const state = notificationState(db, revisions, user.id, notification.id, row);
      if (state.cells.get("dismissed")?.value) continue;
      yield { kind: "notification", id: notification.id, pageId: notification.pageId, value: notification, target: state.snapshot() };
    }
  }

  const projectors = { tasks, reminders, notifications };
  for (const category of MOBILE_PERSONAL_CATEGORIES) {
    if (category === "comments") {
      const comments = activity(db, principal, revisions);
      for (const item of comments.frames) frames.push(item);
      if (comments.limited) limited.push(category);
      continue;
    }
    const start = frames.length;
    let bytes = 0;
    try {
      for (const item of projectors[category]()) {
        const { size, value } = frame(item);
        bytes += size;
        const categoryBytes = category === "tasks" ? MAX_BYTES / 2 : MAX_BYTES / 4;
        if (size > PERSONAL_PAGE_BYTES || bytes > categoryBytes) throw new PersonalProjectionLimit();
        frames.push(value);
      }
    } catch (error) {
      if (!(error instanceof PersonalProjectionLimit || error instanceof TaskProjectionLimit || error instanceof ReminderProjectionLimit)) throw error;
      frames.length = start;
      limited.push(category);
      if (category === "tasks") tasksTruncated = false;
      // The task indexer can finish remaining work without another source write.
      if (category === "tasks") transition(now + 60_000);
    }
  }
  if (notices?.limited && !limited.includes("notifications")) limited.push("notifications");
  if (timer) frames.push(frame(projectTimer(revisions, timer.handlers, user, timer.prefsRev)).value);
  for (const search of searches ?? []) frames.push(frame({ kind: "savedSearch", id: search.id, pageId: null, value: search }).value);
  if (featureSpaces.length) frames.push(frame({ kind: "spaceFeatures", id: "spaceFeatures", pageId: null, value: { spaces: featureSpaces } }).value);
  return { frames, limited, next, references, tasksTruncated };
}
