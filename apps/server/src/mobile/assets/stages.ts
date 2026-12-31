import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  t,
  type MobileAssetFinalized,
  type MobileAssetFinalizeInput,
  type MobileAssetStage,
  type MobileAssetStageInput,
  type MobileAssetStart,
  type MobileCommentFileFinalized,
  type MobileCommentFileStart,
  type MobileFileCellFinalized,
  type MobileFileCellStart,
} from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { insertAttachment } from "../../attachments.js";
import { audit } from "../../audit.js";
import { queueRowCreation } from "../../automations.js";
import { newOperation } from "../../change-context.js";
import type { DbLike } from "../../db/index.js";
import { checkFileDestination, insertFilePage, type StoredPdf } from "../../file-pages.js";
import { fileStore, keepFiles } from "../../files.js";
import { HttpError, notFound } from "../../http.js";
import { assertUnlocked } from "../../locks.js";
import { fileCellUploadExpiry } from "../../file-cell-uploads.js";
import { assertPageTypeCreatable } from "../../page-types.js";
import { sha256OfFile, validateFilePagePdf } from "../../pdf.js";
import { requirePageRole } from "../../permissions.js";
import { recordChanges } from "../../row-changes.js";
import { addDeviceCommentFile, commentFileKind, deviceCommentFileId, deviceCommentFileIsHere } from "../../comment-files.js";
import { commentPageAccess } from "../../routes/comments.js";
import { consumeStorage, reconcileStorageReservations, refreshMobileStorageReservation, reserveStorage } from "../../storage-quota.js";
import { mobileGeneration } from "../commands/generation.js";
import { enqueueEffect } from "../commands/effects.js";
import type { Actor } from "../commands/revisions.js";
import { assetEntry, unavailableAsset } from "./manifest.js";
import { asHttpError, assetActor, assetReceipt, completeAssetStart, savedError } from "./receipts.js";
import { checkDeviceFileCell, deviceFileCellFilename, expireOldDeviceFileCells, findPreparedDeviceFileCell, isFileCellInput, recordDeviceFileCell, replayDeviceFileCell } from "./file-cell.js";

export const STAGE_LIFETIME = 24 * 60 * 60_000;
export const MAX_STAGES = 4;
export const CHUNK_BYTES = 1024 * 1024;
const CLEANUP_INTERVAL = 60_000;

type Stage = { id: string; input: string; size: number; offset: number; expiresAt: number };
type Target = MobileAssetStageInput["target"];
type StageQuery = { stageId: string; incarnation: string };
type Finalized = MobileAssetFinalized | MobileFileCellFinalized | MobileCommentFileFinalized;
type FinalizeState =
  { stage: Stage; userId: string } | { result: { value: Finalized } | { error: ReturnType<typeof savedError> }; committed: boolean; discarded?: boolean };

const mismatch = () => new HttpError(422, "asset_upload_mismatch", t("error.assetUploadMismatch"));
const offsetMismatch = (offset: number) => new HttpError(409, "asset_upload_offset", t("error.assetUploadOffset"), { offset });
const incomplete = (offset: number) => new HttpError(409, "asset_upload_incomplete", t("error.assetUploadIncomplete"), { offset });
const unsupportedPdf = () => new HttpError(415, "unsupported_file_type", t("error.filePageOnlyPdf"));
const spoolUnavailable = () => new HttpError(409, "asset_stage_unavailable", t("error.assetStageUnavailable"));
const busy = () => new HttpError(409, "asset_upload_busy", t("error.surfaceBusy"));

function checkTarget(db: DbLike, userId: string, target: Target) {
  if (target.kind === "fileCell") return checkDeviceFileCell(db, userId, target);
  if (target.kind === "attachment") {
    const { page } = requirePageRole(db, userId, target.pageId, "editor");
    // As in the browser. A row lists the file in its section "Files".
    assertUnlocked(page);
    return page.workspaceId;
  }
  // As in the browser (`/pages/:pageId/comments/files`): whoever may comment on the page, also on a locked one.
  if (target.kind === "commentFile") return commentPageAccess(db, userId, target.pageId, true).page.workspaceId;
  assertPageTypeCreatable(db, "file");
  return checkFileDestination(db, { ...target.destination, userId, whole: true });
}

