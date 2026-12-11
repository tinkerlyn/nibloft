import { z } from "zod";
import type { CommentInfo, CommentNotification, CommentThread } from "./comments.js";
import type { Reminder } from "./dates.js";
import type { TaskEntry } from "./tasks.js";
import type { MobileCommandTarget } from "./mobile-commands.js";

export const MOBILE_PERSONAL_PAGE_MAX = 200;
export const MOBILE_PERSONAL_FRAME_MAX = 16_200;
export const MOBILE_PERSONAL_BASELINE_MAX = Math.ceil((MOBILE_PERSONAL_FRAME_MAX * 32 * 4) / 3);

export const mobilePersonalCursor = z.strictObject({
  stream: z.literal("personal"),
  generation: z.string().regex(/^[a-f0-9]{32}$/),
  position: z.string().min(1).max(192),
});

const limit = z.int().min(1).max(MOBILE_PERSONAL_PAGE_MAX).default(100);
export const mobilePersonalSnapshot = z.strictObject({ cursor: mobilePersonalCursor.optional(), limit });
export const mobilePersonalChanges = z.strictObject({
  cursor: mobilePersonalCursor,
  limit,
  baseline: z
    .string()
    .max(MOBILE_PERSONAL_BASELINE_MAX)
    .regex(/^[A-Za-z0-9_-]*$/)
    .optional(),
});

const incarnation = mobilePersonalCursor.shape.generation;
const sequence = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const pageId = z.string().min(1).max(128);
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

export const MOBILE_PERSONAL_CATEGORIES = ["tasks", "reminders", "comments", "notifications"] as const;
export type MobilePersonalCategory = (typeof MOBILE_PERSONAL_CATEGORIES)[number];
export type MobilePersonalLimit = { category: MobilePersonalCategory; reason: "projection_limit" };

type Editable = { target: MobileCommandTarget | null };
export type MobilePersonalComment = CommentInfo & Editable;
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
export type MobilePersonalItem =
  | (Item<"task", TaskEntry> & Editable)
  | (Item<"reminder", Reminder> & Editable)
  | (Item<"thread", Thread> & Editable)
  | (Item<"comment", CommentInfo & { threadId: string }> & Editable)
  | Item<"event", Event>
  | (Item<"notification", CommentNotification> & Editable);

export type MobilePersonalFrame = MobilePersonalItem & { fingerprint: string };
export type MobilePersonalOperation = { op: "upsert"; frame: MobilePersonalFrame } | { op: "remove"; mask: string };
export type MobilePersonalPage = {
  cursor: z.infer<typeof mobilePersonalCursor>;
  more: boolean;
  changes: MobilePersonalOperation[];
  limited: MobilePersonalLimit[];
};
