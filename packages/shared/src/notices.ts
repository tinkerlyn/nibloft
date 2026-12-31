import { z } from "zod";
import type { ReactionSign } from "./comments.js";
import type { DatabaseViewInfo, DateValue, SelectOption } from "./databases.js";

/** Watching pages and rows, and the inbox (docs/TRACKER_CONTRACTS.md, "Watching and notices"). */

/** Why somebody watches: they said so, somebody added them, or by itself because of what they did or what others did with them. */
export const WATCH_REASONS = ["manual", "added", "created", "assigned", "commented", "mentioned"] as const;
export type WatchReason = (typeof WATCH_REASONS)[number];

/** Those that begin by themselves. Each person can turn each of them off. */
export const AUTOMATIC_WATCHING = ["created", "assigned", "commented", "mentioned"] as const satisfies readonly WatchReason[];
export type WatchPrefs = Record<(typeof AUTOMATIC_WATCHING)[number], boolean>;
/** `PUT /api/account/watching`: only what is to change. */
export const watchPrefsInput = z
  .strictObject(Object.fromEntries(AUTOMATIC_WATCHING.map((reason) => [reason, z.boolean()])) as Record<keyof WatchPrefs, z.ZodBoolean>)
  .partial();

export interface WatchInfo {
  watching: boolean;
  /** Why; null when they never did. */
  reason: WatchReason | null;
  /** Who watches, the reader too: only people the reader knows and who can read the page now. By name. */
  people: { id: string; name: string; avatarUrl: string | null }[];
  /** An item of a task list: watchers are also told when its status, assignee or due date changes. */
  changes: boolean;
}
export const watchInput = z.strictObject({ watching: z.boolean() });

/** Somebody who can be added to those who watch a page (`GET /api/pages/:id/watch/people`). */
export type AddableWatcher = WatchInfo["people"][number];
export const addWatchersInput = z.strictObject({ userIds: z.array(z.string().min(1).max(64)).min(1).max(50) });

/** A saved view that somebody watches (`GET /api/account/watched-views`). `page`: the one a linked view lies on. */
export interface WatchedView {
  id: string;
  name: string;
  type: DatabaseViewInfo["type"];
  database: { id: string; title: string; icon: string | null };
  page: { id: string; title: string } | null;
}

/** What a notice of watching, of an assignment or of reactions to a comment can be about, the strongest first. */
export const WATCH_NOTICE_KINDS = ["assigned", "added", "entered", "status", "due", "assignee", "comment", "reaction"] as const;
export type WatchNoticeKind = (typeof WATCH_NOTICE_KINDS)[number];
/** Mentions, replies and reminders have been there longer. The iPad knows only these (`mobile-personal.ts`). */
export type NoticeKind = WatchNoticeKind | "mention" | "reply" | "page_mention" | "reminder";

/** An option as it is called now. No name: it is gone, or this reader isn't sent it. */
export type NoticeOption = Pick<SelectOption, "color"> & { name: string | null };

export interface Notice {
  id: string;
  /** The strongest of what follows. */
  kind: NoticeKind;
  /** When it was given. One put off until later comes back with that time. */
  at: string;
  unread: boolean;
  /** Put off until then. */
  laterUntil: string | null;
  done: boolean;
  /** Who did it. Null: nobody, or somebody this reader doesn't know. */
  actorName: string | null;
  /** An automation or a schedule did it. */
  automatic: boolean;
  status?: { before: NoticeOption | null; after: NoticeOption | null };
  due?: { before: DateValue | null; after: DateValue | null };
  /** Who was added as responsible and who isn't any more. `others`: how many of them the reader doesn't know. */
  assignees?: Record<"added" | "removed", { names: string[]; others: number }>;
  /** The latest of the comments it tells of, and how many there are. Of reactions: the reader's comment that has them. */
  comment?: { threadId: string; excerpt: string; count: number };
  /** Those that the comment still has, by sign, with who gave each. `people`: how many in all. */
  reactions?: { people: number; signs: { sign: ReactionSign; names: string[] }[] };
  /** Somebody added them to those who watch it. */
  added?: true;
  /** It came into these views, which they watch. Only those they can still open. */
  views?: { id: string; name: string }[];
  /** Of an import: how many items were assigned to them, or came into the view. Two or more, and the page is then the database. */
  items?: number;
  /** The line of a mention in a page, or of a reminder. */
  excerpt?: string;
  /** A reminder: the date it is about. */
  date?: string;
}

/** The notices about one page or row, latest first. */
export interface NoticeGroup {
  pageId: string;
  title: string;
  icon: string | null;
  kind: "page" | "row";
  /** The item's key, such as WEB-12. */
  key: string | null;
  notices: Notice[];
}

export const NOTICE_LISTS = ["open", "later", "done"] as const;
export type NoticeList = (typeof NOTICE_LISTS)[number];
/** Answer of `GET /api/notices`: groups, latest first. `more`: there are others after these. */
export interface NoticesAnswer {
  groups: NoticeGroup[];
  more: boolean;
}
export const noticesQuery = z.object({
  list: z.enum(NOTICE_LISTS).default("open"),
  /** How many groups. */
  limit: z.coerce.number().int().min(1).max(300).default(30),
});
/** The number beside the bell ends here: "99+". */
export const NOTICE_COUNT_MAX = 100;

/** So many of a person's latest notices are looked at. All of them can be about one item, so an action takes as many. */
export const NOTICES_READ = 1000;
const ids = z.array(z.string().min(1).max(64)).min(1).max(NOTICES_READ);
/** Without ids: all that are open. */
export const readNoticesInput = z.strictObject({ ids: ids.optional() });
/** `read`: all that are open and read. */
export const doneNoticesInput = z.union([z.strictObject({ ids }), z.strictObject({ read: z.literal(true) })]);
/** `until: null` brings them back now. */
export const laterNoticesInput = z.strictObject({ ids, until: z.iso.datetime({ offset: true }).nullable() });
