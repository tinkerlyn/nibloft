import { isWatchCommand } from "./commands";
import { optionChip } from "../design/tokens";
import { COMMENT_REACTIONS, NOTICE_KINDS, noticeState, type DeviceNotice, type MobileNoticeCommand, type NoticeKind, type NoticeList, type NoticeOption, type NoticeTimes } from "../reuse/notices";
import type { MobilePersonalFrame } from "../reuse/personal";
import type { CommandContext } from "../sync/types";

export type ReminderFrame = Extract<MobilePersonalFrame, { kind: "reminder" }>;
export type NoticeFrame = Extract<MobilePersonalFrame, { kind: "notice" }>;

export type InboxItem = {
  id: string;
  pageId: string;
  notice: DeviceNotice;
  /** A reminder that isn't done: one still to come is taken away by its own command. */
  reminder?: ReminderFrame;
};
export type Inbox = {
  items: InboxItem[];
  /** The server has more than it sent. */
  limited: boolean;
  /** This account's copy has every kind of notice. Without it (an older server) there are only the reminders. */
  complete: boolean;
  context?: CommandContext;
};
export type InboxGroup = {
  pageId: string;
  page: DeviceNotice["page"];
  items: (InboxItem & { unread: boolean; at: string })[];
};

/** The page or item a notice is about: the database an item is in, and the comment the notice tells of. */
export type NoticeTarget = { pageId: string; databaseId?: string; threadId?: string };

export const emptyInbox: Inbox = { items: [], limited: false, complete: true };

/** Whether this version of the app knows what a notice is about. A newer server may send another kind: it is kept, and shown by the version that knows it. */
export const knownKind = ({ value: { kind } }: NoticeFrame) => NOTICE_KINDS.includes(kind);

const known = <T extends NoticeOption | null | undefined>(option: T): T => option && { ...option, color: Object.hasOwn(optionChip, option.color) ? option.color : "gray" };
/** With the colours of options and the signs of reactions that this version knows. What is kept stays as it came. */
function knownParts(notice: DeviceNotice): DeviceNotice {
  const { status, reactions } = notice;
  return {
    ...notice,
    ...(status && { status: { ...(status.before !== undefined && { before: known(status.before) }), after: known(status.after) } }),
    ...(reactions && { reactions: { ...reactions, signs: reactions.signs.filter(({ sign }) => Object.hasOwn(COMMENT_REACTIONS, sign)) } }),
  };
}

export function itemOf(frame: ReminderFrame | NoticeFrame): InboxItem {
  const { id, pageId, value } = frame;
  if (frame.kind === "notice") return { id, pageId, notice: knownParts(frame.value) };
  const { pageTitle: title, pageIcon: icon, remindAt, text, date } = value as ReminderFrame["value"];
  const { laterUntil = null, databaseId = null, source = null } = frame;
  return {
    id,
    pageId,
    reminder: frame,
    notice: {
      id,
      kind: "reminder",
      actorName: null,
      automatic: false,
      excerpt: text,
      date,
      came: remindAt,
      read: false,
      laterUntil,
      doneAt: null,
      page: { title, icon, kind: databaseId ? "row" : "page", key: null, databaseId, source },
    },
  };
}

/** What a command makes of a notice, as the server will decide it (`markRead`, `markDone` and `putOff` in its inbox.ts). */
export function afterCommand<T extends NoticeTimes & { kind: NoticeKind }>(notice: T, command: MobileNoticeCommand, at: number): T {
  const { kind, came, laterUntil, doneAt } = notice;
  if (isWatchCommand(command) || (kind === "reminder" && Date.parse(came) > at)) return notice;
  if (command.type === "notices.done") return doneAt === null ? { ...notice, read: true, doneAt: new Date(at).toISOString() } : notice;
  if (command.type === "notices.later") return { ...notice, read: true, laterUntil: command.payload.until };
  // One put off since then isn't meant, and reminders are never read.
  if (kind === "reminder" || (laterUntil !== null && Date.parse(laterUntil) > at)) return notice;
  return { ...notice, read: true, laterUntil: null };
}

/** A reminder whose time hasn't come: in none of the lists, as on the web, also if it was taken away already. */
const early = ({ notice }: InboxItem, now: number) => notice.kind === "reminder" && Date.parse(notice.came) > now;

/** The reminders still to come, soonest first. */
export function upcomingReminders({ items }: Inbox, now: number): InboxItem[] {
  return items
    .filter((item) => item.notice.doneAt === null && early(item, now))
    .sort((a, b) => Date.parse(a.notice.came) - Date.parse(b.notice.came) || (a.reminder?.tieOrder ?? 0) - (b.reminder?.tieOrder ?? 0));
}

/** One of the lists, by the page or item its notices are about, in the order of the browser's inbox. */
export function inboxGroups(inbox: Inbox, wanted: NoticeList, now: number): InboxGroup[] {
  const listed = inbox.items.flatMap((item) => {
    if (early(item, now)) return [];
    const { list, unread, at } = noticeState(item.notice.kind, item.notice, now);
    const { laterUntil, doneAt } = item.notice;
    return list === wanted ? [{ ...item, unread, at, order: Date.parse((wanted === "done" ? doneAt : wanted === "later" ? laterUntil : at)!) }] : [];
  });
  listed.sort((a, b) => (wanted === "later" ? a.order - b.order : b.order - a.order) || (a.id < b.id ? -1 : 1));
  const groups = new Map<string, InboxGroup>();
  for (const { order: _order, ...item } of listed) {
    const group = groups.get(item.pageId);
    if (!group) groups.set(item.pageId, { pageId: item.pageId, page: item.notice.page, items: [item] });
    else {
      group.items.push(item);
      // A reminder doesn't know the item's key.
      if (item.notice.page.key && !group.page.key) group.page = item.notice.page;
    }
  }
  return [...groups.values()];
}

/** How many open ones are unread, reminders that are due included, and when that changes by itself. */
export function inboxBadge({ items }: Inbox, now: number) {
  let count = 0;
  let next: number | undefined;
  for (const { notice } of items) {
    if (notice.doneAt !== null) continue;
    const times = [notice.came, ...(notice.laterUntil === null ? [] : [notice.laterUntil])].map(Date.parse);
    const wait = Math.max(...times);
    if (wait > now) {
      if (next === undefined || wait < next) next = wait;
    } else if (noticeState(notice.kind, notice, now).unread) count++;
  }
  return { count, next };
}
