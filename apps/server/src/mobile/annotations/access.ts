import { resolvePageType, t, type MobileAnnotationFile } from "@nibloft/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { canAnnotate } from "../../annotations.js";
import type { DbLike } from "../../db/index.js";
import { filePageAttachment } from "../../file-pages.js";
import { fileStore } from "../../files.js";
import { forbidden, HttpError } from "../../http.js";
import { assertUnlocked } from "../../locks.js";
import { isTrashed, requirePageRole } from "../../permissions.js";
import { identifyAsset } from "../assets/manifest.js";
import { assetActor } from "../assets/receipts.js";

const unavailableFile = () => new HttpError(409, "file_unavailable", t("error.fileBodyUnavailable"));
const changedFile = () => new HttpError(409, "file_changed", t("error.assetManifestChanged"));

export function annotationPage(db: DbLike, userId: string, pageId: string) {
  const grant = requirePageRole(db, userId, pageId, "viewer", { includeTrashed: true });
  if (isTrashed(grant.chain)) throw new HttpError(404, "target_trashed", t("error.pageTrashed"));
  return grant;
}

function attachmentAccess(db: DbLike, userId: string, pageId: string, expected?: MobileAnnotationFile) {
  const { page, role } = annotationPage(db, userId, pageId);
  if (expected) {
    if (!canAnnotate(role)) throw forbidden();
    assertUnlocked(page);
  }
  if (resolvePageType(page.kind, page.pageType) !== "file") throw unavailableFile();
  const file = filePageAttachment(db, pageId);
  if (!file) throw unavailableFile();
  return { file, role };
}

function verifiedFile(file: NonNullable<ReturnType<typeof filePageAttachment>>, expected?: MobileAnnotationFile) {
  if (expected && expected.id !== file.id) throw changedFile();
  if (!file.sha256 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw unavailableFile();
  if (expected && expected.sha256 !== file.sha256) throw changedFile();
  return { ...file, sha256: file.sha256 };
}

export function annotationFile(db: DbLike, userId: string, pageId: string, expected?: MobileAnnotationFile) {
  const { file, role } = attachmentAccess(db, userId, pageId, expected);
  return { file: verifiedFile(file, expected), role };
}

export async function inspectAnnotationFile(req: FastifyRequest, incarnation: string, pageId: string, expected?: MobileAnnotationFile, reply?: FastifyReply) {
  const { db, config } = req.server;
  const { userId } = assetActor(db, req, incarnation);
  const { file } = attachmentAccess(db, userId, pageId, expected);
  if (!file.sha256 && reply) {
    try {
      const { sha256 } = await identifyAsset(req, reply, file);
      return { ...file, sha256 };
    } catch (error) {
      if (error instanceof HttpError && error.code === "asset_unavailable") return undefined;
      throw error;
    }
  }
  const verified = verifiedFile(file, expected);
  return (await fileStore(config.dataDir).size(file.id)) === file.size ? verified : undefined;
}

export function assertInspectedFile(current: ReturnType<typeof verifiedFile>, inspected: Awaited<ReturnType<typeof inspectAnnotationFile>>) {
  if (!inspected) throw unavailableFile();
  if (inspected.id !== current.id || inspected.sha256 !== current.sha256 || inspected.size !== current.size) throw changedFile();
}
