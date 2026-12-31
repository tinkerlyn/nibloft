import { eq, sql } from "drizzle-orm";
import { t, type MobileCommandOutcome, type MobileCommandTarget, type MobilePersonalCommand } from "@nibloft/shared";
import { giveFiles } from "../../comment-files.js";
import { react } from "../../comment-reactions.js";
import { commentToStore, filesOfComments, listComments } from "../../comments.js";
import type { DbLike } from "../../db/index.js";
import { commentThreads } from "../../db/schema.js";
import { HttpError, notFound } from "../../http.js";
import { getChain, isTrashed } from "../../permissions.js";
import { commentPageAccess, commentThread, deleteComment, editComment, findComment, ownComment, startCommentThread } from "../../routes/comments.js";
import { enqueueEffect } from "../commands/effects.js";
import type { CommandContext } from "../commands/handlers.js";
import { commandTime, invalidCommand, type createRevisions } from "../commands/revisions.js";
import type { CheckedCommandOutcome } from "../commands/store.js";
import { comparePersonal } from "./revisions.js";
import { commentState, deletedPersonalTarget, threadState } from "./targets.js";

type Write = Extract<MobilePersonalCommand, { type: "comment.create" | "comment.edit" | "comment.delete" }>;
type Reaction = Extract<MobilePersonalCommand, { type: "comment.react" }>;
type Location = { threadId: string; commentId: string; pageId: string };
type Applied = Location & { target: MobileCommandTarget };

function commentWritePage(db: DbLike, userId: string, pageId: string) {
  const access = commentPageAccess(db, userId, pageId, true, { includeTrashed: true });
  if (isTrashed(access.chain)) throw deletedPersonalTarget();
  return access;
}

function ownedComment(db: DbLike, userId: string, commentId: string) {
  return ownComment(db, userId, findComment(db, commentId), commentWritePage, deletedPersonalTarget);
}

function receipt(db: DbLike, userId: string, id: string) {
  return db.get<{ threadId: string; commentId: string; hash: string; saved: string | null }>(sql`
    SELECT thread_id AS threadId, comment_id AS commentId, input_hash AS hash, receipt AS saved
    FROM mobile_personal_replies WHERE user_id = ${userId} AND command_id = ${id}
  `);
}

function replayTarget(db: DbLike, userId: string, command: Write, { threadId, commentId, pageId, target }: Applied) {
  if (command.type === "comment.create") {
    const thread = db.select({ pageId: commentThreads.pageId }).from(commentThreads).where(eq(commentThreads.id, threadId)).get();
    if (thread?.pageId !== pageId) throw deletedPersonalTarget();
    commentWritePage(db, userId, pageId);
  } else if (command.type === "comment.delete") {
    if (!getChain(db, pageId).length) throw deletedPersonalTarget();
    commentWritePage(db, userId, pageId);
  } else {
    const { thread } = ownedComment(db, userId, commentId);
    if (thread.id !== threadId || thread.pageId !== pageId) throw deletedPersonalTarget();
  }
  return command.type === "comment.edit" ? withBody(target, command.payload.body) : target;
}

function verifyReceipt({ saved, hash, threadId, commentId }: NonNullable<ReturnType<typeof receipt>>, payloadHash: string): Applied {
  if (hash !== payloadHash) throw new HttpError(409, "id_reused", t("error.commandIdReused"));
  // Matching envelopes include the command type. Legacy reply keys use a different envelope.
  const { pageId, target } = JSON.parse(saved!) as Pick<Applied, "pageId" | "target">;
  return { threadId, commentId, pageId, target };
}

function withBody(target: MobileCommandTarget, value: string | null): MobileCommandTarget {
  return { ...target, fields: { ...target.fields, body: { ...target.fields.body!, value } } };
}

export function encodeCommentReceipt(command: MobilePersonalCommand, outcome: MobileCommandOutcome): MobileCommandOutcome {
  if (command.type !== "comment.edit") return outcome;
  // Replay can reconstruct an applied body from the matching envelope, or read the current body for a conflict.
  if (outcome.outcome === "applied") return { ...outcome, target: withBody(outcome.target, null) };
  if (outcome.outcome === "conflicted") return { ...outcome, current: withBody(outcome.current, null) };
  return outcome;
}

export function recheckCommentWrite(
  db: DbLike,
  userId: string,
  command: Write,
  payloadHash: string,
  outcome: CheckedCommandOutcome,
  revisions: ReturnType<typeof createRevisions>,
) {
  const row = receipt(db, userId, command.id);
  if (outcome.outcome === "conflicted") {
    if (row) verifyReceipt(row, payloadHash);
    const { comment } = ownedComment(db, userId, command.payload.id);
    return { ...outcome, current: commentState(db, revisions, comment).snapshot(["body"]) };
  }
  if (!row) throw deletedPersonalTarget();
  replayTarget(db, userId, command, verifyReceipt(row, payloadHash));
  if (command.type === "comment.edit") return { ...outcome, target: withBody(outcome.target, command.payload.body) };
}

