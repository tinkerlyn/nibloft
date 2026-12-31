import { dateFromString } from "../reuse/database";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import type { MobilePersonalCommand } from "../reuse/personal";
import type { Inbox } from "../notices/model";

/** `notification.read` was how apps before the one inbox marked a mention as read. One may still be waiting. */
export type InboxCommand = Extract<MobilePersonalCommand, { type: "reminder.dismiss" | "notification.read" }>;

export function isInboxCommand(command: { type: string }): command is InboxCommand {
  return command.type === "reminder.dismiss" || command.type === "notification.read";
}

/** What this iPad reminds of by itself, on pages that it holds. */
export function localReminders({ items }: Inbox, isDownloaded: (pageId: string) => boolean) {
  return items
    .filter(({ reminder, pageId, notice }) => reminder && notice.doneAt === null && isDownloaded(pageId))
    .map(({ id, pageId, notice }) => ({ reminderId: id, pageId, dueAt: Math.ceil(Date.parse(notice.came) / 1000) }));
}

type DatePreferences = Parameters<typeof intlLocale>;

/** The date a reminder is about. */
export function formatReminderDate(date: string, ...preferences: DatePreferences) {
  return dateTimeFormat({ dateStyle: "medium", ...(date.includes("T") && { timeStyle: "short" }) }, intlLocale(...preferences)).format(dateFromString(date));
}

export function formatInboxInstant(value: string, ...preferences: DatePreferences) {
  return dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(...preferences)).format(new Date(value));
}
