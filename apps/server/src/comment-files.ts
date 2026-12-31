import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { and, eq, isNull, lt } from "drizzle-orm";
import sharp from "sharp";
import { COMMENT_FILES_MAX, commentFileIdOf, commentFileSeed, isCommentPicture, t, type CommentFile, type PageRole } from "@nibloft/shared";
import { filesOfComments, listComments, toCommentFile, type CommentFileRow } from "./comments.js";
import type { DbLike } from "./db/index.js";
import { commentAttachments } from "./db/schema.js";
import { fileStore, streamToTemp } from "./files.js";
import { HttpError, notFound } from "./http.js";
import { cleanFilename } from "./page-files.js";
import { sha256OfFile } from "./pdf.js";
import { requirePageRole } from "./permissions.js";
import { writeStoredAttachment } from "./storage-quota.js";

/**
 * The pictures and files of comments. A file is sent first and waits, seen by nobody but its writer, until a comment takes
 * it (`giveFiles`). From then on it is the comment's: readable by whoever is given the comment, gone with it. It is never one
 * of the page's attachments, which only somebody who may edit the page can add.
 */

/** How long a file waits for its comment. */
const WAIT_MS = 24 * 60 * 60_000;
/** Of one person, over all pages: more than anybody writes comments at once, and little enough to be no way to fill a space. */
const WAITING_MAX = 5 * COMMENT_FILES_MAX;

const waitingOf = (userId: string) => and(eq(commentAttachments.createdBy, userId), isNull(commentAttachments.commentId));

/**
 * The file, for somebody who is given its comment at this moment, or whose own it is while it waits for one. Everybody else
 * gets the answer for a file that isn't there.
 */
export function readableCommentFile(db: DbLike, userId: string, id: string): CommentFileRow {
  const file = db.select().from(commentAttachments).where(eq(commentAttachments.id, id)).get();
  if (!file) throw notFound();
  // As for the comments of the page (`commentPageAccess`): those of what has become a database are shown to nobody.
  if (requirePageRole(db, userId, file.pageId, "viewer").page.kind === "database") throw notFound();
  const theirs = file.commentId === null ? file.createdBy === userId : listComments(db, { userId, ids: [file.commentId] }).length > 0;
  if (!theirs) throw notFound();
  return file;
}

/** What a file is, by what is in it: one that only calls itself a picture is kept as a file to be saved. */
export async function commentFileKind(file: string, claimed: string) {
  const other = { mimeType: "application/octet-stream", width: null, height: null };
  if (!isCommentPicture({ mimeType: claimed })) return { ...other, mimeType: claimed.slice(0, 255) || other.mimeType };
  try {
    const { mediaType = "", autoOrient } = await sharp(file, { failOn: "none" }).metadata();
    return isCommentPicture({ mimeType: mediaType }) ? { mimeType: mediaType, width: autoOrient.width, height: autoOrient.height } : other;
  } catch {
    return other;
  }
}

function mayWait(db: DbLike, userId: string) {
  const waiting = db.select({ id: commentAttachments.id }).from(commentAttachments).where(waitingOf(userId)).all().length;
  if (waiting >= WAITING_MAX) throw new HttpError(409, "too_many_files", t("error.commentFilesWaiting"));
}

/** Takes a file for a comment that is being written on this page. `access` says whether somebody may comment there. */
export async function receiveCommentFile(
  req: FastifyRequest,
  userId: string,
  access: (db: DbLike) => { page: { id: string; workspaceId: string }; role: PageRole },
): Promise<CommentFile> {
  const { db, config } = req.server;
  const { workspaceId } = access(db).page;
  mayWait(db, userId);
  const file = await req.file();
  if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
  const store = fileStore(config.dataDir);
  const tooLarge = () => new HttpError(413, "too_large", t("error.fileTooLarge", { max: config.maxUploadMb }));
  const tmp = await streamToTemp(store, file.file, config.maxUploadMb * 1024 * 1024, tooLarge);
  try {
    if (file.file.truncated) throw tooLarge();
    const id = randomUUID();
    const { size } = tmp;
    const kind = await commentFileKind(tmp.file, file.mimetype);
    const sha256 = await sha256OfFile(tmp.file);
    const row = await writeStoredAttachment(
      db,
      store,
      { id, workspaceId, accountId: userId, bytes: size },
      async () => {
        if ((await store.putFile(id, tmp.file, kind.mimeType)) !== size) throw notFound();
      },
      (tx) => {
        const { page } = access(tx);
        mayWait(tx, userId);
        const filename = cleanFilename(file.filename || "file");
        const value = tx
          .insert(commentAttachments)
          .values({ id, pageId: page.id, filename, ...kind, size, sha256, createdBy: userId })
          .returning()
          .get();
        return { value, workspaceId: page.workspaceId };
      },
      (err) => req.log.warn({ err, fileId: id }, "Couldn't discard a file of a comment"),
    );
    return toCommentFile(row);
  } finally {
    await fs.promises.rm(tmp.file, { force: true });
  }
}

