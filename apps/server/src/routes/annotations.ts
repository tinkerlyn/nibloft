import fs from "node:fs";
import type { FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  annotationBatchInput,
  annotationInput,
  annotationPatchInput,
  readerSettingsInput,
  readingStateInput,
  resolvePageType,
  t,
  type FileInfo,
} from "@nibloft/shared";
import {
  annotationCursor,
  applyAnnotationBatch,
  canAnnotate,
  deleteAnnotation,
  fileAccess,
  filePermissions,
  getAnnotation,
  getReaderSettings,
  getReadingState,
  listAnnotations,
  listReferences,
  parseCursor,
  patchAnnotation,
  putAnnotation,
  setReadingState,
  updateReaderSettings,
  type WriteContext,
} from "../annotations.js";
import { attachmentSha256, pdfPageCount, pdfPageImage } from "../pdf.js";
import { DocumentQueueFull } from "../document-tools.js";
import type { DbLike } from "../db/index.js";
import { fileStore } from "../files.js";
import { assertUnlocked } from "../locks.js";
import { workspaces } from "../db/schema.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";

type Params = { id: string };
type AnnotationParams = { id: string; annotationId: string };

function thumbnailParameter(value: unknown): number {
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
}

/** The file reader: annotations of attached files, reading positions, reader settings (see annotations.ts, docs/READER.md). */
export const annotationRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  const dataDir = app.config.dataDir;

  const filePage = (page: { kind: Parameters<typeof resolvePageType>[0]; pageType: string | null }) => resolvePageType(page.kind, page.pageType) === "file";

  function mayWrite(tx: DbLike, userId: string, attachmentId: string) {
    const access = fileAccess(tx, userId, attachmentId);
    if (!canAnnotate(access.role)) throw new HttpError(403, "forbidden", t("error.cannotAnnotate"));
    if (filePage(access.page)) assertUnlocked(access.page);
    return access;
  }

  /** Rechecks the role and File lock after asynchronous hashing, in the annotation transaction. */
  async function write<T>(userId: string, attachmentId: string, mutate: (tx: DbLike, ctx: WriteContext) => T, claimedFileShas: string[] = []) {
    const { attachment } = mayWrite(db, userId, attachmentId);
    const fileSha = await attachmentSha256(db, dataDir, attachment);
    const originalMissing = fileSha !== null && claimedFileShas.includes(fileSha) && (await fileStore(dataDir).size(attachmentId)) === null;
    return db.transaction(
      (tx) => {
        const { role, attachment: current } = mayWrite(tx, userId, attachmentId);
        return mutate(tx, { userId, role, attachmentId, fileSha: current.sha256, originalMissing: originalMissing && current.sha256 === fileSha });
      },
      { behavior: "immediate" },
    );
  }

  app.get<{ Params: Params }>("/attachments/:id/info", async (req): Promise<FileInfo> => {
    const user = requireUser(req);
    const { attachment: a, page, role } = fileAccess(db, user.id, req.params.id);
    const [sha256, pageCount] = await Promise.all([attachmentSha256(db, dataDir, a), pdfPageCount(db, dataDir, a)]);
    const space = db.select().from(workspaces).where(eq(workspaces.id, page.workspaceId)).get()!;
    return {
      file: {
        id: a.id,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        sha256,
        pageCount,
        url: `/api/attachments/${a.id}`,
        createdAt: a.createdAt.toISOString(),
      },
      page: { id: page.id, title: page.title, icon: page.icon, kind: page.kind, pageType: resolvePageType(page.kind, page.pageType) },
      workspace: { id: space.id, name: space.name, kind: space.kind },
      permissions: filePermissions(role, filePage(page) && page.locked),
    };
  });

  app.get<{ Params: Params; Querystring: { page?: string; width?: string } }>(
    "/attachments/:id/thumbnail",
    {
      preHandler: app.rateLimit({
        max: 60,
        timeWindow: "1 minute",
        keyGenerator: (req) => requireUser(req).id,
        errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
      }),
    },
    async (req, reply) => {
      const user = requireUser(req);
      const { attachment } = fileAccess(db, user.id, req.params.id);
      const page = thumbnailParameter(req.query.page ?? "0");
      const width = thumbnailParameter(req.query.width ?? "320");
      if (!Number.isSafeInteger(page)) throw new HttpError(400, "invalid_input", t("error.invalidPdfPage"));
      if (!Number.isSafeInteger(width) || width < 1) throw new HttpError(400, "invalid_input", t("error.invalidPdfThumbnailWidth"));
      let image: Awaited<ReturnType<typeof pdfPageImage>>;
      try {
        image = await pdfPageImage(db, dataDir, attachment, page, width);
      } catch (err) {
        if (!(err instanceof DocumentQueueFull)) throw err;
        reply.header("retry-after", "5");
        throw new HttpError(503, "page_render_busy", t("error.pageRenderBusy"));
      }
      if (image === "out_of_range") throw new HttpError(400, "invalid_input", t("error.invalidPdfPage"));
      if (image === "unavailable") throw new HttpError(501, "page_render_unavailable", t("error.pageRenderUnavailable"));
      if (!image) throw notFound();
      const handle = await fs.promises.open(image.file, "r").catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw notFound();
        throw err;
      });
      const stat = await handle.stat().catch(async (err: unknown) => {
        await handle.close();
        throw err;
      });
      return reply
        .header("content-type", "image/png")
        .header("content-length", stat.size)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("cache-control", "private, max-age=3600")
        .send(handle.createReadStream());
    },
  );

  // All the live annotations, or with `?since=<cursor>` what changed after it (deleted ones as ids).
  app.get<{ Params: Params; Querystring: { since?: string } }>("/attachments/:id/annotations", async (req) => {
    const user = requireUser(req);
    fileAccess(db, user.id, req.params.id);
    return listAnnotations(db, req.params.id, parseCursor(req.query.since));
  });

  app.get<{ Params: AnnotationParams }>("/attachments/:id/annotations/:annotationId", async (req) => {
    const user = requireUser(req);
    fileAccess(db, user.id, req.params.id);
    const annotation = getAnnotation(db, req.params.id, req.params.annotationId);
    if (!annotation) throw notFound();
    return { annotation };
  });

  app.post<{ Params: Params }>("/attachments/:id/annotations/batch", async (req) => {
    const user = requireUser(req);
    const { operations } = parseBody(annotationBatchInput, req.body);
    const claimedFileShas = operations.flatMap(({ op, body }) =>
      op === "put" && body && typeof body === "object" && "fileSha" in body && typeof body.fileSha === "string" ? [body.fileSha] : [],
    );
    const results = await write(user.id, req.params.id, (tx, ctx) => applyAnnotationBatch(tx, ctx, operations), claimedFileShas);
    return { results, cursor: annotationCursor(db) };
  });

  app.put<{ Params: AnnotationParams }>("/attachments/:id/annotations/:annotationId", async (req) => {
    const user = requireUser(req);
    const input = parseBody(annotationInput, req.body);
    const claimedFileShas = input.fileSha === undefined ? [] : [input.fileSha];
    return { annotation: await write(user.id, req.params.id, (tx, ctx) => putAnnotation(tx, ctx, req.params.annotationId, input), claimedFileShas) };
  });

  app.patch<{ Params: AnnotationParams }>("/attachments/:id/annotations/:annotationId", async (req) => {
    const user = requireUser(req);
    const input = parseBody(annotationPatchInput, req.body);
    return { annotation: await write(user.id, req.params.id, (tx, ctx) => patchAnnotation(tx, ctx, req.params.annotationId, input)) };
  });

  // `?baseRev=3`: only if it is still at that rev.
  app.delete<{ Params: AnnotationParams; Querystring: { baseRev?: string } }>("/attachments/:id/annotations/:annotationId", async (req) => {
    const user = requireUser(req);
    const { baseRev } = parseBody(z.object({ baseRev: z.coerce.number().int().min(0).optional() }), req.query);
    return { annotation: await write(user.id, req.params.id, (tx, ctx) => deleteAnnotation(tx, ctx, req.params.annotationId, baseRev)) };
  });

  // The pages that quote the file (fileQuote blocks), by annotation, among those the caller can read.
  app.get<{ Params: Params }>("/attachments/:id/references", async (req) => {
    const user = requireUser(req);
    fileAccess(db, user.id, req.params.id);
    return listReferences(db, user.id, req.params.id);
  });

  // Where the caller stopped reading the file (their own; any reader of the file may keep one).
  app.get<{ Params: Params }>("/attachments/:id/reading-state", async (req) => {
    const user = requireUser(req);
    fileAccess(db, user.id, req.params.id);
    return { readingState: getReadingState(db, user.id, req.params.id) };
  });

  app.put<{ Params: Params }>("/attachments/:id/reading-state", async (req) => {
    const user = requireUser(req);
    fileAccess(db, user.id, req.params.id);
    const input = parseBody(readingStateInput, req.body);
    return { readingState: setReadingState(db, user.id, req.params.id, input) };
  });

  app.get("/me/reader-settings", async (req) => {
    const user = requireUser(req);
    return { settings: getReaderSettings(db, user.id) };
  });

  app.put("/me/reader-settings", async (req) => {
    const user = requireUser(req);
    const input = parseBody(readerSettingsInput, req.body);
    return { settings: updateReaderSettings(db, user.id, input) };
  });
};
