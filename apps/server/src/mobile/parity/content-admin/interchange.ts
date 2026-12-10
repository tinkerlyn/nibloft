import { createHash } from "node:crypto";
import { Transform } from "node:stream";
import { t, type FileImportJob } from "@nibloft/shared";
import { and, eq, isNull, notInArray, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { readContent } from "../../../collab.js";
import type { FileImportOptions } from "../../../import-files.js";
import { requirePageRole } from "../../../permissions.js";
import type { DbLike } from "../../../db/index.js";
import { pages } from "../../../db/schema.js";
import { pageMeta, sortPages } from "../../../pages.js";
import { HttpError } from "../../../http.js";
import { recheckMobileAccess } from "../../access.js";
import { replaceDocument } from "./history.js";
import { contentBudget, contentReceipt } from "./requests.js";

const MiB = 1024 * 1024;
const exportPages = 5_000;
const exportAttachments = 5_000;
const exportBytes = 512 * MiB;
const exportTextBytes = 32 * MiB;

function tooLarge(): never {
  throw new HttpError(413, "export_too_large", t("contentAdmin.exportTooLarge"));
}

export function mobileExport(req: FastifyRequest, reply: FastifyReply) {
  if (!req.mobilePrincipal) return undefined;
  contentBudget(req, reply, true);
  let bytes = 0;
  let textBytes = 0;
  return {
    pages: exportPages,
    attachments: exportAttachments,
    tooLarge,
    authorize: () => {
      recheckMobileAccess(req.server.db, req);
    },
    countBytes(size: number, text = false) {
      bytes += size;
      if (text) textBytes += size;
      if (bytes > exportBytes || textBytes > exportTextBytes) tooLarge();
    },
  };
}

export function workspaceExportRoots(db: DbLike, workspaceId: string) {
  // Workspace membership grants read access to every live root of the space.
  const roots = db
    .select(pageMeta)
    .from(pages)
    .where(and(eq(pages.workspaceId, workspaceId), isNull(pages.parentId), isNull(pages.deletedAt), notInArray(pages.kind, ["row", "block"])))
    .limit(exportPages + 1)
    .all();
  if (roots.length > exportPages) tooLarge();
  return sortPages(roots);
}

export function checkDatabaseExport(db: DbLike, id: string) {
  const size = db.get<{ count: number; bytes: number }>(sql`
    SELECT count(*) AS count, coalesce(sum(bytes), 0) AS bytes FROM (
      SELECT length(cast(props AS blob)) + length(cast(title AS blob)) AS bytes
      FROM pages WHERE parent_id = ${id} AND kind = 'row' AND deleted_at IS NULL AND template = 0 LIMIT ${exportPages + 1}
    )
  `)!;
  if (size.count > exportPages || size.bytes > exportTextBytes) tooLarge();
}

// Hash only the bytes the shared multipart importer actually stages.
export function importUploadDigest() {
  const hash = createHash("sha256");
  return {
    stream: new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    }),
    digest: () => hash.digest("hex"),
  };
}

export function acceptMobileImport(
  req: FastifyRequest,
  payload: unknown,
  answer: { job: FileImportJob },
  checkDestination: (tx: DbLike) => void,
  checkRunning: () => void,
) {
  const { db } = req.server;
  const receipt = contentReceipt<{ job: FileImportJob }>(req, payload);
  const previous = db.transaction(
    (tx) => {
      const saved = receipt.read(tx);
      checkDestination(tx);
      if (saved) return saved;
      checkRunning();
      receipt.save(tx, answer);
    },
    { behavior: "immediate" },
  );
  const authorize = (tx: DbLike) => {
    receipt.authorize(tx);
    checkDestination(tx);
  };
  const writeDocument: NonNullable<FileImportOptions["writeDocument"]> = (pageId, doc, append) => {
    const publish = db.transaction(
      (tx) => {
        authorize(tx);
        requirePageRole(tx, receipt.actor.userId, pageId, "editor");
        const current = append ? readContent(req.server.collab, tx, pageId) : null;
        const content = current ? { ...current, content: [...(current.content ?? []), ...(doc.content ?? [])] } : doc;
        return replaceDocument(req.server, tx, pageId, content);
      },
      { behavior: "immediate" },
    );
    publish();
  };
  return { previous, authorize, writeDocument };
}
