import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { t, type FileValue } from "@nibloft/shared";
import { insertAttachment } from "./attachments.js";
import { rowSnapshot } from "./automations.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, fileCellUploads } from "./db/schema.js";
import { fileStore, streamToTemp } from "./files.js";
import { HttpError, notFound, parseBody } from "./http.js";
import { assertUnlocked } from "./locks.js";
import { sha256OfFile } from "./pdf.js";
import { recheckRequest } from "./request-credentials.js";
import { listProperties } from "./databases.js";
import { columnsToWrite } from "./narrowing.js";
import { databaseAccess } from "./permissions.js";
import { prepareRowEdit, requireRow, writeRowEdit } from "./row-creation.js";
import { checkWorkspaceStorageCapacity, writeStoredAttachment } from "./storage-quota.js";
import { requestChange } from "./change-context.js";
import { recordChanges } from "./row-changes.js";

const requestIdSchema = z.uuidv7().regex(/^[a-f0-9-]+$/);
const propertyIdSchema = z.string().min(1).max(200);
const prepareInput = z.object({ propertyId: propertyIdSchema, uploadId: requestIdSchema });
const commitInput = z.strictObject({ fileUploads: z.strictObject({ propertyId: propertyIdSchema, ids: z.array(requestIdSchema).min(1) }) });
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const FUTURE_MS = 5 * 60_000;

type RowRequest = FastifyRequest<{ Params: { id: string; rowId: string } }>;
type Upload = typeof fileCellUploads.$inferSelect;

export function fileCellUploadExpiry(uploadId: string) {
  const issuedAt = Number.parseInt(uploadId.slice(0, 8) + uploadId.slice(9, 13), 16);
  const now = Date.now();
  if (issuedAt > now + FUTURE_MS) throw new HttpError(400, "clock_skew", t("error.creationKey"));
  if (issuedAt + RETENTION_MS <= now) throw new HttpError(410, "file_upload_expired", t("error.creationKey"));
  return issuedAt + RETENTION_MS;
}

export function requireFileCell(tx: DbLike, userId: string, databaseId: string, rowId: string, propertyId: string) {
  const { page } = requireRow(tx, userId, databaseId, rowId, "editor");
  assertUnlocked(page);
  const property = tx
    .select({ id: databaseProperties.id })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.id, propertyId), eq(databaseProperties.databaseId, databaseId), eq(databaseProperties.type, "file")))
    .get();
  if (!property) throw notFound();
  // A column they aren't sent is refused before the file is read, like one that doesn't exist.
  if (databaseAccess(tx, userId, databaseId)?.kind === "part") {
    const sent = columnsToWrite(tx, userId, databaseId, rowId, listProperties(tx, databaseId), () => ({}));
    if (!sent.some(({ id }) => id === property.id)) throw notFound();
  }
  return page;
}

/** Multipart on the row endpoint. Older servers require JSON here and refuse the request before writing anything. */
export async function prepareFileCellUpload(req: RowRequest) {
  const app = req.server;
  const { id: databaseId, rowId } = req.params;
  const { propertyId, uploadId } = parseBody(prepareInput, req.query);
  const guard = (tx: DbLike) =>
    recheckRequest(tx, req, (userId) => ({
      userId,
      row: requireFileCell(tx, userId, databaseId, rowId, propertyId),
      expiresAt: fileCellUploadExpiry(uploadId),
    }));
  const { row, userId: owner } = guard(app.db);
  const file = await req.file();
  if (!file) throw new HttpError(400, "no_file", t("error.noFile"));
  const store = fileStore(app.config.dataDir);
  const max = app.config.maxUploadMb;
  const tooLarge = () => new HttpError(413, "too_large", t("error.fileTooLarge", { max }));
  const tmp = await streamToTemp(store, file.file, max * 1024 * 1024, tooLarge);
  try {
    if (file.file.truncated) throw tooLarge();
    const filename = (file.filename || "file").replace(/[\\/\r\n]/g, "_").slice(0, 255);
    const mimeType = file.mimetype || "application/octet-stream";
    const sha256 = await sha256OfFile(tmp.file);
    const { size } = tmp;
    const existing = (tx: DbLike, userId: string, workspaceId: string) => {
      const saved = tx
        .select()
        .from(fileCellUploads)
        .where(and(eq(fileCellUploads.userId, userId), eq(fileCellUploads.requestId, uploadId)))
        .get();
      if (
        saved &&
        (saved.rowId !== rowId ||
          saved.propertyId !== propertyId ||
          saved.workspaceId !== workspaceId ||
          saved.filename !== filename ||
          saved.mimeType !== mimeType ||
          saved.size !== size ||
          saved.sha256 !== sha256)
      ) {
        throw new HttpError(409, "id_reused", t("error.creationKey"));
      }
      return saved;
    };
    const replay = () =>
      app.db.transaction((tx) => {
        const live = guard(tx);
        if (live.row.workspaceId !== row.workspaceId || live.userId !== owner) throw notFound();
        return !!existing(tx, live.userId, live.row.workspaceId);
      });
    if (!replay()) {
      const id = randomUUID();
      try {
        await writeStoredAttachment(
          app.db,
          store,
          { id, workspaceId: row.workspaceId, accountId: owner, bytes: size },
          async () => {
            if ((await store.putFile(id, tmp.file, mimeType)) !== size) throw notFound();
          },
          (tx) => {
            const live = guard(tx);
            if (live.row.workspaceId !== row.workspaceId || live.userId !== owner) throw notFound();
            if (existing(tx, live.userId, live.row.workspaceId)) return { value: undefined };
            tx.insert(fileCellUploads)
              .values({
                userId: live.userId,
                requestId: uploadId,
                rowId,
                propertyId,
                workspaceId: live.row.workspaceId,
                attachmentId: id,
                filename,
                mimeType,
                size,
                sha256,
                expiresAt: live.expiresAt,
              })
              .run();
            return { value: undefined, workspaceId: live.row.workspaceId };
          },
          (err) => req.log.warn({ err, attachmentId: id }, "Couldn't discard a file-cell upload"),
        );
      } catch (error) {
        // A concurrent exact replay may have spent the only available quota while this request was reading the file.
        if (!(error instanceof HttpError) || error.code !== "storage_limit" || !replay()) throw error;
      }
    }
    return { fileUpload: { id: uploadId } };
  } finally {
    await fs.rm(tmp.file, { force: true });
  }
}