export function applyCommentWrite(ctx: CommandContext, command: Write, appUrl: string) {
  const { tx, actor, revisions, payloadHash } = ctx;
  const previous = receipt(tx, actor.userId, command.id);
  if (previous) {
    return revisions.reissue(replayTarget(tx, actor.userId, command, verifyReceipt(previous, payloadHash)));
  }

  const { threadId, commentId, pageId, target } = writeComment(ctx, command, appUrl);
  const saved = command.type === "comment.edit" ? withBody(target, null) : target;
  tx.run(sql`
    INSERT INTO mobile_personal_replies (user_id, command_id, thread_id, comment_id, input_hash, issued_at, receipt)
    VALUES (${actor.userId}, ${command.id}, ${threadId}, ${commentId}, ${payloadHash}, ${commandTime(command.id)}, ${JSON.stringify({ pageId, target: saved })})
  `);
  return target;
}

function writeComment(ctx: CommandContext, command: Write, appUrl: string): Applied {
  const { tx, actor, revisions, now } = ctx;
  const { id } = command.payload;
  if (command.type !== "comment.edit" && Object.keys(command.base).length) throw invalidCommand();

  if (command.type === "comment.create") {
    const { commentId, pageId, body, format = "plain", files } = command.payload;
    commentWritePage(tx, actor.userId, pageId);
    const retired = tx.get(sql`
      SELECT 1 FROM sync_changes WHERE entity_id IN (${id}, ${commentId}) AND deleted = 1
      AND ((entity = 'thread' AND entity_id = ${id}) OR (entity = 'comment' AND entity_id = ${commentId})) LIMIT 1
    `);
    if (retired || tx.select({ id: commentThreads.id }).from(commentThreads).where(eq(commentThreads.id, id)).get() || findComment(tx, commentId)) {
      throw invalidCommand();
    }
    const { notifications } = startCommentThread(tx, pageId, actor.userId, { ...commentToStore({ body, format }, appUrl, files), files }, id, commentId);
    const deliveries = [...notifications];
    if (deliveries.length) enqueueEffect(tx, actor, command.id, { type: "personal_comment", deliveries });
    return { threadId: id, commentId, pageId, target: threadState(tx, revisions, commentThread(tx, id), commentId).snapshot() };
  }

  const { comment, thread } = ownedComment(tx, actor.userId, id);
  const location = { threadId: thread.id, commentId: id, pageId: thread.pageId };
  if (command.type === "comment.delete") {
    const files = filesOfComments(tx, [id]).get(id);
    deleteComment(tx, comment);
    if (files) enqueueEffect(tx, actor, command.id, { type: "personal_comment_files", removed: files.map((file) => file.id) });
    return { ...location, target: revisions.project(id, comment.createdAt.getTime(), 0, new Map()).snapshot() };
  }

  const stamp = comparePersonal(ctx, command, commentState(tx, revisions, comment), "body", { requireFresh: true });
  // From an iPad that knows no formatting it keeps its format: who edits one with marks there has them in the text.
  const { body, format = comment.format, files } = command.payload;
  const input = commentToStore({ body, format }, appUrl, files);
  const removed = files ? giveFiles(tx, { ...comment, pageId: thread.pageId }, files) : [];
  if (removed.length) enqueueEffect(tx, actor, command.id, { type: "personal_comment_files", removed });
  const deliveries = [...editComment(tx, comment, input, new Date(now))];
  if (deliveries.length) enqueueEffect(tx, actor, command.id, { type: "personal_comment", deliveries });
  const updated = findComment(tx, id)!;
  stamp(thread.pageId, commentState(tx, revisions, updated));
  return { ...location, target: commentState(tx, revisions, updated).snapshot() };
}

/**
 * The comment, for somebody who may react to it. As for the browser (`/comments/:id/reactions/:sign`), and one refusal for a
 * comment that is gone, one that they aren't given and a page they may not comment on.
 */
export function reactionAccess(db: DbLike, userId: string, id: string) {
  const comment = findComment(db, id);
  if (!comment) throw notFound();
  const { pageId } = commentThread(db, comment.threadId);
  if (!listComments(db, { userId, ids: [id] }).length) throw notFound();
  commentPageAccess(db, userId, pageId, true);
  return { comment, pageId };
}

/**
 * Gives a sign or takes it back. What is asked for is how it should be, so there is nothing to compare with. Its key outlives
 * the session: one that is sent again after another sign-in must not bring back a sign that was taken back meanwhile.
 */
export function applyReaction({ tx, actor, revisions, payloadHash }: CommandContext, command: Reaction) {
  if (Object.keys(command.base).length) throw invalidCommand();
  const { id, sign, given } = command.payload;
  const { comment, pageId } = reactionAccess(tx, actor.userId, id);
  const previous = receipt(tx, actor.userId, command.id);
  if (previous) {
    if (previous.hash !== payloadHash) throw new HttpError(409, "id_reused", t("error.commandIdReused"));
  } else {
    react(tx, comment, pageId, actor.userId, sign, given);
    tx.run(sql`
      INSERT INTO mobile_personal_replies (user_id, command_id, thread_id, comment_id, input_hash, issued_at)
      VALUES (${actor.userId}, ${command.id}, ${comment.threadId}, ${id}, ${payloadHash}, ${commandTime(command.id)})
    `);
  }
  // The comment without its fields: nothing of it depends on a reaction.
  return revisions.project(id, comment.createdAt.getTime(), 0, new Map()).snapshot();
}
