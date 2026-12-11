import type { NotSent } from "../sync";
import { isInboxCommand } from "../reminders/model";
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

export function describeNotSent({ command, values, reason, personal }: NotSent, catalog: Catalog, t: Translate) {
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
  if (command.type === "comment.reply" || command.type === "comment.resolve") {
    const page = personal && catalog.pages.get(personal.pageId);
    const reply = command.type === "comment.reply";
    return {
      title: page ? pageTitle(page, t) : t("mobileDiscussion.unavailablePageTitle"),
      label: t(reply ? "mobileDiscussion.reply" : command.payload.resolved ? "comments.resolve" : "comments.reopen"),
      intent: reply ? command.payload.body : undefined,
      current: undefined,
      message: t(commentRefusal(reason, reply)),
      canRetry: !!page && page.role !== "viewer" && reason !== "comment_delivery_unconfirmed" && reason !== "target_deleted",
      copyText: reply ? command.payload.body : undefined,
    };
  }
  const id = "id" in command.payload && typeof command.payload.id === "string" ? command.payload.id : undefined;
  const page = id ? catalog.pages.get(id) : undefined;
  const title = page ? pageTitle(page, t) : t("common.untitled");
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
        : command.type === "page.move"
          ? t("mobileSidebar.moveFailed")
          : t("mobileSidebar.editFailed");
  return { title, label, intent, current, message, canRetry: true, copyText: undefined };
}

export function commentRefusal(reason: string | null, reply: boolean): Parameters<Translate>[0] {
  switch (reason) {
    case "access_changed":
    case "no_permission":
      return "mobileDiscussion.noPermission";
    case "target_deleted":
      return "mobileDiscussion.threadGone";
    case "conflicted":
      return "mobileDiscussion.conflict";
    case "validation":
    case "invalid_input":
      return "mobileDiscussion.invalidComment";
    case "comments_unavailable":
      return "mobileDiscussion.commandsUnavailable";
    case "comment_delivery_unconfirmed":
    case "delivery_unconfirmed_after_reset":
    case "delivery_unconfirmed_after_expiry":
      return "mobileDiscussion.unconfirmed";
    default:
      return reply ? "mobileDiscussion.replyHeld" : "mobileDiscussion.held";
  }
}