export function isFileCellCommit(body: unknown) {
  return !!body && typeof body === "object" && Object.hasOwn(body, "fileUploads");
}

export async function commitFileCellUploads(req: RowRequest) {
  const app = req.server;
  const { id: databaseId, rowId } = req.params;
  const {
    fileUploads: { propertyId, ids },
  } = parseBody(commitInput, req.body);
  const uploadIds = [...new Set(ids)];
  const load = (tx: DbLike) =>
    recheckRequest(tx, req, (userId) => {
      const row = requireFileCell(tx, userId, databaseId, rowId, propertyId);
      for (const id of uploadIds) fileCellUploadExpiry(id);
      const entries = tx
        .select()
        .from(fileCellUploads)
        .where(
          and(
            eq(fileCellUploads.userId, userId),
            eq(fileCellUploads.rowId, rowId),
            eq(fileCellUploads.propertyId, propertyId),
            eq(fileCellUploads.workspaceId, row.workspaceId),
            sql`${fileCellUploads.requestId} IN (SELECT value FROM json_each(${JSON.stringify(uploadIds)}))`,
          ),
        )
        .all();
      const byId = new Map(entries.map((upload) => [upload.requestId, upload]));
      if (byId.size !== uploadIds.length) throw notFound();
      return { userId, row, pending: uploadIds.map((id) => byId.get(id)!).filter((upload) => !upload.committed) };
    });
  const staged = app.db.transaction(load).pending;
  const store = fileStore(app.config.dataDir);
  const available = new Set<string>();
  for (const upload of staged) {
    if ((await store.size(upload.attachmentId)) === upload.size) available.add(upload.attachmentId);
  }
  return app.db.transaction(
    (tx) => {
      const { userId, row, pending } = load(tx);
      if (!pending.length) return null;
      if (pending.some((upload) => !available.has(upload.attachmentId))) throw new HttpError(409, "file_upload_unavailable", t("error.fileNotFound"));
      if (pending.some((upload) => upload.size > 0)) checkWorkspaceStorageCapacity(tx, row.workspaceId, userId);
      const before = rowSnapshot(tx, databaseId, rowId);
      const current = before?.[propertyId];
      const files = Array.isArray(current) ? (current as FileValue[]) : [];
      const additions = pending.map(({ attachmentId, filename }) => ({ id: attachmentId, name: filename }));
      for (const upload of pending) publishFileCellUpload(tx, upload);
      // The usual Files value validator can see the new rows in this transaction only.
      const edit = prepareRowEdit(tx, userId, databaseId, rowId, { values: { [propertyId]: [...files, ...additions] } }, true);
      const change = requestChange(req);
      recordChanges(tx, change, () => writeRowEdit(tx, userId, databaseId, rowId, edit));
      return { before, after: rowSnapshot(tx, databaseId, rowId), operationId: change.operationId };
    },
    { behavior: "immediate" },
  );
}

export function publishFileCellUpload(tx: DbLike, upload: Upload) {
  const { userId, requestId, rowId, attachmentId, filename, mimeType, size, sha256 } = upload;
  insertAttachment(tx, { id: attachmentId, pageId: rowId, filename, mimeType, size, sha256, createdBy: userId });
  tx.update(fileCellUploads)
    .set({ committed: true })
    .where(and(eq(fileCellUploads.userId, userId), eq(fileCellUploads.requestId, requestId)))
    .run();
}
