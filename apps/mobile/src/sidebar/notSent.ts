import { isSavedSearchCommand, savedSearchRefusalMessage } from "../library/savedSearchCommands";
import { MINUTE } from "../plugins/timer/core/clock";
import { previewLogCandidate } from "../plugins/timer/tracking/model";
import { canRetryTimerLog, savedTimerEntry } from "../plugins/timer/tracking/journal";
import { isPropertyCommand, propertyDatabase } from "../database/schema/definition";
import { describePropertyFailure } from "../database/schema/notSent";
import { isPresentationCommand } from "../database/presentation/command";
import { arrangementReason } from "../database/presentation/notSent";
import { describeViewFailure } from "../database/view-config/notSent";
import { isViewCommand } from "../database/view-config/command";
import { isManyRowsCommand } from "../database/manyRows/command";
import { describeDatabaseFailure, describeManyRows, type DatabaseFailure, type FailureFormat } from "../database/notSent";
import { lifecycleLabels, type PageAction } from "../page-actions/model";
import { isStorageLimit, storedStorageLimitKey } from "../policy/storage-limit";
import type { NotSent } from "../sync";
import { COMMENT_REACTIONS, commentTextParts, type ReactionSign } from "../reuse/personal";
import { isDiscussionCommand, type DiscussionCommand } from "../sync/personal/commands";
import { isInboxCommand } from "../reminders/model";
import { isNoticeCommand, isWatchCommand } from "../notices/commands";
import { isLinkCommand } from "../pageLinks/commands";
import { displayHref } from "../reuse/pageLinks";
import { isTimerCommand } from "../plugins/timer/core/wire";
import { heldReason } from "../database/refusals";
import { breadcrumb, pageTitle, type Translate, type indexCatalog } from "./model";

type Catalog = ReturnType<typeof indexCatalog>;
type Value = NotSent["values"][string]["intent"];

