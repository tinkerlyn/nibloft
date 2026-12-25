import { and, eq, like, notLike } from "drizzle-orm";
import { t, type MobileAssetStageInput, type MobileFileCellFinalized } from "@nibloft/shared";
import { databaseProperties, fileCellUploads } from "../../db/schema.js";
import type { DbLike } from "../../db/index.js";
import { fileCellUploadExpiry, requireFileCell } from "../../file-cell-uploads.js";
import { HttpError, notFound } from "../../http.js";
import type { Actor } from "../commands/revisions.js";

type Input = MobileAssetStageInput & { target: Extract<MobileAssetStageInput["target"], { kind: "fileCell" }> };
type Upload = typeof fileCellUploads.$inferSelect;

export function isFileCellInput(input: MobileAssetStageInput): input is Input {
  return input.target.kind === "fileCell";
}

// Keep device proofs in their sync incarnation, and outside the browser's UUID-only receipt namespace.
const namespace = "device:";
const incarnationPrefix = (incarnation: string) => `${namespace}${incarnation}:`;
const unavailable = () => new HttpError(409, "file_upload_unavailable", t("error.fileNotFound"));

export function expireOldDeviceFileCells(tx: DbLike, incarnation: string) {
  tx.delete(fileCellUploads)
    .where(
      and(
        eq(fileCellUploads.committed, false),
        like(fileCellUploads.requestId, namespace + "%"),
        notLike(fileCellUploads.requestId, incarnationPrefix(incarnation) + "%"),
      ),
    )
    .run();
}

export function deviceFileCellUpload(tx: DbLike, actor: Actor, id: string) {
  fileCellUploadExpiry(id);
  const account = eq(fileCellUploads.userId, actor.userId);
  const current = tx
    .select()
    .from(fileCellUploads)
    .where(and(account, eq(fileCellUploads.requestId, incarnationPrefix(actor.incarnation) + id)))
    .get();
  // A restore can retain a finished cell edit. Its proof can acknowledge a retry
  // without publishing again. Uncommitted proofs are only valid in their original incarnation.
  return (
    current ??
    tx
      .select()
      .from(fileCellUploads)
      .where(and(account, eq(fileCellUploads.committed, true), like(fileCellUploads.requestId, `${namespace}%:${id}`)))
      .get()
  );
}

export function checkDeviceFileCell(tx: DbLike, userId: string, target: Input["target"]) {
  const { databaseId, rowId, propertyId, workspaceId } = target;
  const row = requireFileCell(tx, userId, databaseId, rowId, propertyId);
  if (row.template || row.workspaceId !== workspaceId) throw notFound();
  return workspaceId;
}

function receipt(id: string, { rowId, attachmentId }: Upload): MobileFileCellFinalized {
  return { pageId: rowId, fileUpload: { id, attachmentId } };
}

export function replayDeviceFileCell(tx: DbLike, actor: Actor, result: MobileFileCellFinalized) {
  const saved = deviceFileCellUpload(tx, actor, result.fileUpload.id);
  if (!saved || saved.attachmentId !== result.fileUpload.attachmentId) throw unavailable();
  const property = tx.select({ databaseId: databaseProperties.databaseId }).from(databaseProperties).where(eq(databaseProperties.id, saved.propertyId)).get();
  if (!property) throw notFound();
  checkDeviceFileCell(tx, actor.userId, {
    kind: "fileCell",
    databaseId: property.databaseId,
    propertyId: saved.propertyId,
    rowId: saved.rowId,
    workspaceId: saved.workspaceId,
  });
}

export function deviceFileCellFilename(filename: string) {
  return Buffer.from(filename.replace(/[\\/\u0000-\u001f\u007f]/g, "_")).toString();
}

export function findPreparedDeviceFileCell(tx: DbLike, actor: Actor, input: Input) {
  const existing = deviceFileCellUpload(tx, actor, input.requestId);
  if (!existing) return;
  const { workspaceId, rowId, propertyId } = input.target;
  if (
    existing.workspaceId !== workspaceId ||
    existing.rowId !== rowId ||
    existing.propertyId !== propertyId ||
    existing.filename !== deviceFileCellFilename(input.filename) ||
    existing.mimeType !== input.mediaType ||
    existing.size !== input.size ||
    existing.sha256 !== input.sha256
  ) {
    throw new HttpError(409, "id_reused", t("error.creationKey"));
  }
  return receipt(input.requestId, existing);
}

export function recordDeviceFileCell(tx: DbLike, actor: Actor, input: Input, attachmentId: string) {
  const previous = findPreparedDeviceFileCell(tx, actor, input);
  if (previous) return previous;
  const { workspaceId, rowId, propertyId } = input.target;
  const upload = {
    userId: actor.userId,
    requestId: incarnationPrefix(actor.incarnation) + input.requestId,
    workspaceId,
    rowId,
    propertyId,
    attachmentId,
    filename: deviceFileCellFilename(input.filename),
    mimeType: input.mediaType,
    size: input.size,
    sha256: input.sha256,
    expiresAt: fileCellUploadExpiry(input.requestId),
    committed: false,
  };
  tx.insert(fileCellUploads).values(upload).run();
  return receipt(input.requestId, upload);
}