/** The file that is to wait for a comment, if this upload is for one. */
function commentFileOf(userId: string, { target, size, sha256 }: MobileAssetStageInput) {
  return target.kind === "commentFile" ? { id: deviceCommentFileId(userId, target.key), pageId: target.pageId, size, sha256 } : undefined;
}

export function createAssetStages(app: FastifyInstance) {
  const { db, config } = app;
  const store = fileStore(config.dataDir);
  const dir = path.join(config.dataDir, ".mobile-stages");
  const maxBytes = config.maxUploadMb * 1024 * 1024;
  const active = new Set<string>();
  let cleanedIncarnation: string | undefined;
  const spool = (id: string) => path.join(dir, `${id}.part`);
  const transaction = <T>(run: (tx: DbLike) => T) => db.transaction(run, { behavior: "immediate" });

  function lockStage(...ids: string[]) {
    if (ids.some((id) => active.has(id))) throw busy();
    ids.forEach((id) => active.add(id));
    return () => ids.forEach((id) => active.delete(id));
  }

  function remove(file: string) {
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      app.log.warn({ err: error }, "Could not remove a mobile asset spool");
    }
  }

  function cleanup(now = Date.now()) {
    const cleanupResult = transaction((tx) => {
      const incarnation = mobileGeneration(tx);
      tx.run(sql`DELETE FROM mobile_asset_stages WHERE expires_at <= ${now} OR incarnation <> ${incarnation}
        OR session_id IN (SELECT id FROM mobile_device_sessions WHERE revoked_at IS NOT NULL OR expires_at <= ${now} OR absolute_expires_at <= ${now})`);
      if (incarnation !== cleanedIncarnation) expireOldDeviceFileCells(tx, incarnation);
      const abandoned = reconcileStorageReservations(tx, now, "mobile");
      for (const name of fs.readdirSync(dir)) {
        const id = /^([a-f0-9-]{36})\.part$/.exec(name)?.[1];
        if (id && !active.has(id) && !tx.get(sql`SELECT 1 FROM mobile_asset_stages WHERE id = ${id}`)) remove(spool(id));
      }
      return { abandoned, incarnation };
    });
    cleanedIncarnation = cleanupResult.incarnation;
    return cleanupResult.abandoned;
  }

  function cleanupSafely() {
    try {
      const abandoned = cleanup();
      if (abandoned) app.log.info({ count: abandoned }, "Released expired or abandoned mobile storage reservations");
    } catch (error) {
      app.log.warn({ err: error }, "Could not expire mobile asset stages");
    }
  }

  app.addHook("onReady", async () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    cleanupSafely();
  });
  const timer = setInterval(cleanupSafely, CLEANUP_INTERVAL).unref();
  app.addHook("onClose", async () => clearInterval(timer));

  function response(stage: Stage): MobileAssetStage {
    const { id, size, offset, expiresAt } = stage;
    return { stageId: id, size, offset, expiresAt, maxChunkBytes: Math.min(CHUNK_BYTES, maxBytes) };
  }

  function status(req: FastifyRequest, input: StageQuery) {
    return withStage(req, input, (_tx, stage) => {
      const file = fs.statSync(spool(stage.id), { throwIfNoEntry: false });
      if (!file?.isFile() || file.size < stage.offset) throw spoolUnavailable();
      return response(stage);
    });
  }

  function readStage(tx: DbLike, actor: Actor, id: string, now: number): Stage {
    const row = tx.get<Stage>(sql`SELECT id, input, size, offset, expires_at AS expiresAt FROM mobile_asset_stages
      WHERE id = ${id} AND user_id = ${actor.userId} AND session_id = ${actor.sessionId}
        AND incarnation = ${actor.incarnation} AND expires_at > ${now}`);
    if (!row) throw notFound();
    return row;
  }

  function start(req: FastifyRequest, input: MobileAssetStageInput) {
    return transaction((tx) => {
      const now = Date.now();
      const actor = assetActor(tx, req, input.incarnation);
      const receipt = assetReceipt<MobileAssetStart | MobileFileCellStart | MobileCommentFileStart>(tx, actor, "start", input, now);
      const previous = receipt.result && "value" in receipt.result ? receipt.result.value : undefined;
      const commentFile = commentFileOf(actor.userId, input);
      if (previous && "status" in previous && !isFileCellInput(input) && !commentFile) return previous;
      const workspaceId = checkTarget(tx, actor.userId, input.target);
      if (commentFile) {
        // Also under another request: the answer to an earlier one was lost.
        if (deviceCommentFileIsHere(tx, actor.userId, commentFile)) {
          return { status: "complete" as const, result: { pageId: commentFile.pageId, commentFile: { id: commentFile.id } } };
        }
        // It waited in vain for its comment and is gone.
        if (previous && "status" in previous) throw spoolUnavailable();
      }
      if (isFileCellInput(input)) {
        const result = findPreparedDeviceFileCell(tx, actor, input);
        if (result) return { status: "complete" as const, result };
        if (previous && "status" in previous) throw new HttpError(409, "asset_stage_unavailable", t("error.assetStageUnavailable"));
      }
      if (previous) return previous;
      if (input.size > maxBytes) {
        throw new HttpError(413, "file_too_large", t("error.fileTooLarge", { max: config.maxUploadMb }), { maxBytes });
      }
      if (input.target.kind === "filePage" && input.mediaType !== "application/pdf") throw unsupportedPdf();
      const quota = tx.get<{ count: number; bytes: number; oldest: number | null }>(sql`
        SELECT count(*) AS count, coalesce(sum(size), 0) AS bytes, min(expires_at) AS oldest
        FROM mobile_asset_stages WHERE user_id = ${actor.userId} AND incarnation = ${actor.incarnation} AND expires_at > ${now}
      `)!;
      if (quota.count >= MAX_STAGES || quota.bytes + input.size > 2 * maxBytes) {
        const retryAfter = Math.max(1, Math.ceil(((quota.oldest ?? now) - now) / 1000));
        throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"), { retryAfter });
      }
      const expiresAt = Math.min(now + STAGE_LIFETIME, isFileCellInput(input) ? fileCellUploadExpiry(input.requestId) : Infinity);
      const stage = { id: randomUUID(), input: JSON.stringify(input), size: input.size, offset: 0, expiresAt };
      reserveStorage(tx, { id: stage.id, workspaceId, accountId: actor.userId, bytes: stage.size }, "mobile", stage.expiresAt);
      fs.writeFileSync(spool(stage.id), Buffer.alloc(0), { mode: 0o600, flag: "wx" });
      tx.run(sql`
        INSERT INTO mobile_asset_stages (id, user_id, session_id, incarnation, input, size, expires_at)
        VALUES (${stage.id}, ${actor.userId}, ${actor.sessionId}, ${actor.incarnation}, ${stage.input}, ${stage.size}, ${stage.expiresAt})
      `);
      const result = response(stage);
      receipt.save({ value: result });
      return result;
    });
  }

  function withStage<T>(req: FastifyRequest, input: StageQuery, work: (tx: DbLike, stage: Stage) => T) {
    return transaction((tx) => {
      const actor = assetActor(tx, req, input.incarnation);
      const stage = readStage(tx, actor, input.stageId, Date.now());
      checkTarget(tx, actor.userId, (JSON.parse(stage.input) as MobileAssetStageInput).target);
      return work(tx, stage);
    });
  }

  async function append(req: FastifyRequest, input: StageQuery & { offset: number }, bytes: Buffer) {
    const stage = withStage(req, input, (_tx, stage) => stage);
    const unlock = lockStage(stage.id);
    try {
      if (!bytes.length) throw new HttpError(400, "no_file", t("error.noFile"));
      if (input.offset > stage.offset) throw offsetMismatch(stage.offset);
      const end = input.offset + bytes.length;
      if (end > stage.size) throw new HttpError(413, "payload_too_large", t("error.requestTooLarge"));
      if (input.offset < stage.offset && end > stage.offset) throw offsetMismatch(stage.offset);
      const file = await fs.promises.open(spool(stage.id), "r+").catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw spoolUnavailable();
        throw err;
      });
      try {
        const { size: length } = await file.stat();
        if (length < stage.offset) throw spoolUnavailable();
        if (input.offset < stage.offset) {
          const previous = Buffer.alloc(bytes.length);
          const { bytesRead } = await file.read(previous, 0, previous.length, input.offset);
          if (bytesRead !== bytes.length || !previous.equals(bytes)) throw offsetMismatch(stage.offset);
        } else {
          // A crash before SQLite committed may have left unacknowledged bytes at the end.
          if (length > stage.offset) await file.truncate(stage.offset);
          for (let written = 0; written < bytes.length;) {
            const { bytesWritten } = await file.write(bytes, written, bytes.length - written, input.offset + written);
            if (!bytesWritten) throw new Error("Could not write mobile asset chunk");
            written += bytesWritten;
          }
          await file.sync();
        }
      } finally {
        await file.close();
      }
      return withStage(req, input, (tx, current) => {
        if (stage.offset !== current.offset) throw offsetMismatch(current.offset);
        if (input.offset < current.offset) return response(current);
        tx.run(sql`UPDATE mobile_asset_stages SET offset = ${end} WHERE id = ${stage.id}`);
        return response({ ...current, offset: end });
      });
    } finally {
      unlock();
    }
  }

  function finalizeState(req: FastifyRequest, input: MobileAssetFinalizeInput, write?: (tx: DbLike, actor: Actor) => Finalized): FinalizeState {
    return transaction((tx) => {
      const now = Date.now();
      const actor = assetActor(tx, req, input.incarnation);
      const receipt = assetReceipt<Finalized>(tx, actor, "finalize", input, now);
      if (receipt.result) {
        if ("value" in receipt.result) {
          const value = receipt.result.value;
          if ("fileUpload" in value) replayDeviceFileCell(tx, actor, value);
          else if ("commentFile" in value) {
            commentPageAccess(tx, actor.userId, value.pageId, true);
            if (!tx.get(sql`SELECT 1 FROM comment_attachments WHERE id = ${value.commentFile.id}`)) throw spoolUnavailable();
          } else requirePageRole(tx, actor.userId, value.pageId, "viewer");
        }
        return { result: receipt.result, committed: false };
      }
      const stage = readStage(tx, actor, input.stageId, now);
      if (!write && active.has(stage.id)) throw busy();
      const { target, requestId } = JSON.parse(stage.input) as MobileAssetStageInput;
      let value;
      try {
        const workspaceId = checkTarget(tx, actor.userId, target);
        if (stage.offset !== stage.size) throw incomplete(stage.offset);
        const reservation = { id: stage.id, workspaceId, accountId: actor.userId, bytes: stage.size };
        refreshMobileStorageReservation(tx, reservation, stage.expiresAt);
        if (!write) return { stage, userId: actor.userId };
        value = tx.transaction((savepoint) => {
          consumeStorage(savepoint, reservation);
          return write(savepoint, actor);
        });
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode >= 500 || error.code === "asset_upload_incomplete") throw error;
        tx.run(sql`DELETE FROM mobile_asset_stages WHERE id = ${stage.id}`);
        tx.run(sql`DELETE FROM storage_reservations WHERE id = ${stage.id} AND kind = 'mobile'`);
        return { result: receipt.save({ error: savedError(error) }), committed: false, discarded: true };
      }
      tx.run(sql`DELETE FROM mobile_asset_stages WHERE id = ${stage.id}`);
      completeAssetStart(tx, actor, requestId, value);
      return { result: receipt.save({ value }), committed: true, discarded: true };
    });
  }

  async function finalize(req: FastifyRequest, input: MobileAssetFinalizeInput) {
    const initial = finalizeState(req, input);
    if ("result" in initial) {
      if (initial.discarded) remove(spool(input.stageId));
      if ("error" in initial.result) throw asHttpError(initial.result.error);
      return initial.result.value;
    }

    const stage = initial.stage;
    const metadata = JSON.parse(stage.input) as MobileAssetStageInput;
    const { target, sha256, size, mediaType } = metadata;
    const filename = deviceFileCellFilename(metadata.filename);
    const commentFile = commentFileOf(initial.userId, metadata);
    const id = commentFile?.id ?? randomUUID();
    const temp = store.tempPath(randomUUID());
    // The file of a comment has the same id in every stage it is sent through: two at once would write over each other.
    const unlock = lockStage(stage.id, ...(commentFile ? [id] : []));
    const release = keepFiles([id]);
    let uploaded = false;
    let committed = false;
    let rejected: HttpError | undefined;
    let pageCount: number | undefined;
    let kind: Awaited<ReturnType<typeof commentFileKind>> | undefined;
    try {
      try {
        await fs.promises.copyFile(spool(stage.id), temp);
        await fs.promises.chmod(temp, 0o600);
        const actualSize = (await fs.promises.stat(temp)).size;
        if (size !== actualSize || (await sha256OfFile(temp)) !== sha256) throw mismatch();
        if (target.kind === "filePage") pageCount = await validateFilePagePdf(temp, size);
        if (commentFile) kind = await commentFileKind(temp, mediaType);
      } catch (error) {
        if (error instanceof HttpError && error.statusCode < 500) rejected = error;
        else if ((error as NodeJS.ErrnoException).code === "ENOENT") rejected = spoolUnavailable();
        else throw error;
      }
      const here = !!commentFile && !rejected && db.transaction((tx) => deviceCommentFileIsHere(tx, initial.userId, commentFile));
      if (!rejected && !here) {
        uploaded = true;
        if ((await store.putFile(id, temp, kind?.mimeType ?? mediaType)) !== size || (await store.size(id)) !== size) throw unavailableAsset();
      }
      const settled = finalizeState(req, input, (tx, actor) => {
        if (rejected) throw rejected;
        if (isFileCellInput(metadata)) return recordDeviceFileCell(tx, actor, metadata, id);
        const { userId, incarnation } = actor;
        if (commentFile) {
          addDeviceCommentFile(tx, userId, { ...commentFile, ...kind!, filename });
          return { pageId: commentFile.pageId, commentFile: { id } };
        }
        const fields = { id, filename, size, mimeType: mediaType, sha256 };
        let page;
        let file;
        if (target.kind === "filePage") {
          const { destination } = target;
          const title = destination.title ?? (path.basename(fields.filename, path.extname(fields.filename)) || fields.filename);
          const attachment: StoredPdf = { ...fields, mimeType: "application/pdf", pageCount };
          page = recordChanges(tx, newOperation("ipad", userId), () => insertFilePage(tx, { ...destination, id: randomUUID(), userId, title, attachment, whole: true }));
          file = fields;
          audit(tx, req, { action: "page.file_created", target: { type: "page", id: page.id } }, { atomic: true });
          if (destination.databaseId) queueRowCreation(tx, destination.databaseId, page.id);
          if (page.kind === "page" && page.parentId && destination.linkInParent !== "false") {
            enqueueEffect(tx, actor, `assets:${input.requestId}`, {
              type: "relocate_link",
              pageId: page.id,
              previousParent: null,
              parentId: page.parentId,
              closePages: false,
            });
          }
        } else if (target.kind === "attachment") {
          page = requirePageRole(tx, userId, target.pageId, "editor").page;
          file = insertAttachment(tx, { ...fields, pageId: page.id, createdBy: userId });
        } else {
          throw new Error("Missing file-cell preparation");
        }
        return { pageId: page.id, asset: assetEntry(file, { id, size, sha256, mediaType }, incarnation) };
      });
      if (!("result" in settled)) throw new Error("Missing mobile asset finalization result");
      if (settled.discarded) remove(spool(stage.id));
      if ("error" in settled.result) throw asHttpError(settled.result.error);
      const result = settled.result.value;
      committed = settled.committed && (!("fileUpload" in result) || result.fileUpload.attachmentId === id);
      if (committed && "asset" in result) {
        app.extractor.wake();
        if (target.kind === "filePage" && target.destination.databaseId) {
          void app.automations.drainRowCreations().catch((err) => req.log.warn({ err }, "Could not dispatch a row creation"));
        }
      }
      return result;
    } finally {
      unlock();
      remove(temp);
      try {
        if (uploaded && !committed) await store.remove(id);
      } catch (err) {
        req.log.warn({ err, attachmentId: id }, "Could not discard a mobile attachment");
      } finally {
        release();
      }
    }
  }

  return { start, status, append, finalize };
}
