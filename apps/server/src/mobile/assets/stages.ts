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
} from "@nibloft/shared";
import { sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { insertAttachment } from "../../attachments.js";
import { audit } from "../../audit.js";
import { queueRowCreation } from "../../automations.js";
import type { DbLike } from "../../db/index.js";
import { checkFileDestination, insertFilePage, type StoredPdf } from "../../file-pages.js";
import { fileStore, keepFiles } from "../../files.js";
import { HttpError, notFound } from "../../http.js";
import { assertPageTypeCreatable } from "../../page-types.js";
import { sha256OfFile, validateFilePagePdf } from "../../pdf.js";
import { requirePageRole } from "../../permissions.js";
import { mobileGeneration } from "../commands/generation.js";
import { enqueueEffect } from "../commands/effects.js";
import type { Actor } from "../commands/revisions.js";
import { assetEntry, unavailableAsset } from "./manifest.js";
import { asHttpError, assetActor, assetReceipt, completeAssetStart, savedError } from "./receipts.js";

export const STAGE_LIFETIME = 24 * 60 * 60_000;
export const MAX_STAGES = 4;
export const CHUNK_BYTES = 1024 * 1024;
const CLEANUP_INTERVAL = 60_000;

type Stage = { id: string; input: string; size: number; offset: number; expiresAt: number };
type Target = MobileAssetStageInput["target"];
type StageQuery = { stageId: string; incarnation: string };
type FinalizeState =
  { stage: Stage } | { result: { value: MobileAssetFinalized } | { error: ReturnType<typeof savedError> }; committed: boolean; discarded?: boolean };

const mismatch = () => new HttpError(422, "asset_upload_mismatch", t("error.assetUploadMismatch"));
const offsetMismatch = (offset: number) => new HttpError(409, "asset_upload_offset", t("error.assetUploadOffset"), { offset });
const incomplete = (offset: number) => new HttpError(409, "asset_upload_incomplete", t("error.assetUploadIncomplete"), { offset });
const unsupportedPdf = () => new HttpError(415, "unsupported_file_type", t("error.filePageOnlyPdf"));
const spoolUnavailable = () => new HttpError(409, "asset_stage_unavailable", t("error.assetStageUnavailable"));

function checkTarget(db: DbLike, userId: string, target: Target) {
  if (target.kind === "attachment") return requirePageRole(db, userId, target.pageId, "editor").page;
  assertPageTypeCreatable(db, "file");
  const workspaceId = checkFileDestination(db, { ...target.destination, userId });
  assertPageTypeCreatable(db, "file", workspaceId);
}

export function createAssetStages(app: FastifyInstance) {
  const { db, config } = app;
  const store = fileStore(config.dataDir);
  const dir = path.join(config.dataDir, ".mobile-stages");
  const maxBytes = config.maxUploadMb * 1024 * 1024;
  const active = new Set<string>();
  const spool = (id: string) => path.join(dir, `${id}.part`);
  const transaction = <T>(run: (tx: DbLike) => T) => db.transaction(run, { behavior: "immediate" });

  function lockStage(id: string) {
    if (active.has(id)) throw new HttpError(409, "asset_upload_busy", t("error.surfaceBusy"));
    active.add(id);
    return () => active.delete(id);
  }

  function remove(file: string) {
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      app.log.warn({ err: error }, "Could not remove a mobile asset spool");
    }
  }

  function cleanup(now = Date.now()) {
    transaction((tx) => {
      tx.run(sql`DELETE FROM mobile_asset_stages WHERE expires_at <= ${now} OR incarnation <> ${mobileGeneration(tx)}
        OR session_id IN (SELECT id FROM mobile_device_sessions WHERE revoked_at IS NOT NULL OR expires_at <= ${now} OR absolute_expires_at <= ${now})`);
      for (const name of fs.readdirSync(dir)) {
        const id = /^([a-f0-9-]{36})\.part$/.exec(name)?.[1];
        if (id && !active.has(id) && !tx.get(sql`SELECT 1 FROM mobile_asset_stages WHERE id = ${id}`)) remove(spool(id));
      }
    });
  }

  function cleanupSafely() {
    try {
      cleanup();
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
      const receipt = assetReceipt<MobileAssetStart>(tx, actor, "start", input, now);
      const previous = receipt.result && "value" in receipt.result ? receipt.result.value : undefined;
      if (previous && "status" in previous) return previous;
      checkTarget(tx, actor.userId, input.target);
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
      const stage = { id: randomUUID(), input: JSON.stringify(input), size: input.size, offset: 0, expiresAt: now + STAGE_LIFETIME };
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

  function finalizeState(req: FastifyRequest, input: MobileAssetFinalizeInput, write?: (tx: DbLike, actor: Actor) => MobileAssetFinalized): FinalizeState {
    return transaction((tx) => {
      const now = Date.now();
      const actor = assetActor(tx, req, input.incarnation);
      const receipt = assetReceipt<MobileAssetFinalized>(tx, actor, "finalize", input, now);
      if (receipt.result) {
        if ("value" in receipt.result) requirePageRole(tx, actor.userId, receipt.result.value.pageId, "viewer");
        return { result: receipt.result, committed: false };
      }
      const stage = readStage(tx, actor, input.stageId, now);
      const { target, requestId } = JSON.parse(stage.input) as MobileAssetStageInput;
      let value;
      try {
        checkTarget(tx, actor.userId, target);
        if (stage.offset !== stage.size) throw incomplete(stage.offset);
        if (!write) return { stage };
        value = tx.transaction((savepoint) => write(savepoint, actor));
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode >= 500 || error.code === "asset_upload_incomplete") throw error;
        tx.run(sql`DELETE FROM mobile_asset_stages WHERE id = ${stage.id}`);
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
    const filename = Buffer.from(metadata.filename.replace(/[\\/\u0000-\u001f\u007f]/g, "_")).toString();
    const id = randomUUID();
    const temp = store.tempPath(id);
    const unlock = lockStage(stage.id);
    const release = keepFiles([id]);
    let uploaded = false;
    let committed = false;
    let rejected: HttpError | undefined;
    let pageCount: number | undefined;
    try {
      try {
        await fs.promises.copyFile(spool(stage.id), temp);
        await fs.promises.chmod(temp, 0o600);
        const actualSize = (await fs.promises.stat(temp)).size;
        if (size !== actualSize || (await sha256OfFile(temp)) !== sha256) throw mismatch();
        if (target.kind === "filePage") pageCount = await validateFilePagePdf(temp, size);
      } catch (error) {
        if (error instanceof HttpError && error.statusCode < 500) rejected = error;
        else if ((error as NodeJS.ErrnoException).code === "ENOENT") rejected = spoolUnavailable();
        else throw error;
      }
      if (!rejected) {
        uploaded = true;
        if ((await store.putFile(id, temp, mediaType)) !== size || (await store.size(id)) !== size) throw unavailableAsset();
      }
      const settled = finalizeState(req, input, (tx, actor) => {
        if (rejected) throw rejected;
        const { userId, incarnation } = actor;
        const fields = { id, filename, size, mimeType: mediaType, sha256 };
        let page;
        let file;
        if (target.kind === "filePage") {
          const { destination } = target;
          const title = destination.title ?? (path.basename(fields.filename, path.extname(fields.filename)) || fields.filename);
          const attachment: StoredPdf = { ...fields, mimeType: "application/pdf", pageCount };
          page = insertFilePage(tx, { ...destination, id: randomUUID(), userId, title, attachment });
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
        } else {
          page = requirePageRole(tx, userId, target.pageId, "editor").page;
          file = insertAttachment(tx, { ...fields, pageId: page.id, createdBy: userId });
        }
        return { pageId: page.id, asset: assetEntry(file, { id, size, sha256, mediaType }, incarnation) };
      });
      if (!("result" in settled)) throw new Error("Missing mobile asset finalization result");
      committed = settled.committed;
      if (settled.discarded) remove(spool(stage.id));
      if ("error" in settled.result) throw asHttpError(settled.result.error);
      if (committed) {
        app.extractor.wake();
        if (target.kind === "filePage" && target.destination.databaseId) {
          void app.automations.drainRowCreations().catch((err) => req.log.warn({ err }, "Could not dispatch a row creation"));
        }
      }
      return settled.result.value;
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
