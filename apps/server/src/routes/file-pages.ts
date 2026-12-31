import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { pages } from "../db/schema.js";
import { reservedPageId } from "../page-ids.js";
import { filePageInput, t, type FilePageInput } from "@nibloft/shared";
import { recheckMobileAccess } from "../mobile/access.js";
import { recordVisit } from "../home.js";
import { audit } from "../audit.js";
import { requestChange } from "../change-context.js";
import { linkChildPage } from "../collab.js";
import { fromAutomation, queueRowCreation } from "../automations.js";
import { validateFilePagePdf } from "../pdf.js";
import { checkFileDestination, insertFilePage, readFileBody, type StoredPdf } from "../file-pages.js";
import { fileStore, keepFiles, streamToTemp } from "../files.js";
import { HttpError, requireUser } from "../http.js";
import { creationReceipt, findCreation, getCreationKey, readCreationKey, recordCreation } from "../page-creation.js";
import { readablePageDetail } from "../page-detail.js";
import { assertPageTypeCreatable } from "../page-types.js";
import { recordChanges } from "../row-changes.js";
import { beginStorageWrite, consumeStorage } from "../storage-quota.js";

const localUuid = z.uuid().regex(/^[a-f0-9-]+$/);
const invalidForm = () => new HttpError(400, "validation", t("error.filePageForm"));
function readFields(fields: Record<string, unknown>): FilePageInput {
  if (typeof fields.props === "string") {
    try {
      fields.props = JSON.parse(fields.props);
    } catch {
      throw invalidForm();
    }
  }
  const input = filePageInput.safeParse(fields);
  if (!input.success) throw invalidForm();
  return input.data;
}

