import { z } from "zod";
import type { CommentFile, CommentFormat, CommentInfo, CommentNotification, CommentReaction, CommentThread, ReactionSign } from "./comments.js";
import type { SelectOption } from "./databases.js";
import { mobileCommandFieldRevisionSchema } from "./mobile-catalog.js";
import { savedSearchInput, type SavedSearch } from "./pages.js";
import type { Reminder } from "./dates.js";
import type { DeviceNotice, NoticeKind } from "./notices.js";
import type { TaskEntry } from "./tasks.js";
import { mobileCommandTargetSchema, type MobileCommandTarget } from "./mobile-commands.js";
import { mobileTimerPreferences, mobileTimerState, type MobileTimerPreferences, type MobileTimerState } from "./mobile-timer.js";

export const MOBILE_PERSONAL_PAGE_MAX = 200;
/** Of a person's notices, the latest that a device keeps: those that are open or put off, and those that are done. */
export const DEVICE_NOTICES = { live: 300, done: 50 } as const;
/** 1 of them is for the features of spaces. */
export const MOBILE_PERSONAL_FRAME_MAX = 16_302 + DEVICE_NOTICES.live + DEVICE_NOTICES.done;
export const MOBILE_PERSONAL_BASELINE_MAX = Math.ceil((MOBILE_PERSONAL_FRAME_MAX * 32 * 4) / 3);

export const mobilePersonalCursor = z.strictObject({
  stream: z.literal("personal"),
  generation: z.string().regex(/^[a-f0-9]{32}$/),
  position: z.string().min(1).max(192),
});

const limit = z.int().min(1).max(MOBILE_PERSONAL_PAGE_MAX).default(100);
const includeTimer = z.literal(true).optional();
const includeSavedSearches = z.literal(true).optional();
/** Sends every kind of notice as `notice`, and no `notification`. */
const includeNotices = z.literal(true).optional();
/** Sends which features are on in the person's spaces, as one frame `spaceFeatures`. */
const includeSpaceFeatures = z.literal(true).optional();
const reminderBadge = z.literal(true).optional();
export const mobilePersonalSnapshot = z.strictObject({
  cursor: mobilePersonalCursor.optional(),
  limit,
  includeTimer,
  includeSavedSearches,
  includeNotices,
  includeSpaceFeatures,
  reminderBadge,
});
export const mobilePersonalChanges = z.strictObject({
  cursor: mobilePersonalCursor,
  limit,
  includeTimer,
  includeSavedSearches,
  includeNotices,
  includeSpaceFeatures,
  reminderBadge,
  baseline: z
    .string()
    .max(MOBILE_PERSONAL_BASELINE_MAX)
    .regex(/^[A-Za-z0-9_-]*$/)
    .optional(),
});

const incarnation = mobilePersonalCursor.shape.generation;
const sequence = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const pageId = z.string().min(1).max(128);
export const mobileTaskAssigneeDirectoryQuery = z.strictObject({ pageId });
const assigneeEntry = z.object({ id: pageId, name: z.string() });
export const mobileTaskAssigneeDirectorySchema = z.object({
  revision: z.string(),
  users: z.array(assigneeEntry),
  groups: z.array(assigneeEntry),
});
export type MobileTaskAssigneeDirectory = z.infer<typeof mobileTaskAssigneeDirectorySchema>;
/** The people "@" offers in a comment on a page. */
export const mobileCommentPeopleQuery = mobileTaskAssigneeDirectoryQuery;
export const mobileCommentPeopleSchema = mobileTaskAssigneeDirectorySchema.omit({ groups: true });

