import { eq, sql } from "drizzle-orm";
import * as Y from "yjs";
import { documentPageReferenceIds, t, type MobilePersonalCommand } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { encodeContent, saveDocumentContent } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { assertUnlocked } from "../../locks.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { assertDocumentBody } from "../../page-types.js";
import { readablePageTitles } from "../../permissions.js";
import { dismissReminder, syncReminders } from "../../reminders.js";
import { readNotifications, replyToThread, setThreadResolved } from "../../routes/comments.js";
import { findTaskByKey, findTasks, noteTaskChecked, rebuildPageTasks, setTaskChecked, taskText } from "../../tasks.js";
import { enqueueEffect } from "../commands/effects.js";
import type { CommandContext } from "../commands/handlers.js";
import { commandTime, createRevisions, invalidCommand, type Actor } from "../commands/revisions.js";
import type { CheckedCommandOutcome } from "../commands/store.js";
import { applyCommentWrite, recheckCommentWrite } from "./comment-commands.js";
import { comparePersonal, taskTargetId } from "./revisions.js";
import {
  deletedPersonalTarget,
  notificationAccess,
  notificationState,
  reminderAccess,
  reminderState,
  taskState,
  threadAccess,
  threadState,
} from "./targets.js";
import { applySavedSearch } from "../library/saved-searches.js";
import { applyTimer, checkTimerReplay, type TimerLogWrite } from "./timer.js";

type TaskCommand = Extract<MobilePersonalCommand, { type: "task.check" }>;
type LiveUpdate = { pageId: string; update: Uint8Array };

function taskPage(tx: DbLike, { userId, sessionId, incarnation }: Actor, secret: string, command: TaskCommand) {
  const { pageId, id, key } = command.payload;
  if (id !== taskTargetId(pageId, key)) throw invalidCommand();
  const revisions = createRevisions({ userId, sessionId, incarnation }, secret);
  const page = revisions.currentPage(tx, pageId, "editor");
  assertDocumentBody(page);
  assertUnlocked(page);
  return page;
}

function applyTask(app: FastifyInstance, ctx: CommandContext, command: TaskCommand, liveUpdates: LiveUpdate[]) {
  const { tx, actor, revisions, now } = ctx;
  const { pageId, key, text, checked, today } = command.payload;
  const page = taskPage(tx, actor, app.config.appSecret, command);
  if (page.template) throw deletedPersonalTarget();

  // Clone the editor state. The live document only receives the resulting update after commit.
  const doc = new Y.Doc();
  try {
    const live = app.collab.documents.get(pageId);
    if (live) Y.applyUpdate(doc, Y.encodeStateAsUpdate(live));
    const stored = tx.select({ state: pages.contentState }).from(pages).where(eq(pages.id, pageId)).get()?.state;
    if (stored) Y.applyUpdate(doc, stored);
    const task = findTaskByKey(findTasks(encodeContent(doc).json), key);
    if (!task) throw deletedPersonalTarget();
    const titles = readablePageTitles(tx, actor.userId, task.line ? documentPageReferenceIds(task.line) : []);
    if (taskText(task.line, (id) => titles.has(id), (id) => titles.get(id)) !== text) throw new HttpError(409, "task_changed", t("tasks.changed"));
    const stamp = comparePersonal(ctx, command, taskState(tx, revisions, page, key, task), "checked");

    if (!setTaskChecked(doc, task, checked, today)) throw deletedPersonalTarget();
    const encoded = encodeContent(doc);
    const at = new Date(now);
    saveDocumentContent(tx, pageId, encoded, { updatedAt: at, updatedBy: actor.userId });
    syncReminders(tx, pageId, encoded.json);
    rebuildPageTasks(tx, pageId, encoded.json, at);
    noteTaskChecked(tx, pageId, task.position, checked, at);
    const nextTask = findTaskByKey(findTasks(encoded.json), key)!;
    const current = taskState(tx, revisions, page, key, nextTask);
    stamp(pageId, current);
    enqueueEffect(tx, actor, command.id, { type: "personal_task", pageId });
    const target = taskState(tx, revisions, page, key, nextTask).snapshot();
    if (live) liveUpdates.push({ pageId, update: Y.encodeStateAsUpdate(doc, Y.encodeStateVector(live)) });
    return target;
  } finally {
    doc.destroy();
  }
}