function location(catalog: Catalog, value: Value | undefined, t: Translate) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const space = typeof value.workspaceId === "string" ? catalog.spaces.get(value.workspaceId) : undefined;
  const parent = typeof value.parentId === "string" ? catalog.pages.get(value.parentId) : undefined;
  if (parent) {
    const path = breadcrumb(catalog, parent, t);
    return [path.space, ...path.ancestors.map(({ title }) => title), pageTitle(parent, t)].join(" › ");
  }
  if (space) return [space.name, t("page.moveRoot")].join(" › ");
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function describeNotSent(record: NotSent | DatabaseFailure, catalog: Catalog, t: Translate, format?: FailureFormat) {
  const { command, values, reason, outcome, personal } = record;
  if (isSavedSearchCommand(command)) {
    const intent = "name" in command.payload ? command.payload.name : undefined;
    const label = {
      "savedSearch.create": "search.save",
      "savedSearch.rename": "mobileDiscovery.renameSearch",
      "savedSearch.reorder": "mobileDiscovery.reorderSearch",
      "savedSearch.delete": "search.deleteSaved",
    } as const;
    return {
      title: t("search.saved"),
      label: t(label[command.type]),
      intent,
      current: undefined,
      canRetry: false,
      copyText: intent,
      message: t(savedSearchRefusalMessage(reason, outcome?.outcome === "refused" ? outcome.message : undefined)),
    };
  }
  if (isViewCommand(command)) {
    const database = catalog.pages.get(command.payload.databaseId);
    return describeViewFailure(record, command, database && pageTitle(database, t), t);
  }
  if (isPresentationCommand(command)) {
    const database = catalog.pages.get(command.payload.databaseId);
    return {
      title: database ? pageTitle(database, t) : t("common.untitled"),
      label: t("arrange.title"),
      intent: undefined,
      current: undefined,
      message: arrangementReason(
        { reason, ...(outcome?.outcome === "refused" && outcome.reason === "validation" && { message: outcome.message }) },
        !!database?.locked,
        t,
      ),
      canRetry: reason === "clock_skew",
      copyText: undefined,
    };
  }
  if (command.type === "task.setDueDate" || command.type === "task.setAssignees") {
    return describeTaskEdit({ ...record, command }, catalog, t, format);
  }
  if (command.type === "task.check") {
    const page = catalog.pages.get(command.payload.pageId);
    const repeated = !!page && "taskDates" in record && record.taskDates?.repeated;
    return {
      title: page ? pageTitle(page, t) : t("tasks.title"),
      label: t(command.payload.checked ? "mobileTasks.complete" : "mobileTasks.reopen"),
      intent: page ? command.payload.text : undefined,
      current: page && "currentTaskText" in record ? record.currentTaskText : undefined,
      message: t(
        repeated
          ? "mobileTasks.alreadyRepeated"
          : reason === "locked"
            ? "error.pageLocked"
            : reason === "access_changed" || reason === "no_permission"
              ? "tasks.readOnly"
              : reason === "tasks_unavailable"
                ? "mobileTasks.unavailable"
                : reason === "task_not_listed"
                  ? "mobileTasks.notListed"
                  : reason === "clock_skew"
                    ? "mobileAccount.checkClock"
                    : "tasks.changed",
      ),
      canRetry:
        !!page &&
        !repeated &&
        !page.locked &&
        (page.role === "full" || page.role === "editor") &&
        reason !== "target_deleted" &&
        reason !== "tasks_unavailable",
      copyText: undefined,
    };
  }
  if (isLinkCommand(command)) {
    // The page that has the link. Of the other end nothing is said: it may be a page this person can't open any more.
    const page = catalog.pages.get(command.payload.id);
    const label = {
      "webLink.add": "links.webAdd",
      "webLink.rename": "common.rename",
      "webLink.remove": "links.removeShort",
      "pageLink.add": "links.pageAdd",
      "pageLink.remove": "links.removeShort",
    } as const;
    const url = command.type === "webLink.add" ? command.payload.url : undefined;
    return {
      title: page ? pageTitle(page, t) : t("links.title"),
      label: t(label[command.type]),
      intent: url ? displayHref(url) : command.type === "webLink.rename" ? command.payload.title : undefined,
      current: undefined,
      // The server's own words say what was wrong with it: too many, or an address it can't keep.
      message: reason === "validation" && outcome?.outcome === "refused" ? outcome.message : t(heldReason(reason)),
      canRetry: !["no_permission", "validation", "clock_skew", "id_reused"].includes(reason),
      copyText: url,
    };
  }
  if (isNoticeCommand(command)) {
    // Of a page that this account can't open any more, not even the title is said.
    const page = command.type === "page.watch" ? catalog.pages.get(command.payload.id) : command.type === "view.watch" ? catalog.pages.get(command.payload.databaseId) : undefined;
    const label = {
      "notices.read": "mobileReminders.markRead",
      "notices.done": "reminders.done",
      "notices.later": "notices.remindLater",
      "page.watch": isWatchCommand(command) && !command.payload.watching ? "watch.stop" : "watch.watch",
      "view.watch": isWatchCommand(command) && !command.payload.watching ? "watch.stop" : "watch.view",
    } as const;
    return {
      title: page ? pageTitle(page, t) : t("reminders.title"),
      label: t(command.type === "notices.later" && command.payload.until === null ? "notices.bringBack" : label[command.type]),
      intent: undefined,
      current: undefined,
      message: t(reason === "inbox_unavailable" ? "mobileReminders.olderServer" : heldReason(reason)),
      canRetry: reason !== "no_permission" && reason !== "clock_skew",
      copyText: undefined,
    };
  }
  if (isInboxCommand(command)) {
    const page = personal && catalog.pages.get(personal.pageId);
    return {
      title: page ? pageTitle(page, t) : t("reminders.title"),
      label: t(command.type === "reminder.dismiss" ? "reminders.done" : "mobileReminders.markRead"),
      intent: undefined,
      current: undefined,
      message: t(reason === "conflicted" ? "mobileSidebar.syncConflicted" : "mobileReminders.updateFailed"),
      canRetry: !!page && (reason === "clock_skew" || reason === "conflicted" || reason === "inbox_unavailable"),
      copyText: undefined,
    };
  }
  if (command.type === "timer.log") {
    return describeTimerLog({ ...record, command }, t, format);
  }
  if (isTimerCommand(command)) {
    const labels = {
      "timer.start": "mobileTimer.start",
      "timer.stop": "mobileTimer.stop",
      "timer.pause": "mobileTimer.pause",
      "timer.resume": "mobileTimer.resume",
      "timer.prefs.set": "plugins.saveSettings",
    } as const;
    return {
      title: t("mobileTimer.timer"),
      label: t(labels[command.type]),
      message: t(timerRefusal(reason)),
      canRetry: false,
      intent: undefined,
      current: undefined,
      copyText: undefined,
    };
  }
  if (isDiscussionCommand(command)) {
    const page = personal && catalog.pages.get(personal.pageId);
    const reaction = command.type === "comment.react" ? command.payload : undefined;
    const body = "body" in command.payload ? command.payload.body : reaction && reactionText(reaction.sign, t);
    // One with formatting without its signs, as in a notice.
    const formatted = "format" in command.payload && command.payload.format === "markdown";
    const said = (id: string) => {
      const linked = catalog.pages.get(id);
      return linked && pageTitle(linked, t);
    };
    const label = commentLabel(command);
    const current = values.body?.current;
    return {
      title: page ? pageTitle(page, t) : t("mobileDiscussion.unavailablePageTitle"),
      label: t(label),
      intent: body && formatted ? commentTextParts(body, { person: () => undefined, page: said }).map(({ text }) => text).join("") : body,
      current: typeof current === "string" ? current : undefined,
      message: t(commentRefusal(reason, command.type)),
      canRetry: !!page && page.role !== "viewer" && commentCanRetry(reason, command.type),
      copyText: reaction || body === undefined ? undefined : copiedComment(body),
    };
  }
  if (isManyRowsCommand(command)) {
    const database = catalog.pages.get(command.payload.databaseId);
    return describeManyRows(record, command, database && pageTitle(database, t), t, format);
  }
  if (isPropertyCommand(command)) return describePropertyFailure(record, command, catalog.pages.get(propertyDatabase(command)), t);
  const id = "id" in command.payload && typeof command.payload.id === "string" ? command.payload.id : undefined;
  const page = id ? catalog.pages.get(id) : undefined;
  const database = describeDatabaseFailure(record, page && pageTitle(page, t), t, format);
  if (database) {
    const destination = command.type === "row.create" && catalog.pages.get(command.payload.databaseId);
    const title = destination ? [pageTitle(destination, t), database.title].join(" › ") : database.title;
    return { ...database, title, canRetry: true, copyText: undefined };
  }
  const title = page ? pageTitle(page, t) : ("pageActionTitle" in record && record.pageActionTitle?.trim()) || t("common.untitled");
  if (Object.hasOwn(lifecycleLabels, command.type)) {
    const key = command.type as PageAction;
    return {
      title: key === "favorites.reorder" ? t("favorites.title") : title,
      label: t(lifecycleLabels[key]),
      intent: command.type === "page.setIcon" ? command.payload.icon ?? t("icon.remove") :
        "coverDraft" in record && record.coverDraft?.kind === "file" ? record.coverDraft.filename : undefined,
      current: key === "page.setIcon" && typeof values.icon?.current === "string" ? values.icon.current : undefined,
      message: t(record.coverPageTrashed
        ? "mobilePageActions.coverPageTrashed"
        : pageActionRefusal(reason === "cover_missing" && record.coverDraft?.kind === "file" ? "cover_page_unavailable" : reason, outcome?.outcome === "refused")),
      canRetry: record.coverCanRetry === true,
      copyText: undefined,
    };
  }
  const label =
    command.type === "page.rename"
      ? t("common.rename")
      : command.type === "page.move"
        ? t("page.moveSpaceButton")
        : command.type === "page.create"
          ? t("page.new")
          : t("mobileSidebar.changesNotSent");
  const titleText = (value: Value | undefined) => (typeof value === "string" ? value.trim() || t("common.untitled") : undefined);
  const rename = values.title;
  const move = values.location;
  const intent = rename ? titleText(rename.intent) : location(catalog, move?.intent, t);
  const current = rename ? titleText(rename.current) : location(catalog, move?.current, t);
  const message =
    reason === "locked"
      ? t("error.pageLocked")
      : reason === "conflict"
        ? t("mobileSidebar.syncConflicted")
        : reason === "dependency_failed"
          ? t("mobileView.dependencyFailed")
          : reason === "edit_base_requires_review"
            ? t("mobileSidebar.reviewEditBase")
            : command.type === "page.move"
              ? t("mobileSidebar.moveFailed")
              : t(heldReason(reason));
  return { title, label, intent, current, message, canRetry: true, copyText: undefined };
}

