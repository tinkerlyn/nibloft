import { sql } from "drizzle-orm";
import { t, type MobilePersonalCommand } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import type { DbLike } from "../../db/index.js";
import { commentToStore } from "../../comments.js";
import { HttpError } from "../../http.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { dismissReminder } from "../../reminders.js";
import { readNotifications, replyToThread, setThreadResolved } from "../../routes/comments.js";
import { enqueueEffect } from "../commands/effects.js";
import type { CommandContext } from "../commands/handlers.js";
import { commandTime, createRevisions, invalidCommand, type Actor } from "../commands/revisions.js";
import type { CheckedCommandOutcome } from "../commands/store.js";
import { markDone, markRead, putOff } from "../../inbox.js";
import { requireWatchableView, setWatchingViewFrom } from "../../view-watching.js";
import { requireWatchable, setWatchingFrom } from "../../watching.js";
import { applySavedSearch } from "../library/saved-searches.js";
import { applyCommentWrite, applyReaction, reactionAccess, recheckCommentWrite } from "./comment-commands.js";
import { comparePersonal } from "./revisions.js";
import { applyTask, recheckTask, type LiveTaskUpdate } from "./task-commands.js";
import { deletedPersonalTarget, notificationAccess, notificationState, reminderAccess, reminderState, threadAccess, threadState } from "./targets.js";
import { applyTimer, checkTimerReplay, type TimerLogWrite } from "./timer.js";

export function personalHandlers(app: FastifyInstance, liveUpdates: LiveTaskUpdate[], writeLog?: TimerLogWrite) {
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
      case "task.setDueDate":
      case "task.setAssignees":
        return { target: applyTask(app, ctx, command, liveUpdates) };
      case "comment.create":
      case "comment.edit":
      case "comment.delete":
        return { target: applyCommentWrite(ctx, command, app.config.appUrl) };
      case "comment.react":
        return { target: applyReaction(ctx, command) };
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
        const { body, format = "plain", files } = command.payload;
        const { id: commentId, notifications } = replyToThread(tx, thread, userId, { ...commentToStore({ body, format }, app.config.appUrl, files), files });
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
      case "notices.read":
      case "notices.done":
      case "notices.later":
      case "page.watch":
      case "view.watch": {
        if (Object.keys(command.base).length) throw invalidCommand();
        // What came, came back or was decided after the person did this isn't meant.
        const then = new Date(Math.min(now, commandTime(command.id)));
        const fields = new Map<string, { value: boolean; clock: number; hash: string }>();
        // As in the browser, only their own notices: an id of anybody else's, or of none, changes nothing.
        if (command.type === "notices.read") markRead(tx, userId, command.payload.ids, then);
        else if (command.type === "notices.done") markDone(tx, userId, command.payload.ids, then);
        else if (command.type === "notices.later") {
          const { ids, until } = command.payload;
          putOff(tx, userId, ids, until === null ? null : new Date(until), new Date(now), then);
        }
        else {
          const { payload } = command;
          if (command.type === "page.watch") requireWatchable(tx, userId, id);
          // As in the browser, stopping is answered alike whether there is such a view or not.
          else if (payload.watching) requireWatchableView(tx, userId, id, command.payload.databaseId);
          const watching = (command.type === "page.watch" ? setWatchingFrom : setWatchingViewFrom)(tx, userId, id, payload.watching, then);
          fields.set("watching", { value: watching, clock: 0, hash: canonicalPayloadHash(watching) });
          // No frame says who watches, but a restored backup has to be noticed.
          tx.run(sql`UPDATE mobile_personal_clock SET seq = seq + 1 WHERE id = 1`);
        }
        return { target: revisions.project(id, 0, 0, fields).snapshot() };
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
      case "task.setDueDate":
      case "task.setAssignees":
        return recheckTask(app, tx, actor, command, outcome);
      case "comment.create":
      case "comment.edit":
      case "comment.delete":
        return recheckCommentWrite(tx, actor.userId, command, payloadHash, outcome, createRevisions(actor, app.config.appSecret));
      case "comment.react":
        reactionAccess(tx, actor.userId, id);
        return;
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
      case "notices.read":
      case "notices.done":
      case "notices.later":
        return;
      case "page.watch":
        requireWatchable(tx, actor.userId, id);
        return;
      case "view.watch":
        if (command.payload.watching) requireWatchableView(tx, actor.userId, id, command.payload.databaseId);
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

export function publishLiveTasks(app: FastifyInstance, updates: LiveTaskUpdate[]) {
  for (const { pageId, update, size, version, author } of updates) app.collab.publishStoredDocument(pageId, update, size, version, author);
}
