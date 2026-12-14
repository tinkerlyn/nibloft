import { dateFromString } from "../reuse/database";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import type { MobilePersonalCommand, MobilePersonalFrame } from "../reuse/personal";
import type { CommandContext } from "../sync/types";

export type InboxFrame = Extract<MobilePersonalFrame, { kind: "reminder" | "notification" }>;
export type ReminderFrame = Extract<InboxFrame, { kind: "reminder" }>;
export type ActivityFrame = Extract<InboxFrame, { kind: "notification" }>;
export type InboxCommand = Extract<MobilePersonalCommand, { type: "reminder.dismiss" | "notification.read" }>;

export function isInboxCommand(command: { type: string }): command is InboxCommand {
  return command.type === "reminder.dismiss" || command.type === "notification.read";
}

export type Inbox = {
  reminders: ReminderFrame[];
  activity: ActivityFrame[];
  limited: boolean;
  context?: CommandContext;
};

/** Count all unread activity, including items beyond the inbox preview. */
export function reminderBadge(inbox: Inbox, now: number) {
  let count = inbox.activity.filter(({ value }) => !value.read).length;
  let next: number | undefined;
  for (const { value } of inbox.reminders) {
    const due = Date.parse(value.remindAt);
    if (due <= now) count++;
    else if (due > now && (next === undefined || due < next)) next = due;
  }
  return { count, next };
}

export function inboxSections(inbox: Inbox, now: number) {
  const reminders = [...inbox.reminders].sort((a, b) => Date.parse(a.value.remindAt) - Date.parse(b.value.remindAt) || (a.tieOrder ?? 0) - (b.tieOrder ?? 0));
  return {
    activity: [...inbox.activity].sort((a, b) => b.value.createdAt.localeCompare(a.value.createdAt)).slice(0, 20),
    due: reminders.filter(({ value }) => Date.parse(value.remindAt) <= now),
    upcoming: reminders.filter(({ value }) => Date.parse(value.remindAt) > now),
  };
}

export function localReminders(inbox: Inbox, isDownloaded: (pageId: string) => boolean) {
  return inbox.reminders
    .filter(({ pageId }) => isDownloaded(pageId))
    .map(({ id, pageId, value }) => ({ reminderId: id, pageId, dueAt: Math.ceil(Date.parse(value.remindAt) / 1000) }));
}

export function visitedUnread(activity: readonly ActivityFrame[], previous?: ReadonlySet<string>) {
  return new Set([...(previous ?? []), ...activity.filter(({ value }) => !value.read).map(({ id }) => id)]);
}

type DatePreferences = Parameters<typeof intlLocale>;

export function reminderTimes({ date, remindAt }: ReminderFrame["value"], ...preferences: DatePreferences) {
  return {
    date: dateTimeFormat({ dateStyle: "medium", ...(date.includes("T") && { timeStyle: "short" }) }, intlLocale(...preferences)).format(dateFromString(date)),
    due: formatInboxInstant(remindAt, ...preferences),
  };
}

export function formatInboxInstant(value: string, ...preferences: DatePreferences) {
  return dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(...preferences)).format(new Date(value));
}