function assigneeCount(value: unknown) {
  const assignees = objectValue(value);
  if (!assignees) return;
  const count = (Array.isArray(assignees.userIds) ? assignees.userIds.length : 0) + (Array.isArray(assignees.groupIds) ? assignees.groupIds.length : 0);
  return count;
}

function describeTaskEdit(
  record: (NotSent | DatabaseFailure) & { command: Extract<NotSent["command"], { type: "task.setDueDate" | "task.setAssignees" }> },
  catalog: Catalog,
  t: Translate,
  format?: FailureFormat,
) {
  const { command, values, reason, outcome } = record;
  const page = catalog.pages.get(command.payload.pageId);
  const repeated = !!page && "taskDates" in record && record.taskDates?.repeated;
  const date = command.type === "task.setDueDate";
  const showDate = (value: unknown) =>
    typeof value === "string" ? new Intl.DateTimeFormat(format?.locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(value.slice(0, 10) + "T00:00:00Z")) + (value.length > 10 ? " " + value.slice(11, 16) : "") : t("tasks.group.none");
  const showAssignees = (value: unknown) => {
    const count = assigneeCount(value);
    return count === undefined ? undefined : count ? t("mobileTasks.assigneeSummary", { count }) : t("mobileTasks.noAssignees");
  };
  const current = date ? values.dueDate?.current : values.assignees?.current;
  const unavailable = !date && reason === "validation";
  return {
    title: page ? pageTitle(page, t) : t("tasks.title"),
    label: t(date ? (command.payload.date ? "mobileTasks.setDueDate" : "mobileTasks.clearDueDate") : "mobileTasks.setAssignees"),
    intent: page ? [("currentTaskText" in record && record.currentTaskText) || undefined, date ? showDate(command.payload.date) : showAssignees(command.payload)].filter(Boolean).join("\n") : undefined,
    current: page && current !== undefined ? (date ? showDate(current) : showAssignees(current)) : undefined,
    message:
      outcome?.outcome === "refused" && outcome.reason === "validation" && outcome.message && !unavailable
        ? outcome.message
        : t(
            repeated
              ? "mobileTasks.alreadyRepeated"
              : reason === "locked"
                ? "error.pageLocked"
                : reason === "access_changed" || reason === "no_permission"
                  ? "tasks.readOnly"
                  : reason === "tasks_unavailable"
                    ? "mobileTasks.editsUnavailable"
                    : reason === "task_not_listed" || reason === "target_deleted"
                      ? "mobileTasks.notListed"
                      : reason === "target_trashed"
                        ? "error.pageTrashed"
                        : unavailable
                          ? "mobileTasks.assigneeUnavailable"
                          : reason === "clock_skew"
                            ? "mobileAccount.checkClock"
                            : "mobileTasks.editChanged",
          ),
    canRetry:
      !!page &&
      !repeated &&
      !page.locked &&
      (page.role === "full" || page.role === "editor") &&
      reason !== "target_deleted" &&
      reason !== "target_trashed" &&
      reason !== "task_not_listed" &&
      reason !== "tasks_unavailable" &&
      reason !== "validation",
    copyText: undefined,
  };
}

