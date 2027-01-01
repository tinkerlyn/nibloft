import { createHmac } from "node:crypto";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { atLeast, deviceComment, mobilePersonalCommentHeads, mobilePersonalCommentPage, t, type MobilePersonalCommentThread } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { reactionsOfComments } from "../../comment-reactions.js";
import { commentNames, filesOfComments, givenThread, listComments, threadsGiven } from "../../comments.js";
import { commentThreads } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { historyStart } from "../../permissions.js";
import { commentPageAccess, projectCommentThread } from "../../routes/comments.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";
import { streamPositions } from "../changes/cursor.js";
import { createRevisions } from "../commands/revisions.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { PERSONAL_PAGE_BYTES } from "./projection.js";
import { commentState, threadState } from "./targets.js";

const headPosition = /^([A-Za-z0-9_-]{22})\.([1-9][0-9]{0,15})\.(0|[1-9][0-9]{0,15})$/;
const threadRowid = sql<number>`"comment_threads".rowid`;

/** All that somebody is sent of the comments of a page, when they are given only those since `start`. */
function threadsSince(db: DbLike, { user, sessionId }: MobilePrincipal, pageId: string, incarnation: string, secret: string, start: number | null) {
  if (start === null) return [];
  const revisions = createRevisions({ userId: user.id, sessionId, incarnation }, secret);
  const found = db
    .select()
    .from(commentThreads)
    .where(and(eq(commentThreads.pageId, pageId), threadsGiven(user.id, start)))
    .orderBy(threadRowid)
    .all();
  return found.flatMap((thread) => {
    const row = givenThread(db, user.id, thread, start);
    if (!row) return [];
    const list = listComments(db, { userId: user.id, threads: [row.id], start, order: "place" }).map(({ row: comment }) => comment);
    const ids = list.map(({ id }) => id);
    const names = commentNames(db, [...list.map(({ authorId }) => authorId), ...(row.resolvedBy ? [row.resolvedBy] : [])]);
    const projected = projectCommentThread(row, list, names, filesOfComments(db, ids), reactionsOfComments(db, ids));
    return [[projected, list.map(({ syncClock }) => syncClock), threadState(db, revisions, row).snapshot()]];
  });
}

function commentHead(db: DbLike, principal: MobilePrincipal, id: string, generation: string, secret: string) {
  const { role } = commentPageAccess(db, principal.user.id, id, false);
  const position = db.get<{ seq: string; identity: string }>(sql`
    SELECT CAST(coalesce((SELECT seq FROM mobile_personal_comment_heads WHERE page_id = ${id}), 0) AS TEXT) AS seq,
      CAST(seq AS TEXT) AS identity FROM mobile_personal_comment_identity WHERE id = 1
  `)!;
  // All comments are sent again when the reader's past of the page begins elsewhere: somebody showed them what was before.
  const start = historyStart(db, principal.user.id, id);
  // It follows the comments that the reader is given, which for some begin later.
  const given = start === 0 ? position : { identity: position.identity, threads: threadsSince(db, principal, id, generation, secret, start) };
  const sequence = createHmac("sha256", secret)
    .update(JSON.stringify(["personal-comment-head-v2", principal.user.id, principal.sessionId, generation, id, role, given, ...(start ? [start] : [])]))
    .digest("base64url")
    .slice(0, 22);
  return { sequence, role };
}

export function personalCommentHeads(db: DbLike, principal: MobilePrincipal, body: z.infer<typeof mobilePersonalCommentHeads>, secret: string) {
  assertMobileGeneration(db, body.incarnation);
  const changed: { id: string; sequence: string }[] = [];
  const unavailable: string[] = [];
  for (const { id, sequence: known } of body.pages) {
    try {
      const { sequence } = commentHead(db, principal, id, body.incarnation, secret);
      if (sequence !== known) changed.push({ id, sequence });
    } catch (error) {
      if (!(error instanceof HttpError) || !["not_found", "not_a_page"].includes(error.code)) throw error;
      unavailable.push(id);
    }
  }
  return { incarnation: body.incarnation, changed, unavailable };
}

