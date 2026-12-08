import fs from "node:fs";
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { fetchModeOf, sendAttachment } from "../attachments.js";
import { imageWidth, sendImageVariant } from "../image-variants.js";
import { fileStore, streamToTemp } from "../files.js";
import { sha256OfFile } from "../pdf.js";
import { attachments } from "../db/schema.js";
import { HttpError, notFound, requireUser } from "../http.js";
import { requirePageRole } from "../permissions.js";
import { t } from "@nibloft/shared";

export const attachmentRoutes: FastifyPluginAsync = async (app) => {
  const db = app.db;
  const dataDir = app.config.dataDir;

  app.post<{ Params: { id: string } }>("/pages/:id/attachments", async (req) => {
    const user = requireUser(req);
    requirePageRole(db, user.id, req.params.id, "editor");
    const file = await req.file();
    if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
    const id = randomUUID();
    const store = fileStore(dataDir);
    const tooLarge = () => new HttpError(413, "too_large", t("error.fileTooLarge", { max: app.config.maxUploadMb }));
    const tmp = await streamToTemp(store, file.file, Infinity, tooLarge);
    if (file.file.truncated) {
      await fs.promises.rm(tmp.file, { force: true });
      throw tooLarge();
    }
    // Hashed while it is still on the disk: the file reader's annotations remember which version they were made on.
    const sha256 = await sha256OfFile(tmp.file);
    const size = await store.putFile(id, tmp.file, file.mimetype || "application/octet-stream");
    const filename = (file.filename || "file").replace(/[\\/\r\n]/g, "_").slice(0, 255);
    const row = db
      .insert(attachments)
      .values({ id, pageId: req.params.id, filename, mimeType: file.mimetype || "application/octet-stream", size, sha256, createdBy: user.id })
      .returning()
      .get();
    app.extractor.wake();
    return { attachment: { id: row.id, filename: row.filename, mimeType: row.mimeType, size: row.size, url: `/api/attachments/${row.id}` } };
  });

  // `?w=640`: an image at most that wide, compressed (see image-variants.ts); the file as it is otherwise.
  app.get<{ Params: { id: string }; Querystring: { download?: string; w?: string } }>("/attachments/:id", async (req, reply) => {
    const user = requireUser(req);
    const a = db.select().from(attachments).where(eq(attachments.id, req.params.id)).get();
    if (!a) throw notFound();
    requirePageRole(db, user.id, a.pageId, "viewer");
    const download = req.query.download !== undefined;
    const width = download ? null : imageWidth(req.query.w);
    if (width) {
      const sent = await sendImageVariant(reply, dataDir, a, width);
      if (sent) return sent;
    }
    return sendAttachment(reply, dataDir, a, { download, range: req.headers.range, fetchMode: fetchModeOf(req) });
  });
};