export function describeTimerLog(record: NotSent & { command: Extract<NotSent["command"], { type: "timer.log" }> }, t: Translate, format?: FailureFormat) {
  const { command, reason, outcome, timerLog } = record;
  const candidate = timerLog?.candidate;
  const comment = candidate?.state.comment ?? command.payload.input.comment;
  const details = candidate ? previewLogCandidate(candidate) : command.payload.input;
  const title = timerLog?.trackerName || t("mobileTimer.timer");
  const showTime = (time: unknown) => typeof time === "string" && time.replace("T", " ");
  const duration =
    typeof details?.focusMs === "number"
      ? new Intl.NumberFormat(format?.locale, { style: "unit", unit: "minute", maximumFractionDigits: 2 }).format(details.focusMs / MINUTE)
      : undefined;
  const start = showTime(details?.start);
  const end = showTime(details?.end);
  const intent = [
    start && t("mobileTracker.logStarts", { time: start }),
    end && t("mobileTracker.logEnds", { time: end }),
    duration && t("mobileTracker.logDuration", { duration }),
    typeof comment === "string" && comment,
  ].filter(Boolean).join("\n");
  const message =
    savedTimerEntry(record)?.trashed
      ? t("mobileTracker.savedEntryTrashed")
      : reason === "dependency_failed" && timerLog?.endedElsewhere
        ? t("mobileTracker.logSessionChanged")
        : outcome?.outcome === "refused" && outcome.reason === "validation"
          ? outcome.message || t("mobileTracker.logValidation")
          : t(timerLogRefusal(reason));
  return {
    title,
    label: t("mobileTracker.logEntry"),
    message,
    canRetry: !candidate && canRetryTimerLog(reason),
    intent,
    current: undefined,
    copyText: intent ? [title, intent].join("\n") : undefined,
  };
}