export const filePageRoutes: FastifyPluginAsync = async (app) => {
  const { db, config } = app;
  const byteLimit = config.maxUploadMb * 1024 * 1024;

  app.post("/file-pages", async (req, reply) => {
    const user = requireUser(req);
    const key = readCreationKey(req, true)!;
    const existing = getCreationKey(db, user.id, key);
    if (!existing) assertPageTypeCreatable(db, "file");
    if (!req.isMultipart()) throw invalidForm();

    const id = randomUUID();
    const store = fileStore(config.dataDir);
    const release = keepFiles([id]);
    const controller = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableFinished) controller.abort();
    };
    reply.raw.once("close", onClose);
    const tooLarge = () => new HttpError(413, "file_too_large", t("error.fileTooLarge", { max: config.maxUploadMb }), { maxBytes: byteLimit });
    const assertConnected = () => {
      if (req.raw.aborted || controller.signal.aborted) throw invalidForm();
    };

    let tmp: string | undefined;
    let attemptedPut = false;
    let published = false;
    let reservation: ReturnType<typeof beginStorageWrite> | undefined;
    try {
      const fields: Record<string, unknown> = Object.create(null);
      let upload: { input: FilePageInput; localPageId?: string; file: string; filename: string; size: number; sha256: string } | undefined;
      try {
        for await (const part of req.parts({
          limits: { fileSize: byteLimit + 1, fields: 7, fieldSize: 64 * 1024, fieldNameSize: 64 },
        })) {
          if (part.type === "field") {
            if (upload || part.fieldnameTruncated || part.valueTruncated || Object.hasOwn(fields, part.fieldname)) throw invalidForm();
            if (typeof part.value !== "string" && part.fieldname !== "props") throw invalidForm();
            fields[part.fieldname] = part.value;
            continue;
          }
          if (part.fieldname !== "file" || upload) {
            part.file.resume();
            throw invalidForm();
          }
          let input;
          let localPageId: string | undefined;
          try {
            if (Object.hasOwn(fields, "localPageId")) {
              const canonical = localUuid.safeParse(fields.localPageId);
              if (!req.mobilePrincipal || !canonical.success) throw invalidForm();
              localPageId = canonical.data;
              delete fields.localPageId;
            }
            input = readFields(fields);
            if (!existing) {
              assertPageTypeCreatable(db, "file");
              checkFileDestination(db, { ...input, userId: user.id, whole: !!req.mobilePrincipal });
            }
          } catch (err) {
            part.file.resume();
            throw err;
          }
          const hash = createHash("sha256");
          // Busboy's own limit cuts an oversized file and keeps reading the request: a browser shows the 413 only once it has sent everything.
          const spool = await streamToTemp(store, part.file, byteLimit + 1, tooLarge, {
            stageId: id,
            onChunk: (chunk) => hash.update(chunk),
            signal: controller.signal,
          });
          tmp = spool.file;
          if (part.file.truncated || spool.size > byteLimit) throw tooLarge();
          const name = (part.filename || "file.pdf").replace(/[\\/\u0000-\u001f\u007f]/g, "_");
          const filename = Array.from(name).slice(0, 255).join("");
          upload = { input, localPageId, file: spool.file, filename, size: spool.size, sha256: hash.digest("hex") };
        }
      } catch (err) {
        const { code, message } = err as { code?: string; message?: string };
        assertConnected();
        if (code === "FST_REQ_FILE_TOO_LARGE") throw tooLarge();
        if (code?.startsWith("FST_") || /^(Multipart:|Unexpected end of (multipart|form)|Malformed (part|multipart))/.test(message ?? "")) throw invalidForm();
        throw err;
      }
      if (!upload) throw invalidForm();
      assertConnected();
      const { input, localPageId, file, filename, size, sha256 } = upload;
      const title = input.title ?? (path.basename(filename, path.extname(filename)) || filename);
      const receipt = creationReceipt(user.id, key, {
        route: "file",
        ...(localPageId && { localPageId }),
        destination: input.databaseId ? { databaseId: input.databaseId } : { workspaceId: input.workspaceId, parentId: input.parentId ?? null },
        title,
        props: input.props ?? {},
        sha256,
        size,
      });
      if (req.mobilePrincipal) recheckMobileAccess(db, req);
      const replay = findCreation(db, receipt);
      if (replay) {
        req.creationReplay = true;
        const page = readablePageDetail(db, user.id, replay.id);
        if (req.mobilePrincipal && page.kind === "row") recordVisit(db, user.id, page.id);
        return { page, body: await readFileBody(db, config.dataDir, page, page.role) };
      }

      const pageCount = await validateFilePagePdf(file, size);
      assertConnected();
      const attachment: StoredPdf = { id, filename, mimeType: "application/pdf", pageCount, size, sha256 };
      const workspaceId = checkFileDestination(db, { ...input, userId: user.id, whole: !!req.mobilePrincipal });
      reservation = beginStorageWrite(db, { id, workspaceId, accountId: user.id, bytes: size });
      attemptedPut = true;
      if ((await store.putFile(id, file, attachment.mimeType)) !== size || (await store.size(id)) !== size) {
        throw new HttpError(409, "file_body_unavailable", t("error.fileBodyUnavailable"));
      }
      assertConnected();
      const { page, created } = db.transaction(
        (tx) => {
          if (req.mobilePrincipal) recheckMobileAccess(tx, req);
          const previous = findCreation(tx, receipt);
          if (previous) return { page: previous, created: false };
          let page;
          try {
            if (localPageId && (reservedPageId(tx, localPageId) || tx.select({ id: pages.id }).from(pages).where(eq(pages.id, localPageId)).get())) {
              throw new HttpError(409, "page_id_unavailable", t("error.surfacePageIdUnavailable"));
            }
            const made = { ...input, id: localPageId ?? randomUUID(), userId: user.id, title, attachment, whole: !!req.mobilePrincipal };
            page = recordChanges(tx, requestChange(req), () => insertFilePage(tx, made));
            consumeStorage(tx, { id, workspaceId: page.workspaceId, bytes: size });
          } catch (err) {
            if (err instanceof HttpError && err.statusCode === 400) throw new HttpError(400, "validation", err.message);
            throw err;
          }
          recordCreation(tx, receipt, page.id);
          audit(tx, req, { action: "page.file_created", target: { type: "page", id: page.id } }, { atomic: true });
          if (input.databaseId && !fromAutomation(req)) queueRowCreation(tx, input.databaseId, page.id);
          return { page, created: true };
        },
        { behavior: "immediate" },
      );
      published = created;
      req.creationReplay = !created;
      if (created) {
        app.extractor.wake();
        // Like any new subpage, it gets a link at the end of its parent Document.
        if (page.kind === "page" && page.parentId && input.linkInParent !== "false") await linkChildPage(app.collab, db, page.parentId, page.id);
        if (input.databaseId) void app.automations.drainRowCreations().catch((err) => req.log.warn({ err }, "Couldn't dispatch a row creation"));
      }
      reply.code(created ? 201 : 200);
      const detail = readablePageDetail(db, user.id, page.id);
      // The iPad opens the result in its reader. Row leaves enter the device catalog through recent visits.
      if (req.mobilePrincipal && page.kind === "row") recordVisit(db, user.id, page.id);
      return { page: detail, body: await readFileBody(db, config.dataDir, page, detail.role) };
    } finally {
      reply.raw.off("close", onClose);
      try {
        const removals = [];
        if (tmp) removals.push(fs.rm(tmp, { force: true }));
        if (attemptedPut && !published) removals.push(store.remove(id));
        for (const result of await Promise.allSettled(removals)) {
          if (result.status === "rejected") req.log.warn({ err: result.reason, attachmentId: id }, "Couldn't discard a staged File upload");
        }
      } finally {
        try {
          reservation?.close();
        } finally {
          release();
        }
      }
    }
  });
};
