import { z } from "zod";

/**
 * Comments on pages. A thread is about a passage of the page (its anchor, two Yjs relative positions that follow the
 * text as it is edited) or about the whole page. A comment's body is text where `<@userId>` mentions someone: plain, or
 * with the marks of `@nibloft/shared/comment-format`.
 */
export const COMMENT_FORMATS = ["plain", "markdown"] as const;
export type CommentFormat = (typeof COMMENT_FORMATS)[number];

export interface CommentInfo {
  id: string;
  authorId: string;
  authorName: string;
  authorAvatarUrl: string | null;
  body: string;
  /** "plain": shown as it is written, whatever is in it. */
  format: CommentFormat;
  createdAt: string;
  editedAt: string | null;
}

export interface CommentThread {
  id: string;
  pageId: string;
  /** Where the passage starts and ends, as encoded Yjs relative positions (base64). Null for the whole page. */
  anchor: { start: string; end: string } | null;
  /** The passage as it was when the thread started. */
  quote: string;
  resolvedAt: string | null;
  resolvedByName: string | null;
  comments: CommentInfo[];
}

/** A mention or a reply that concerns the user. */
export interface CommentNotification {
  id: string;
  /** A mention or a reply in comments, or a mention in the page itself. */
  kind: "mention" | "reply" | "page_mention";
  pageId: string;
  pageTitle: string;
  pageIcon: string | null;
  /** Null for a mention in the page. */
  threadId: string | null;
  actorName: string;
  /** The comment's text, mentions written as names. */
  excerpt: string;
  createdAt: string;
  read: boolean;
}

export const COMMENT_MAX = 10_000;
const body = z.string().trim().min(1).max(COMMENT_MAX);
const format = z.enum(COMMENT_FORMATS);
const position = z.string().min(1).max(2000);

export const createThreadInput = z.object({
  body,
  format: format.default("plain"),
  anchor: z.object({ start: position, end: position }).nullable().default(null),
  quote: z.string().max(1000).default(""),
});
/** As the iPad sends it: what it writes is plain, and what it changes keeps its format. */
export const commentBodyInput = z.object({ body });
export const replyInput = z.object({ body, format: format.default("plain") });
/** Without `format`, the comment keeps the one it has. */
export const editCommentInput = z.object({ body, format: format.optional() });
export const resolveThreadInput = z.object({ resolved: z.boolean() });

export const MENTION_ID = "[A-Za-z0-9-]{1,64}";
const MENTION = new RegExp(`<@(${MENTION_ID})>`, "g");

/** The ids of the people a plain comment mentions. */
export function commentMentions(text: string): string[] {
  return [...new Set([...text.matchAll(MENTION)].map((m) => m[1]!))];
}

/** A plain comment's text with mentions written as "@Name". */
export function commentPlainText(text: string, nameOf: (userId: string) => string | undefined): string {
  return text.replace(MENTION, (_, id: string) => `@${nameOf(id) ?? "?"}`);
}