export function personalHandlers(app: FastifyInstance, liveUpdates: LiveUpdate[], writeLog?: TimerLogWrite) {
  return (ctx: CommandContext, command: MobilePersonalCommand) => {
    const { tx, actor, revisions, now } = ctx;
    const { id } = command.payload;
    const userId = actor.userId;
    const at = new Date(now);

    switch (command.type) {
      case "savedSearch.create":
      case "savedSearch.rename":
      case "savedSearch.reorder":
      case "savedSearch.delete":
        return { target: applySavedSearch(ctx, command, app.config.appSecret) };
      case "task.check":
        return { target: applyTask(app, ctx, command, liveUpdates) };
      case "comment.create":
      case "comment.edit":
      case "comment.delete":
        return { target: applyCommentWrite(ctx, command) };
      case "comment.reply": {
        if (Object.keys(command.base).length) throw invalidCommand();
        const thread = threadAccess(tx, userId, id, true);
        const hash = canonicalPayloadHash(command);
        const previous = tx.get<{ threadId: string; commentId: string; hash: string }>(sql`
          SELECT thread_id AS threadId, comment_id AS commentId, input_hash AS hash
          FROM mobile_personal_replies WHERE user_id = ${userId} AND command_id = ${command.id}
        `);
        if (previous) {
          if (previous.threadId !== id || previous.hash !== hash) throw new HttpError(409, "id_reused", t("error.commandIdReused"));
          if (!tx.get(sql`SELECT 1 FROM comments WHERE id = ${previous.commentId} AND thread_id = ${id}`)) throw deletedPersonalTarget();
          return { target: threadState(tx, revisions, thread, previous.commentId).snapshot() };
        }
        const { id: commentId, notifications } = replyToThread(tx, thread, userId, command.payload.body);
        tx.run(sql`
          INSERT INTO mobile_personal_replies (user_id, command_id, thread_id, comment_id, input_hash, issued_at)
          VALUES (${userId}, ${command.id}, ${id}, ${commentId}, ${hash}, ${commandTime(command.id)})
        `);
        const deliveries = [...notifications];
        if (deliveries.length) enqueueEffect(tx, actor, command.id, { type: "personal_comment", deliveries });
        return { target: threadState(tx, revisions, threadAccess(tx, userId, id, true), commentId).snapshot() };
      }
      case "comment.resolve": {
        const thread = threadAccess(tx, userId, id, true);
        const before = threadState(tx, revisions, thread);
        const stamp = comparePersonal(ctx, command, before, "resolved");
        setThreadResolved(tx, id, userId, command.payload.resolved, at);
        stamp(thread.pageId, threadState(tx, revisions, threadAccess(tx, userId, id, true)));
        return { target: threadState(tx, revisions, threadAccess(tx, userId, id, true)).snapshot() };
      }
      case "reminder.dismiss": {
        const row = reminderAccess(tx, userId, id);
        const stamp = comparePersonal(ctx, command, reminderState(tx, revisions, row), "dismissed");
        dismissReminder(tx, userId, id, at);
        const current = reminderAccess(tx, userId, id);
        stamp(row.pageId, reminderState(tx, revisions, current));
        return { target: reminderState(tx, revisions, current).snapshot() };
      }
      case "notification.read":
      case "notification.dismiss": {
        const field = command.type === "notification.read" ? "read" : "dismissed";
        const row = notificationAccess(tx, userId, id);
        const stamp = comparePersonal(ctx, command, notificationState(tx, revisions, userId, id, row), field);
        if (field === "read") readNotifications(tx, userId, [id], at);
        else
          tx.run(sql`
          INSERT INTO mobile_personal_notification_dismissals(user_id, notification_id, dismissed_at)
          VALUES (${userId}, ${id}, ${now}) ON CONFLICT DO NOTHING
        `);
        const current = notificationAccess(tx, userId, id);
        stamp(row.pageId, notificationState(tx, revisions, userId, id, current));
        return { target: notificationState(tx, revisions, userId, id, current).snapshot() };
      }
      case "timer.start":
      case "timer.stop":
      case "timer.pause":
      case "timer.resume":
      case "timer.prefs.set":
      case "timer.log":
        return { target: applyTimer(app, ctx, command, writeLog) };
    }
  };
}

export function personalReplay(app: FastifyInstance) {
  return (tx: DbLike, actor: Actor, command: MobilePersonalCommand, payloadHash: string, outcome: CheckedCommandOutcome) => {
    const { id } = command.payload;
    switch (command.type) {
      case "savedSearch.create":
      case "savedSearch.rename":
      case "savedSearch.reorder":
      case "savedSearch.delete":
        return;
      case "task.check":
        taskPage(tx, actor, app.config.appSecret, command);
        return;
      case "comment.create":
      case "comment.edit":
      case "comment.delete":
        return recheckCommentWrite(tx, actor.userId, command, payloadHash, outcome, createRevisions(actor, app.config.appSecret));
      case "comment.reply":
      case "comment.resolve":
        threadAccess(tx, actor.userId, id, true);
        return;
      case "reminder.dismiss":
        reminderAccess(tx, actor.userId, id);
        return;
      case "notification.read":
      case "notification.dismiss":
        notificationAccess(tx, actor.userId, id);
        return;
      case "timer.start":
      case "timer.stop":
      case "timer.pause":
      case "timer.resume":
      case "timer.prefs.set":
      case "timer.log":
        checkTimerReplay(app, tx, actor, command);
    }
  };
}

export function publishLiveTasks(app: FastifyInstance, updates: LiveUpdate[]) {
  for (const { pageId, update } of updates.splice(0)) {
    const live = app.collab.documents.get(pageId);
    if (live) Y.applyUpdate(live, update);
  }
}
