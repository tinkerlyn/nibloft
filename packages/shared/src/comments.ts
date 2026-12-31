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
  /** In the order of the comment. Those without a place in its text are shown under it. */
  files: CommentFile[];
  /** In the order of `COMMENT_REACTIONS`, only those that somebody gave. */
  reactions: CommentReaction[];
  createdAt: string;
  editedAt: string | null;
}

/** A picture or a file of a comment. Whoever can read the comment can open it, and nobody else. */
export interface CommentFile {
  id: string;
  filename: string;
  mimeType: string;
  /** Bytes. */
  size: number;
  url: string;
  /** Of a picture, as it is shown. Null for any other file. */
  width: number | null;
  height: number | null;
}

/** What a comment shows as a picture. Every other file is offered to be saved. */
export const isCommentPicture = ({ mimeType }: Pick<CommentFile, "mimeType">) => COMMENT_PICTURES.has(mimeType);
const COMMENT_PICTURES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
export const commentFileUrl = (id: string) => `/api/comments/files/${id}`;
/** Files of one comment. */
export const COMMENT_FILES_MAX = 10;

/** The signs that a comment can be given, in the order they are offered and shown. They are stored by name. */
export const COMMENT_REACTIONS = {
  thumbs_up: "👍",
  thumbs_down: "👎",
  heart: "❤️",
  party: "🎉",
  smile: "😄",
  confused: "😕",
  eyes: "👀",
  rocket: "🚀",
  check: "✅",
  thanks: "🙏",
  clap: "👏",
  thinking: "🤔",
} as const;
export type ReactionSign = keyof typeof COMMENT_REACTIONS;
export const REACTION_SIGNS = Object.keys(COMMENT_REACTIONS) as [ReactionSign, ...ReactionSign[]];
export const reactionSign = z.enum(REACTION_SIGNS);

/** One sign under a comment, and who gave it, the first one first. */
export interface CommentReaction {
  sign: ReactionSign;
  people: { id: string; name: string }[];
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
/** A comment with files needs no words. */
const words = z.string().trim().max(COMMENT_MAX);
/** The comment's files from now on, by the ids that sending them gave. */
const files = z.array(z.uuid()).max(COMMENT_FILES_MAX);
const saysSomething = ({ body, files }: { body: string; files?: string[] }) => !!body || !!files?.length;

export const createThreadInput = z
  .object({
    body: words,
    format: format.default("plain"),
    files: files.default([]),
    anchor: z.object({ start: position, end: position }).nullable().default(null),
    quote: z.string().max(1000).default(""),
  })
  .refine(saysSomething, { path: ["body"] });
/**
 * As the iPad sends it. Without `format`, which older ones don't know, what it writes is plain and what it changes keeps its
 * format. Without `files`, a new comment has none and one that is changed keeps its own.
 */
export const commentBodyInput = z.object({ body, format: format.optional(), files: files.optional() });
export const replyInput = z.object({ body: words, format: format.default("plain"), files: files.default([]) }).refine(saysSomething, { path: ["body"] });
/** Without `format`, the comment keeps the one it has, and without `files` those it has. */
export const editCommentInput = z.object({ body: words, format: format.optional(), files: files.optional() }).refine(saysSomething, { path: ["body"] });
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