function timerLogRefusal(reason: string): Parameters<Translate>[0] {
  switch (reason) {
    case "dependency_failed":
      return "mobileTracker.logBoundaryUnconfirmed";
    case "definition_edited":
      return "mobileTracker.logRetargeted";
    case "no_permission":
      return "mobileTracker.logAccess";
    case "locked":
      return "error.pageLocked";
    case "target_deleted":
    case "target_trashed":
      return "mobileTracker.logDeleted";
    case "validation":
    case "invalid_input":
      return "mobileTracker.logValidation";
    case "delivery_unconfirmed_after_reset":
      return "mobileTracker.logUnknown";
    case "delivery_unconfirmed_after_expiry":
    case "timer_log_expired":
    case "expired":
      return "mobileTracker.logExpired";
    case "timer_log_already_saved":
      return "mobileTracker.savedEntryNotice";
    case "timer_log_range":
      return "mobileTracker.logRange";
    case "timer_log_generation_changed":
      return "mobileTracker.logRestore";
    case "timer_log_review":
      return "mobileTracker.logReview";
    case "timer_tracker_needs_refresh":
      return "mobileTracker.logRefresh";
    default:
      return timerRefusal(reason);
  }
}

function timerRefusal(reason: string): Parameters<Translate>[0] {
  switch (reason) {
    case "conflicted":
      return "mobileTimer.conflict";
    case "dependency_failed":
    case "edit_base_requires_review":
      return "mobileTimer.reviewChange";
    case "validation":
    case "invalid_input":
      return "error.invalidInput";
    case "no_permission":
    case "timer_unavailable":
      return "mobileTimer.unavailable";
    default:
      return "mobileTimer.saveError";
  }
}

/** The text of a comment to go on with elsewhere: as it is stored, without the signs of its files, which are its own. */
export const copiedComment = (body: string) => body.replace(/!\[@\]\(\/api\/comments\/files\/[\da-f-]+\)/gi, "").trim();

export function commentLabel(command: DiscussionCommand): Parameters<Translate>[0] {
  switch (command.type) {
    case "comment.create":
      return "mobileDiscussion.startThread";
    case "comment.edit":
      return "comments.edit";
    case "comment.delete":
      return "comments.delete";
    case "comment.reply":
      return "mobileDiscussion.reply";
    case "comment.resolve":
      return command.payload.resolved ? "comments.resolve" : "comments.reopen";
    case "comment.react":
      return command.payload.given ? "comments.react" : "mobileDiscussion.takeBackReaction";
  }
}

export const reactionText = (sign: ReactionSign, t: Translate) => `${COMMENT_REACTIONS[sign]} ${t(`comments.reaction.${sign}`)}`;

export function commentCanRetry(reason: string | null, type: DiscussionCommand["type"]) {
  // A sign is given again under the comment itself.
  if (type === "comment.react") return reason === "clock_skew";
  return (
    reason !== "comment_delivery_unconfirmed" &&
    reason !== "comment_page_gone" &&
    reason !== "target_deleted" &&
    reason !== "comment_file_too_large" &&
    reason !== "comment_file_damaged" &&
    (type !== "comment.create" || (reason !== "delivery_unconfirmed_after_reset" && reason !== "delivery_unconfirmed_after_expiry"))
  );
}

