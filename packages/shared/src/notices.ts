import { z } from "zod";
import type { ReactionSign } from "./comments.js";
import type { DatabaseViewInfo, DateValue, SelectOption } from "./databases.js";
import type { MessageKey } from "./i18n/index.js";
import { VIEW_TYPES } from "./views.js";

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
/** The answer, for a reader that checks what it gets. */
export const watchInfoSchema: z.ZodType<WatchInfo> = z.object({
  watching: z.boolean(),
  reason: z.enum(WATCH_REASONS).nullable(),
  people: z.array(z.object({ id: z.string().min(1), name: z.string(), avatarUrl: z.string().nullable() })),
  changes: z.boolean(),
});
export const watchInput = z.strictObject({ watching: z.boolean() });

/** Somebody who can be added to those who watch a page (`GET /api/pages/:id/watch/people`). */
export type AddableWatcher = WatchInfo["people"][number];
export const addableWatchersSchema = z.object({ people: z.array(z.object({ id: z.string().min(1), name: z.string(), avatarUrl: z.string().nullable() })) });
export const addWatchersInput = z.strictObject({ userIds: z.array(z.string().min(1).max(64)).min(1).max(50) });

/** A saved view that somebody watches (`GET /api/account/watched-views`). `page`: the one a linked view lies on. */
export interface WatchedView {
  id: string;
  name: string;
  type: DatabaseViewInfo["type"];
  database: { id: string; title: string; icon: string | null };
  page: { id: string; title: string } | null;
}
export const watchedViewsSchema: z.ZodType<{ views: WatchedView[] }> = z.object({
  views: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      type: z.enum(VIEW_TYPES),
      database: z.object({ id: z.string().min(1), title: z.string(), icon: z.string().nullable() }),
      page: z.object({ id: z.string().min(1), title: z.string() }).nullable(),
    }),
  ),
});

/** What a notice of watching, of an assignment, of reactions to a comment or of a feature for spaces can be about, the strongest first. */
export const WATCH_NOTICE_KINDS = ["assigned", "added", "entered", "status", "due", "assignee", "comment", "reaction", "feature"] as const;
export type WatchNoticeKind = (typeof WATCH_NOTICE_KINDS)[number];
/** Mentions, replies and reminders have been there longer. An app that doesn't ask for `notices` is sent only these (`mobile-personal.ts`). */
export const NOTICE_KINDS = [...WATCH_NOTICE_KINDS, "mention", "reply", "page_mention", "reminder"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

/** An option as it is called now. No name: it is gone, or this reader isn't sent it. */
export type NoticeOption = Pick<SelectOption, "color"> & { name: string | null };

/** Of each kind of notice that the features for spaces have, where somebody wants it. */
export const FEATURE_NOTICE_CHANNELS = ["inbox", "email"] as const;
export type FeatureNoticeChannel = (typeof FEATURE_NOTICE_CHANNELS)[number];
/** `inbox` off: nothing of this kind at all, as an e-mail is sent of a notice that was given. */
export type FeatureNoticePrefs = Record<FeatureNoticeChannel, boolean>;
/** For whoever never chose. */
export const FEATURE_NOTICE_DEFAULTS: FeatureNoticePrefs = { inbox: true, email: false };
/** `GET /api/account/feature-notices`: the kinds of features that are on in a space of this person, or that they were told of. */
export interface FeatureNoticeSettings {
  kinds: { key: string; label: string }[];
  /** By key. */
  prefs: Record<FeatureNoticeChannel, Record<string, boolean>>;
  /** Whether the server sends e-mail. */
  mail: boolean;
}
/** `PUT /api/account/feature-notices/:channel`: what is to change, by key. */
export const featureNoticesInput = z.record(z.string().max(120), z.boolean());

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
  /** `before` absent: of several items, each with its own. */
  status?: { before?: NoticeOption | null; after: NoticeOption | null };
  due?: { before?: DateValue | null; after: DateValue | null };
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
  /**
   * Several items were changed at once: how many of them it says so of, and how many others were changed that they watch. The page
   * is the database, or for somebody who has only a part of it the first of the items.
   */
  many?: { items: number; more: number };
  /** The line of a mention in a page, or of a reminder. */
  excerpt?: string;
  /** A reminder: the date it is about. */
  date?: string;
  /** Of a feature for spaces: what it says, in the reader's language. An app needs to know nothing of the feature. */
  text?: string;
}

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** What happened, in a sentence. `formatted`: how the reader's language writes the date of a reminder. */
export function noticeSentence(
  {
    kind,
    actorName: name,
    comment,
    reactions,
    date,
    items,
    many,
    text,
  }: Pick<Notice, "kind" | "actorName" | "comment" | "reactions" | "date" | "items" | "many" | "text">,
  t: Translate,
  formatted: (date: string) => string,
): string {
  if (kind === "feature") return text ?? "";
  if (kind === "reminder") return t("notices.reminder", { when: formatted(date!) });
  if (kind === "mention" || kind === "reply" || kind === "page_mention") {
    const key = kind === "reply" ? "comments.repliedToYou" : kind === "mention" ? "comments.mentionedYou" : "mentions.mentionedYou";
    return t(key, { name: name ?? t("mentions.someone") });
  }
  if (items) {
    const what = kind === "entered" ? "importedView" : "imported";
    return name ? t(`notices.by.${what}`, { name, count: items }) : t(`notices.no.${what}`, { count: items });
  }
  if (many && isKindOfMany(kind)) {
    const params = { count: many.items };
    return name ? t(`notices.by.many.${kind}`, { name, ...params }) : t(`notices.no.many.${kind}`, params);
  }
  if (reactions && reactions.people > 1) return t("notices.peopleReacted", { count: reactions.people });
  const count = comment?.count ?? 1;
  return name ? t(`notices.by.${kind}`, { name, count }) : t(`notices.no.${kind}`, { count });
}

