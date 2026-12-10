import { createHmac } from "node:crypto";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { atLeast, mobilePersonalCommentHeads, mobilePersonalCommentPage, t } from "@nibloft/shared";
import type { DbLike } from "../../db/index.js";
import { comments, commentThreads } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { commentNames, commentPageAccess, projectCommentThread } from "../../routes/comments.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";
import { streamPositions } from "../changes/cursor.js";
import { createRevisions } from "../commands/revisions.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { PERSONAL_PAGE_BYTES } from "./projection.js";
import { threadState } from "./targets.js";

const headPosition = /^([A-Za-z0-9_-]{22})\.([1-9][0-9]{0,15})\.(0|[1-9][0-9]{0,15})$/;
const threadRowid = sql<number>`"comment_threads".rowid`;
const commentRowid = sql<number>`"comments".rowid`;

function commentHead(db: DbLike, principal: MobilePrincipal, id: string, generation: string, secret: string) {
  const { role } = commentPageAccess(db, principal.user.id, id, false);
  const position = db.get<{ seq: string; identity: string }>(sql`
    SELECT CAST(coalesce((SELECT seq FROM mobile_personal_comment_heads WHERE page_id = ${id}), 0) AS TEXT) AS seq,
      CAST(seq AS TEXT) AS identity FROM mobile_personal_comment_identity WHERE id = 1
  `)!;
  const sequence = createHmac("sha256", secret)
    .update(JSON.stringify(["personal-comment-head", principal.user.id, principal.sessionId, generation, id, role, position]))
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
  const threads: (ReturnType<typeof projectCommentThread> & { target: ReturnType<ReturnType<typeof createRevisions>["snapshot"]> | null })[] = [];
  const seek = () =>
    db
      .select({ pos: threadRowid, row: commentThreads })
      .from(commentThreads)
      .where(and(eq(commentThreads.pageId, id), sql`${threadRowid} >= ${threadAt}`))
      .orderBy(threadRowid)
      .get();
  let current = seek();
  let remaining = limit;
  let bytes = 0;
  while (current && remaining > 0) {
    const { row, pos } = current;
    if (pos !== threadAt) commentAt = 0;
    threadAt = pos;
    const items = db
      .select({ pos: commentRowid, row: comments })
      .from(comments)
      .where(and(eq(comments.threadId, row.id), sql`${commentRowid} > ${commentAt}`))
      .orderBy(commentRowid)
      .limit(remaining + 1)
      .all();
    const names = commentNames(db, [...items.map(({ row: comment }) => comment.authorId), ...(row.resolvedBy ? [row.resolvedBy] : [])]);
    const projected = projectCommentThread(
      row,
      items.map(({ row: comment }) => comment),
      names,
    );
    const target = atLeast(role, "commenter") ? threadState(db, revisions, row).snapshot() : null;
    const fragment = { ...projected, comments: projected.comments.slice(0, 0), target };
    const headerBytes = Buffer.byteLength(JSON.stringify(fragment)) + 1;
    if (threads.length && bytes + headerBytes > PERSONAL_PAGE_BYTES - 1024) break;
    bytes += headerBytes;
    for (const [i, comment] of projected.comments.entries()) {
      if (!remaining) break;
      const size = Buffer.byteLength(JSON.stringify(comment)) + 1;
      if (bytes + size > PERSONAL_PAGE_BYTES - 1024) break;
      fragment.comments.push(comment);
      bytes += size;
      remaining--;
      commentAt = items[i]!.pos;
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