export const mobilePersonalCommentHeads = z.strictObject({
  incarnation,
  pages: z
    .array(z.strictObject({ id: pageId, sequence: sequence.optional() }))
    .min(1)
    .max(64),
});
export const mobilePersonalCommentPage = z.strictObject({
  id: pageId,
  incarnation,
  cursor: z.string().min(1).max(160).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * A picture or file of a comment, for a device: `w` is a picture at most that wide, as for the browser. Without it the file
 * comes as it was added, in parts if the device asks for a range.
 */
export const mobileCommentFileQuery = z.strictObject({ id: pageId, w: z.string().regex(/^\d{1,5}$/).optional() });

export const MOBILE_PERSONAL_CATEGORIES = ["tasks", "reminders", "comments", "notifications"] as const;
export type MobilePersonalCategory = (typeof MOBILE_PERSONAL_CATEGORIES)[number];
export type MobilePersonalLimit = { category: MobilePersonalCategory; reason: "projection_limit" };

type Editable = { target: MobileCommandTarget | null };
/**
 * `format` comes only with a comment that isn't plain, `files` only with one that has some, and `reactions` only with one that
 * somebody has reacted to. An app that doesn't know them shows the text with its marks.
 */
type DeviceComment = Omit<CommentInfo, "format" | "files" | "reactions"> & { format?: CommentFormat; files?: CommentFile[]; reactions?: CommentReaction[] };
export const deviceComment = ({ format, files, reactions, ...comment }: CommentInfo): DeviceComment => ({
  ...comment,
  ...(format !== "plain" && { format }),
  ...(files.length && { files }),
  ...(reactions.length && { reactions }),
});
export type MobilePersonalComment = DeviceComment & Editable;
export type MobilePersonalCommentThread = Omit<CommentThread, "comments"> & Editable & { comments: MobilePersonalComment[] };
type Thread = Omit<CommentThread, "comments">;
type Event = {
  id: string;
  threadId: string;
  kind: "new_comment" | "reply" | "mention" | "resolve" | "reopen";
  commentId: string | null;
  createdAt: string;
};
type Item<K extends string, V> = { kind: K; id: string; pageId: string; value: V };
const taskAssignees = z.object({ userIds: z.array(z.string()), groupIds: z.array(z.string()) });
export type MobileTaskAssignees = z.infer<typeof taskAssignees>;
export type MobilePersonalTimer = {
  kind: "timer";
  id: "timer";
  pageId: null;
  value: { state: MobileTimerState; prefs: MobileTimerPreferences };
  target: MobileCommandTarget;
};
export type MobileSavedSearch = SavedSearch & { order: number; revision: string };

/**
 * A space where features are on, for its members. `trackers` are those of "Product management": only the ids of their databases,
 * by what each is for. Names and icons are in the catalog.
 */
const featureSpace = z.object({
  id: z.string().min(1).max(128),
  /** `name`: what people know it by, in the language of the account. */
  features: z.array(z.object({ id: z.string().min(1).max(64), name: z.string() })),
  trackers: z.array(z.object({ id: z.string().min(1).max(128), databases: z.partialRecord(z.string(), z.string().min(1).max(128)) })).optional(),
});
export type MobileFeatureSpace = z.infer<typeof featureSpace>;
/** There is one at most, and none for somebody in no space with a feature: why there is nothing is never said. */
type SpaceFeaturesItem = { kind: "spaceFeatures"; id: "spaceFeatures"; pageId: null; value: { spaces: MobileFeatureSpace[] } };

export type MobilePersonalItem =
  | SpaceFeaturesItem
  | { kind: "savedSearch"; id: string; pageId: null; value: MobileSavedSearch }
  | (Item<"task", TaskEntry> & Editable & { assignees?: MobileTaskAssignees; order?: { updatedAt: number; position: number } })
  /** `laterUntil`, `databaseId`, `source` (as in `DeviceNoticePage`): with `includeNotices`, of a reminder that has them. */
  | (Item<"reminder", Reminder> & Editable & { tieOrder?: number; laterUntil?: string; databaseId?: string; source?: string })
  | Item<"notice", DeviceNotice>
  | (Item<"thread", Thread> & Editable)
  | (Item<"comment", DeviceComment & { threadId: string }> & Editable)
  | Item<"event", Event>
  | (Item<"notification", CommentNotification> & Editable)
  | MobilePersonalTimer;

export type MobilePersonalFrame = MobilePersonalItem & { fingerprint: string };
export type MobilePersonalOperation = { op: "upsert"; frame: MobilePersonalFrame } | { op: "remove"; mask: string };
export type MobilePersonalPage = {
  cursor: z.infer<typeof mobilePersonalCursor>;
  more: boolean;
  changes: MobilePersonalOperation[];
  limited: MobilePersonalLimit[];
  reminderBadge?: number;
  tasksTruncated?: boolean;
};

/** One of names that a later server may have more of. A device keeps one it doesn't know and doesn't show it: refusing it would refuse all it came with, tasks and reminders too. */
const named = <T extends string>() => z.custom<T>((value) => typeof value === "string");
const comment = z.object({
  id: pageId,
  authorId: pageId,
  authorName: z.string(),
  authorAvatarUrl: z.string().nullable(),
  body: z.string(),
  format: named<CommentFormat>().optional(),
  files: z
    .array(
      z.object({
        id: pageId,
        filename: z.string(),
        mimeType: z.string(),
        size: z.number(),
        url: z.string(),
        width: z.number().nullable(),
        height: z.number().nullable(),
      }),
    )
    .optional(),
  reactions: z.array(z.object({ sign: named<ReactionSign>(), people: z.array(z.object({ id: pageId, name: z.string() })) })).optional(),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
});
const thread = z.object({
  id: pageId,
  pageId,
  anchor: z.object({ start: z.string(), end: z.string() }).nullable(),
  quote: z.string(),
  resolvedAt: z.string().nullable(),
  resolvedByName: z.string().nullable(),
});

export const mobilePersonalCommentHeadsResult = z.object({
  incarnation,
  changed: z.array(z.object({ id: pageId, sequence })).max(64),
  unavailable: z.array(pageId).max(64),
});
export const mobilePersonalCommentPageResult = z.object({
  id: pageId,
  incarnation,
  sequence,
  threads: z
    .array(
      thread.extend({
        comments: z.array(comment.extend({ target: mobileCommandTargetSchema.nullable().optional() })).max(100),
        target: mobileCommandTargetSchema.nullable(),
      }),
    )
    .max(100),
  cursor: z.string().min(1).max(160).nullable(),
});

const frame = { id: z.string().min(1), pageId, fingerprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/) };
const target = mobileCommandTargetSchema.nullable();
const pageLabel = { pageId, pageTitle: z.string(), pageIcon: z.string().nullable() };

const option = z.object({ name: z.string().nullable(), color: named<SelectOption["color"]>() }).nullable();
const dateValue = z.object({ start: z.string(), end: z.string().nullish() }).nullable();
const changedPeople = z.object({ names: z.array(z.string()), others: z.int().nonnegative() });
// Loose: what a newer server says besides stays with the notice, for the version of the app that knows it.
const notice = z.looseObject({
  id: pageId,
  kind: named<NoticeKind>(),
  actorName: z.string().nullable(),
  automatic: z.boolean(),
  status: z.object({ before: option, after: option }).optional(),
  due: z.object({ before: dateValue, after: dateValue }).optional(),
  assignees: z.object({ added: changedPeople, removed: changedPeople }).optional(),
  comment: z.object({ threadId: pageId, excerpt: z.string(), count: z.int().positive() }).optional(),
  reactions: z.object({ people: z.int().positive(), signs: z.array(z.object({ sign: named<ReactionSign>(), names: z.array(z.string()) })) }).optional(),
  added: z.literal(true).optional(),
  views: z.array(z.object({ id: pageId, name: z.string() })).optional(),
  items: z.int().positive().optional(),
  excerpt: z.string().optional(),
  date: z.string().optional(),
  text: z.string().optional(),
  came: z.string(),
  read: z.boolean(),
  laterUntil: z.string().nullable(),
  doneAt: z.string().nullable(),
  page: z.object({
    title: z.string(),
    icon: z.string().nullable(),
    kind: z.enum(["page", "row", "database"]),
    key: z.string().nullable(),
    databaseId: pageId.nullable(),
    source: pageId.nullable(),
  }),
});

const personalFrame = z.discriminatedUnion("kind", [
  z.object({ ...frame, kind: z.literal("spaceFeatures"), id: z.literal("spaceFeatures"), pageId: z.null(), value: z.object({ spaces: z.array(featureSpace) }) }),
  z.object({ ...frame, kind: z.literal("notice"), value: notice }),
  z.object({
    ...frame,
    kind: z.literal("savedSearch"),
    pageId: z.null(),
    value: savedSearchInput.extend({ id: pageId, createdAt: z.iso.datetime(), order: z.int().nonnegative(), revision: mobileCommandFieldRevisionSchema }),
  }),
  z.object({
    ...frame,
    kind: z.literal("timer"),
    id: z.literal("timer"),
    pageId: z.null(),
    target: mobileCommandTargetSchema,
    value: z.object({ state: mobileTimerState, prefs: mobileTimerPreferences }),
  }),
  z.object({ ...frame, kind: z.literal("thread"), value: thread, target }),
  z.object({ ...frame, kind: z.literal("comment"), value: comment.extend({ threadId: pageId }), target }),
  z.object({
    ...frame,
    kind: z.literal("event"),
    value: z.object({
      id: pageId,
      threadId: pageId,
      kind: z.enum(["new_comment", "reply", "mention", "resolve", "reopen"]),
      commentId: pageId.nullable(),
      createdAt: z.string(),
    }),
  }),
  z.object({
    ...frame,
    kind: z.literal("task"),
    assignees: taskAssignees.optional(),
    target,
    order: z.object({ updatedAt: z.int().nonnegative(), position: z.int().nonnegative() }).optional(),
    value: z.object({
      ...pageLabel,
      workspaceId: z.string(),
      key: z.string(),
      text: z.string(),
      checked: z.boolean(),
      date: z.string().nullable(),
      mentionsMe: z.boolean(),
      repeat: z.string().nullable(),
      checkedAt: z.string().nullable(),
      canEdit: z.boolean(),
    }),
  }),
  z.object({
    ...frame,
    kind: z.literal("reminder"),
    target,
    tieOrder: z.number().int().nonnegative().optional(),
    laterUntil: z.string().optional(),
    databaseId: pageId.optional(),
    source: pageId.optional(),
    value: z.object({ ...pageLabel, id: pageId, date: z.string(), remindAt: z.string(), text: z.string(), due: z.boolean() }),
  }),
  z.object({
    ...frame,
    kind: z.literal("notification"),
    target,
    value: z.object({
      ...pageLabel,
      id: pageId,
      kind: z.enum(["mention", "reply", "page_mention"]),
      threadId: pageId.nullable(),
      actorName: z.string(),
      excerpt: z.string(),
      createdAt: z.string(),
      read: z.boolean(),
    }),
  }),
]);

export const mobilePersonalPageSchema: z.ZodType<MobilePersonalPage> = z.object({
  cursor: mobilePersonalCursor,
  more: z.boolean(),
  tasksTruncated: z.boolean().optional(),
  limited: z.array(z.object({ category: z.enum(MOBILE_PERSONAL_CATEGORIES), reason: z.literal("projection_limit") })).max(4),
  changes: z
    .array(
      z.discriminatedUnion("op", [
        z.object({ op: z.literal("upsert"), frame: personalFrame }),
        z.object({ op: z.literal("remove"), mask: z.string().max(Math.ceil(MOBILE_PERSONAL_FRAME_MAX / 6) + 2) }),
      ]),
    )
    .max(MOBILE_PERSONAL_PAGE_MAX),
});