const KINDS_OF_MANY = ["assigned", "entered", "status", "due", "assignee"] as const;
const isKindOfMany = (kind: NoticeKind): kind is (typeof KINDS_OF_MANY)[number] => (KINDS_OF_MANY as readonly NoticeKind[]).includes(kind);

/** What a notice of several items says besides: that the page it is under is one of them, and how many others were changed. */
export const moreOfMany = ({ many }: Pick<Notice, "many">, page: "page" | "row" | "database", t: Translate): string[] => [
  ...(many && page === "row" ? [t("notices.oneOfMany")] : []),
  ...(many?.more ? [t("notices.moreOfMany", { count: many.more })] : []),
];

/** Those one is told of because one watches. */
export const watchedNotice = (kind: NoticeKind) => kind === "added" || kind === "status" || kind === "due" || kind === "assignee" || kind === "comment";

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

/** What has become of a notice, as it is stored. In which list it is follows from the time (`noticeState`). */
export interface NoticeTimes {
  /** When it was given; of a reminder, when it is due. */
  came: string;
  read: boolean;
  /** Until when it was put off, also if that has passed. */
  laterUntil: string | null;
  doneAt: string | null;
}

/** In which list a notice is now, whether it is unread, and when it came or came back. */
export function noticeState(kind: NoticeKind, { came, read, laterUntil, doneAt }: NoticeTimes, now: number): { list: NoticeList; unread: boolean; at: string } {
  const later = laterUntil === null ? null : Date.parse(laterUntil);
  const back = later !== null && later <= now;
  const list = doneAt !== null ? "done" : later !== null && !back ? "later" : "open";
  return {
    list,
    // Reminders are unread until they are done or put off.
    unread: list === "done" ? false : kind === "reminder" ? list === "open" : !read || back,
    at: back && later > Date.parse(came) ? laterUntil! : came,
  };
}

/** A notice as a device keeps it: what it says, and what its state follows from without a connection. */
export type DeviceNotice = Omit<Notice, "at" | "unread" | "laterUntil" | "done"> & NoticeTimes & { page: DeviceNoticePage };
/** The page or item it is about, as the reader may know it. */
export interface DeviceNoticePage {
  title: string;
  icon: string | null;
  kind: "page" | "row" | "database";
  key: string | null;
  /** The database an item is in, which an app needs to open it. */
  databaseId: string | null;
  /** What they reach an item by: its database, or a project of it that is shared with them. Null when that is the page itself. */
  source: string | null;
}

/** When "remind me later" can be, for somebody who asks now: the keys of their names, and the times. */
export function laterChoices(now = new Date()): { key: "inAnHour" | "thisEvening" | "tomorrow" | "nextWeek"; at: Date }[] {
  const day = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour);
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { key: "inAnHour" as const, at: new Date(now.getTime() + 3600_000) },
    // Not when it is nearly evening, or evening already.
    ...(now.getHours() < 17 ? [{ key: "thisEvening" as const, at: day(0, 18) }] : []),
    { key: "tomorrow" as const, at: day(1, 9) },
    // On a Sunday that is tomorrow.
    ...(toMonday > 1 ? [{ key: "nextWeek" as const, at: day(toMonday, 9) }] : []),
  ];
}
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
