import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { cleanDeletedAttachments, fetchModeOf, insertAttachment, sendAttachment } from "../attachments.js";
import { imageWidth, sendImageVariant } from "../image-variants.js";
import { fileStore, streamToTemp } from "../files.js";
import { sha256OfFile } from "../pdf.js";
import type { DbLike } from "../db/index.js";
import { attachments } from "../db/schema.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { assertUnlocked } from "../locks.js";
import { contentBudget, contentWrite } from "../mobile/parity/content-admin/requests.js";
import { cleanFilename, deletePageFile, listPageFiles, renamePageFile } from "../page-files.js";
import { requirePageRole } from "../permissions.js";
import { writeStoredAttachment } from "../storage-quota.js";
import { IMAGE_WIDTHS, renameFileInput, t, type PageFiles } from "@nibloft/shared";

const CARD_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

async function prepareCardImage(source: string) {
  const image = sharp(source, { failOn: "warning" });
  try {
    const { mediaType, pages } = await image.metadata();
    if (!mediaType || !CARD_IMAGE_TYPES.has(mediaType)) throw new Error("Unsupported card image type");
    // Keep multi-frame WebP as WebP so the animation is preserved.
    if (mediaType !== "image/webp" || (pages ?? 1) > 1) return { mimeType: mediaType, png: null };
    const maxWidth = IMAGE_WIDTHS.at(-1)!;
    const png = await image.autoOrient().resize(maxWidth, maxWidth, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
    return { mimeType: "image/png", png };
  } catch {
    throw new HttpError(400, "bad_image", t("error.cardImageUnreadable"));
  }
}

export const attachmentRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;
  const dataDir = app.config.dataDir;

  // The page's section "Files". Devices ask here too, with the headers of an online write when they change something.
  app.get<{ Params: { id: string } }>("/pages/:id/attachments", async (req, reply): Promise<PageFiles> => {
    const user = requireUser(req);
    contentBudget(req, reply);
    return listPageFiles(db, app.collab, user.id, req.params.id);
  });

  type FileRoute = { Params: { id: string; fileId: string }; Querystring: { used?: string } };
  /** A replay is answered as the first time, for who still sees the page. */
  const change = (req: FastifyRequest<FileRoute>, reply: FastifyReply, write: (tx: DbLike) => void) =>
    contentWrite(
      req,
      reply,
      (tx) => {
        write(tx);
        return { ok: true };
      },
      (tx) => requirePageRole(tx, requireUser(req).id, req.params.id, "viewer"),
    );

  app.patch<FileRoute>("/pages/:id/attachments/:fileId", async (req, reply) => {
    const user = requireUser(req);
    const { filename } = parseBody(renameFileInput, req.body);
    return change(req, reply, (tx) => renamePageFile(tx, user.id, req.params.id, req.params.fileId, filename));
  });

  app.delete<FileRoute>("/pages/:id/attachments/:fileId", async (req, reply) => {
    const user = requireUser(req);
    const { id: pageId, fileId } = req.params;
    const answer = change(req, reply, (tx) => deletePageFile(tx, app.collab, { userId: user.id, pageId, fileId, used: req.query.used === "1" }));
    // What couldn't be removed from the store now goes with the next regular sweep.
    await cleanDeletedAttachments(db, dataDir, [fileId]).catch((err) => req.log.warn({ err, attachmentId: fileId }, "Couldn't remove a deleted file"));
    return answer;
  });

  app.post<{ Params: { id: string }; Querystring: { kind?: string } }>("/pages/:id/attachments", async (req) => {
    const user = requireUser(req);
    const { page: target } = requirePageRole(db, user.id, req.params.id, "editor");
    assertUnlocked(target);
    const { workspaceId } = target;
    const file = await req.file();
    if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
    const id = randomUUID();
    const store = fileStore(dataDir);
    const maxMb = app.config.maxUploadMb;
    const tooLarge = () => new HttpError(413, "too_large", t("error.fileTooLarge", { max: maxMb }));
    const tmp = await streamToTemp(store, file.file, Infinity, tooLarge);
    const converted = `${tmp.file}.png`;
    const cardImage = req.query.kind === "card-image";
    try {
      if (file.file.truncated) throw tooLarge();
      const prepared = cardImage ? await prepareCardImage(tmp.file) : null;
      const mimeType = prepared?.mimeType ?? (file.mimetype || "application/octet-stream");
      const source = prepared?.png ? converted : tmp.file;
      let filename = cleanFilename(file.filename || "file");
      if (prepared?.png) {
        if (prepared.png.length > maxMb * 1024 * 1024) throw tooLarge();
        await fs.promises.writeFile(converted, prepared.png, { mode: 0o600 });
        filename = `${filename.replace(/\.[^.]+$/, "").slice(0, 251) || "image"}.png`;
      }
      // Hashed while it is still on the disk: the file reader's annotations remember which version they were made on.
      const sha256 = await sha256OfFile(source);
      const size = prepared?.png?.length ?? tmp.size;
      const row = await writeStoredAttachment(
        db,
        store,
        { id, workspaceId, accountId: user.id, bytes: size },
        async () => {
          if ((await store.putFile(id, source, mimeType)) !== size) throw notFound();
        },
        (tx) => {
          const { page } = requirePageRole(tx, user.id, req.params.id, "editor");
          assertUnlocked(page);
          return {
            value: insertAttachment(tx, { id, pageId: page.id, filename, mimeType, size, sha256, createdBy: user.id }),
            workspaceId: page.workspaceId,
          };
        },
        (err) => req.log.warn({ err, attachmentId: id }, "Couldn't discard an attachment upload"),
      );
      app.extractor.wake();
      return { attachment: { id: row.id, filename: row.filename, mimeType: row.mimeType, size: row.size, url: `/api/attachments/${row.id}` } };
    } finally {
      await fs.promises.rm(tmp.file, { force: true });
      if (cardImage) await fs.promises.rm(converted, { force: true });
    }
  });

  // `?w=640`: an image at most that wide, compressed (see image-variants.ts); the file as it is otherwise.
  app.get<{ Params: { id: string }; Querystring: { download?: string; w?: string } }>("/attachments/:id", async (req, reply) => {
    const user = requireUser(req);
    const a = db.select().from(attachments).where(eq(attachments.id, req.params.id)).get();
    if (!a) throw notFound();
    requirePageRole(db, user.id, a.pageId, "viewer");
    const download = req.query.download !== undefined;
    const width = download ? null : imageWidth(req.query.w);
    if (width && (await sendImageVariant(reply, dataDir, a, width))) return reply;
    return sendAttachment(reply, dataDir, a, { download, range: req.headers.range, fetchMode: fetchModeOf(req) });
  });
};
