import { createHmac, timingSafeEqual } from "node:crypto";
import { MOBILE_ANNOTATION_PAGE_BYTES, t, type MobileAnnotationFile, type MobileAnnotationQuery, type MobileAnnotationRead } from "@nibloft/shared";
import { and, asc, eq, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { getAnnotation, toAnnotations } from "../../annotations.js";
import type { DbLike } from "../../db/index.js";
import { fileAnnotations } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { assetActor } from "../assets/receipts.js";
import type { Actor } from "../commands/revisions.js";
import { annotationFile, assertInspectedFile, inspectAnnotationFile } from "./access.js";

type Position =
  { mode: "cursor"; file: MobileAnnotationFile; head: number } | { mode: "full" | "delta"; file: MobileAnnotationFile; head: number; after: number };

function fileCursors(secret: string, { userId, sessionId, incarnation }: Actor, pageId: string) {
  const sign = (value: string) =>
    createHmac("sha256", secret)
      .update(JSON.stringify(["nibloft:mobile-annotations:v1", userId, sessionId, incarnation, pageId, value]))
      .digest("base64url");
  return {
    issue(position: Position) {
      const value = Buffer.from(JSON.stringify(position)).toString("base64url");
      return `${value}.${sign(value)}`;
    },
    read(cursor: string, continuation: boolean): Position {
      const invalid = () => new HttpError(400, "invalid_cursor", t("error.invalidInput"));
      const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(cursor);
      if (!match || !timingSafeEqual(Buffer.from(match[2]!), Buffer.from(sign(match[1]!)))) throw invalid();
      const position = JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8")) as Position;
      if (continuation === (position.mode === "cursor")) throw invalid();
      return position;
    },
  };
}

function readPage(tx: DbLike, file: MobileAnnotationFile, after: number, head: number, full: boolean, limit: number) {
  const candidates = tx
    .select({
      id: fileAnnotations.id,
      seq: fileAnnotations.seq,
      rev: fileAnnotations.rev,
      deleted: fileAnnotations.deletedAt,
      bytes: sql<number>`CASE WHEN deleted_at IS NULL
        THEN octet_length(anchor) + octet_length(json_quote(comment)) + 1024 ELSE 128 END`,
    })
    .from(fileAnnotations)
    .where(
      and(
        eq(fileAnnotations.attachmentId, file.id),
        gt(fileAnnotations.seq, after),
        lte(fileAnnotations.seq, head),
        full ? isNull(fileAnnotations.deletedAt) : undefined,
      ),
    )
    .orderBy(asc(fileAnnotations.seq))
    .limit(limit + 1)
    .all();
  let bytes = 0;
  let count = 0;
  for (const candidate of candidates) {
    if (count === limit || (count > 0 && bytes + candidate.bytes > MOBILE_ANNOTATION_PAGE_BYTES)) break;
    bytes += candidate.bytes;
    count++;
  }
  const selected = candidates.slice(0, count);
  const ids = selected.filter((item) => !item.deleted).map((item) => item.id);
  const rows = ids.length ? tx.select().from(fileAnnotations).where(inArray(fileAnnotations.id, ids)).orderBy(asc(fileAnnotations.seq)).all() : [];
  return {
    annotations: toAnnotations(tx, rows),
    deleted: selected.filter((row) => row.deleted).map((row) => ({ id: row.id, revision: row.rev })),
    nextAfter: count < candidates.length ? selected.at(-1)!.seq : null,
  };
}

export async function readAnnotations(req: FastifyRequest, reply: FastifyReply, query: MobileAnnotationQuery): Promise<MobileAnnotationRead> {
  const { pageId, incarnation, since, next, annotationId, limit } = query;
  const { db, config } = req.server;
  const inspected = await inspectAnnotationFile(req, incarnation, pageId, undefined, reply);
  return db.transaction((tx) => {
    const actor = assetActor(tx, req, incarnation);
    const cursors = fileCursors(config.appSecret, actor, pageId);
    const token = next ?? since;
    const position = token === undefined ? undefined : cursors.read(token, next !== undefined);
    const current = annotationFile(tx, actor.userId, pageId).file;
    assertInspectedFile(current, inspected);
    const file = { id: current.id, sha256: current.sha256 };
    if (annotationId) {
      const annotation = getAnnotation(tx, file.id, annotationId);
      return { status: "annotation", incarnation, file, annotation: annotation?.deletedAt ? null : annotation };
    }
    if (position && (position.file.id !== file.id || position.file.sha256 !== file.sha256)) return { status: "reset", incarnation, reason: "file_changed" };

    const { head: latest, floor } = tx.get<{ head: number; floor: number }>(sql`
      SELECT head, floor FROM mobile_annotation_heads WHERE attachment_id = ${file.id}
    `) ?? { head: 0, floor: 0 };
    const mode = position && position.mode !== "full" ? "delta" : "full";
    const head = position && position.mode !== "cursor" ? position.head : latest;
    const after = position ? ("after" in position ? position.after : position.head) : 0;
    if ((mode === "delta" ? after : head) < floor) return { status: "reset", incarnation, reason: "cursor_pruned" };
    const { annotations, deleted, nextAfter } = readPage(tx, file, after, head, mode === "full", limit);
    return {
      status: "page",
      incarnation,
      file,
      mode,
      head,
      annotations,
      deleted,
      cursor: nextAfter === null ? cursors.issue({ mode: "cursor", file, head }) : null,
      next: nextAfter === null ? null : cursors.issue({ mode, file, head, after: nextAfter }),
    };
  });
}
