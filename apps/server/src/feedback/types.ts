import { z } from "zod";
import { HttpError } from "../http.js";

export const postId = z.string().regex(/^post_[0-9a-hjkmnp-tv-z]{26}$/);
export const commentId = z.string().regex(/^post_comment_[0-9a-hjkmnp-tv-z]{26}$/);
export const uuid = z.uuid();
const label = z.object({ id: z.string(), name: z.string(), slug: z.string() });
const status = label.extend({ color: z.string().nullable() });
export const post = z.object({
  id: postId, title: z.string(), body: z.string(), board: label, status: status.nullable(),
  voteCount: z.number().int().nonnegative(), commentCount: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), eta: z.string().nullable(),
  commentsLocked: z.boolean(), tags: z.array(label), authorName: z.string().nullable(),
});
export const comment = z.object({
  id: commentId, parentId: commentId.nullable(), body: z.string(), createdAt: z.iso.datetime(), authorName: z.string().nullable(),
});
export const posts = z.object({
  items: z.array(post), nextCursor: z.string().nullable(), boards: z.array(label), statuses: z.array(status), tags: z.array(label),
});
export const roadmap = z.object({ columns: z.array(z.object({ id: z.string(), name: z.string(), items: z.array(post) })) });
export const comments = z.object({ items: z.array(comment), nextCursor: z.string().nullable() });
export const vote = z.object({ voted: z.boolean(), voteCount: z.number().int().nonnegative() });
export const createdComment = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending"), id: commentId }),
  z.object({ state: z.literal("published"), comment }),
]);
export const createdFeature = z.object({ id: postId, pending: z.boolean() });
export const bulk = z.object({ items: z.array(post) });
export const prefs = z.object({ comments: z.boolean(), status: z.boolean() });
export const listing = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().min(1).max(512).optional(),
});
export const boardQuery = listing.extend({
  q: z.string().trim().max(120).optional(), board: z.string().max(100).optional(), status: z.string().max(100).optional(),
  tag: z.string().max(100).optional(), sort: z.enum(["top", "new"]).default("top"),
}).strict();
export const attachment = z.object({ id: uuid, name: z.string(), contentType: z.literal("image/png"), size: z.number() });
export const submission = z.object({
  id: uuid, kind: z.enum(["feature", "bug"]), title: z.string(), body: z.string(),
  state: z.enum(["pending", "published", "closed"]), deliveryPending: z.boolean(), postId: postId.nullable(), createdAt: z.iso.datetime(),
  attachments: z.array(attachment),
});

export const unavailable = () => new HttpError(503, "feedback_unavailable", "Feedback is temporarily unavailable.");
export const missing = () => new HttpError(404, "not_found", "Feedback item not found.");
export const badInput = () => new HttpError(400, "invalid_input", "Check the feedback request and try again.");
export const denied = () => new HttpError(403, "participation_unavailable", "Participation is unavailable for this account or item.");
export const limited = () => new HttpError(429, "too_many_requests", "Try again in a minute.");
export function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) throw badInput();
  return result.data;
}