/** A file that a device sends for a comment (mobile/assets/stages.ts). */
export type DeviceCommentFile = { id: string; pageId: string; size: number; sha256: string };

export const deviceCommentFileId = (userId: string, key: string) =>
  commentFileIdOf(createHash("sha256").update(commentFileSeed(userId, key)).digest("hex"));

/**
 * Whether it is here already: sent before, and its answer lost. If not, whether one more may wait. Another file under this id
 * can only be this person's own, sent with the same key.
 */
export function deviceCommentFileIsHere(db: DbLike, userId: string, { id, pageId, size, sha256 }: DeviceCommentFile): boolean {
  const file = db.select().from(commentAttachments).where(eq(commentAttachments.id, id)).get();
  if (!file) {
    mayWait(db, userId);
    return false;
  }
  if (file.createdBy !== userId || file.pageId !== pageId || file.size !== size || file.sha256 !== sha256) {
    throw new HttpError(409, "id_reused", t("error.creationKeyReused"));
  }
  return true;
}

/** Lets it wait for its comment, like one that a browser sent. */
export function addDeviceCommentFile(
  tx: DbLike,
  userId: string,
  file: DeviceCommentFile & { filename: string } & Awaited<ReturnType<typeof commentFileKind>>,
) {
  if (deviceCommentFileIsHere(tx, userId, file)) return;
  tx.insert(commentAttachments)
    .values({ ...file, filename: cleanFilename(file.filename), createdBy: userId })
    .run();
}

/**
 * Makes these the files of a comment, in this order, and deletes those it had besides. In the transaction that writes the
 * comment. Only files it has already, or that wait on its page for its writer, can be given to it: any other id is answered
 * alike, whether it is a file of the page, of another comment, of somebody else or of nothing. Returns the ids of the deleted.
 */
export function giveFiles(tx: DbLike, comment: { id: string; pageId: string; authorId: string }, ids: string[]): string[] {
  const wanted = [...new Set(ids)];
  const had = (filesOfComments(tx, [comment.id]).get(comment.id) ?? []).map(({ id }) => id);
  wanted.forEach((id, position) => {
    const mine = had.includes(id)
      ? eq(commentAttachments.commentId, comment.id)
      : and(waitingOf(comment.authorId), eq(commentAttachments.pageId, comment.pageId));
    const given = tx
      .update(commentAttachments)
      .set({ commentId: comment.id, position })
      .where(and(eq(commentAttachments.id, id), mine))
      .run();
    if (!given.changes) throw new HttpError(400, "comment_file_missing", t("error.commentFileMissing"));
  });
  const gone = had.filter((id) => !wanted.includes(id));
  for (const id of gone) tx.delete(commentAttachments).where(eq(commentAttachments.id, id)).run();
  return gone;
}

/** Puts a file aside that no comment has taken. */
export function discardWaitingFile(db: DbLike, userId: string, id: string) {
  readableCommentFile(db, userId, id);
  const gone = db
    .delete(commentAttachments)
    .where(and(eq(commentAttachments.id, id), waitingOf(userId)))
    .run();
  if (!gone.changes) throw notFound();
}

/** Files whose comment was never sent. */
export function dropAbandonedCommentFiles(db: DbLike, now = Date.now()) {
  db.delete(commentAttachments)
    .where(and(isNull(commentAttachments.commentId), lt(commentAttachments.createdAt, new Date(now - WAIT_MS))))
    .run();
}