export function commentRefusal(reason: string | null, type: DiscussionCommand["type"]): Parameters<Translate>[0] {
  if (isStorageLimit(reason)) return storedStorageLimitKey(reason);
  switch (reason) {
    case "comment_file_too_large":
      return "mobileDiscussion.fileTooLarge";
    case "comment_file_damaged":
      return "mobileDiscussion.fileDamaged";
    case "comment_file_refused":
    case "comment_file_missing":
      return "mobileDiscussion.fileRefused";
    case "access_changed":
    case "no_permission":
      return type === "comment.react" ? "mobileDiscussion.reactionRefused" : "mobileDiscussion.noPermission";
    case "reaction_refused":
      return "mobileDiscussion.reactionRefused";
    case "target_deleted":
      return type === "comment.create"
        ? "mobileDiscussion.pageGone"
        : type === "comment.edit" || type === "comment.delete"
          ? "mobileDiscussion.commentGone"
          : "mobileDiscussion.threadGone";
    case "conflicted":
      return type === "comment.edit" ? "mobileDiscussion.editConflict" : "mobileDiscussion.conflict";
    case "validation":
    case "invalid_input":
      return type === "comment.reply" ? "mobileDiscussion.invalidComment" : "mobileDiscussion.invalidWrite";
    case "comments_unavailable":
      return "mobileDiscussion.commandsUnavailable";
    case "comment_delivery_unconfirmed":
    case "delivery_unconfirmed_after_reset":
    case "delivery_unconfirmed_after_expiry":
      return "mobileDiscussion.unconfirmed";
    case "comment_not_cached":
      return "mobileDiscussion.noCache";
    case "comment_page_gone":
      return "mobileDiscussion.pageGone";
    case "comment_generation_changed":
      return "mobileDiscussion.serverRestored";
    case "comment_session_changed":
      return "mobileDiscussion.sessionChanged";
    case "dependency_failed":
      if (type === "comment.edit" || type === "comment.delete" || type === "comment.react") return "mobileDiscussion.prerequisiteFailed";
      return "mobileDiscussion.held";
    default:
      return type === "comment.reply" ? "mobileDiscussion.replyHeld" : "mobileDiscussion.held";
  }
}

function pageActionRefusal(reason: string, refused: boolean): Parameters<Translate>[0] {
  if (isStorageLimit(reason)) return storedStorageLimitKey(reason);
  switch (reason) {
    case "access_changed":
    case "no_permission":
      return "error.forbidden";
    case "target_trashed":
      return "error.pageTrashed";
    case "target_deleted":
      return "error.notFound";
    case "locked":
      return "error.pageLocked";
    case "conflict":
    case "conflicted":
    case "edit_base_requires_review":
      return "mobilePageActions.review";
    case "dependency_failed":
      return "mobilePageActions.dependencyRefused";
    case "trash_unsent_document":
      return "mobilePageActions.unsentDocument";
    case "delivery_unconfirmed_after_reset":
    case "delivery_unconfirmed_after_expiry":
    case "sidebar_delivery_unconfirmed":
      return "mobilePageActions.unconfirmed";
    case "cover_not_image":
      return "cover.notImage";
    case "cover_too_large":
      return "mobilePageActions.coverTooLarge";
    case "cover_missing":
      return "cover.photoNotFound";
    case "cover_page_unavailable":
      return "mobilePageActions.coverPageUnavailable";
    case "cover_draft_limit":
      return "mobilePageActions.coverUploadQuota";
    case "cover_draft_expired":
      return "cover.draftExpired";
    case "cover_retry_exhausted":
      return "mobilePageActions.coverRetryExhausted";
    case "cover_stage_failed":
    case "cover_local_missing":
    case "cover_refused":
      return "mobilePageActions.coverNotSent";
    case "expired":
      return "mobilePageActions.expired";
    case "cover_unavailable":
    case "sidebar_commands_unavailable":
      return "mobileSidebar.commandUnavailable";
    default:
      return refused ? "mobilePageActions.refused" : "mobilePageActions.unsaved";
  }
}