export function personalCommentPage(db: DbLike, principal: MobilePrincipal, query: z.infer<typeof mobilePersonalCommentPage>, secret: string) {
  const { id, incarnation, cursor, limit } = query;
  assertMobileGeneration(db, incarnation);
  const { sequence, role } = commentHead(db, principal, id, incarnation, secret);
  const positions = streamPositions("personal_comments", secret);
  let threadAt = 1;
  let commentAt = 0;
  if (cursor) {
    const position = positions.read(principal, { stream: "personal_comments", generation: incarnation, position: cursor });
    const parsed = position && headPosition.exec(position);
    if (!parsed) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
    if (parsed[1] !== sequence) throw new HttpError(409, "personal_comments_changed", t("error.mobilePersonalReset"));
    threadAt = Number(parsed[2]);
    commentAt = Number(parsed[3]);
  }

  const revisions = createRevisions({ userId: principal.user.id, sessionId: principal.sessionId, incarnation }, secret);
  const threads: MobilePersonalCommentThread[] = [];
  const editable = atLeast(role, "commenter");
  const start = historyStart(db, principal.user.id, id);
  /** The next thread of which the reader is given something. */
  const seek = () => {
    if (start === null) return;
    const found = db
      .select({ pos: threadRowid, row: commentThreads })
      .from(commentThreads)
      .where(and(eq(commentThreads.pageId, id), sql`${threadRowid} >= ${threadAt}`, threadsGiven(principal.user.id, start)))
      .orderBy(threadRowid)
      .get();
    const row = found && givenThread(db, principal.user.id, found.row, start);
    return found && row ? { pos: found.pos, row } : undefined;
  };
  let current = seek();
  let remaining = limit;
  let bytes = 0;
  while (current && remaining > 0) {
    const { row, pos } = current;
    if (pos !== threadAt) commentAt = 0;
    threadAt = pos;
    const items = listComments(db, { userId: principal.user.id, threads: [row.id], start, order: "place", after: commentAt, limit: remaining + 1 });
    const names = commentNames(db, [...items.map(({ row: comment }) => comment.authorId), ...(row.resolvedBy ? [row.resolvedBy] : [])]);
    const list = items.map(({ row: comment }) => comment);
    const ids = list.map(({ id }) => id);
    const projected = projectCommentThread(row, list, names, filesOfComments(db, ids), reactionsOfComments(db, ids));
    const target = editable ? threadState(db, revisions, row).snapshot() : null;
    const fragment: MobilePersonalCommentThread = { ...projected, comments: [], target };
    const headerBytes = Buffer.byteLength(JSON.stringify(fragment)) + 1;
    if (threads.length && bytes + headerBytes > PERSONAL_PAGE_BYTES - 1024) break;
    bytes += headerBytes;
    for (const [i, comment] of projected.comments.entries()) {
      if (!remaining) break;
      const { row, place } = items[i]!;
      const target = editable && comment.authorId === principal.user.id ? commentState(db, revisions, row).snapshot() : null;
      const item = { ...deviceComment(comment), target };
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes + size > PERSONAL_PAGE_BYTES - 1024) break;
      fragment.comments.push(item);
      bytes += size;
      remaining--;
      commentAt = place;
    }
    if (items.length && !fragment.comments.length) {
      if (threads.length) break;
      throw new HttpError(413, "payload_too_large", t("error.requestTooLarge"));
    }
    threads.push(fragment);
    if (fragment.comments.length < items.length) break;
    if (items.length === 0) remaining--;
    threadAt = pos + 1;
    commentAt = 0;
    current = seek();
  }
  return {
    id,
    incarnation,
    sequence,
    threads,
    cursor: current ? positions.issue(principal, incarnation, `${sequence}.${threadAt}.${commentAt}`).position : null,
  };
}
