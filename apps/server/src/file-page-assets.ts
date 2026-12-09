import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { eq } from "drizzle-orm";
import { t } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { attachments, filePageBodies } from "./db/schema.js";
import { isAttachmentId, type FileStore } from "./files.js";
import { HttpError } from "./http.js";

type OriginalPdf = Pick<typeof attachments.$inferSelect, "id" | "filename" | "size" | "sha256"> & {
  sha256: string;
  mimeType: "application/pdf";
};

export const unavailableFileBody = () => new HttpError(409, "file_body_unavailable", t("error.fileBodyUnavailable"));

export function getOriginalPdf(db: DbLike, pageId: string): OriginalPdf {
  const attachment = db
    .select({ attachment: attachments })
    .from(filePageBodies)
    .innerJoin(attachments, eq(attachments.id, filePageBodies.attachmentId))
    .where(eq(filePageBodies.pageId, pageId))
    .get()?.attachment;
  if (
    !attachment ||
    attachment.pageId !== pageId ||
    attachment.mimeType !== "application/pdf" ||
    !isAttachmentId(attachment.id) ||
    !attachment.sha256 ||
    !/^[0-9a-f]{64}$/.test(attachment.sha256) ||
    attachment.size <= 0
  ) {
    throw unavailableFileBody();
  }
  return { id: attachment.id, filename: attachment.filename, size: attachment.size, sha256: attachment.sha256, mimeType: "application/pdf" };
}

/** Whether the stored object is there with its recorded size: a cheap check, where reading gigabytes would hold a request. */
export async function assertOriginalPdfStored(store: FileStore, pdf: OriginalPdf) {
  const size = await store.size(pdf.id).catch(() => null);
  if (size !== pdf.size) throw unavailableFileBody();
}

/** Read the entire immutable object, optionally retaining a verified snapshot for the ZIP stream. */
export async function verifyOriginalPdf(store: FileStore, pdf: OriginalPdf, snapshot?: string) {
  try {
    const opened = await store.open(pdf.id);
    if (!opened) throw unavailableFileBody();
    if (opened.size !== pdf.size) {
      opened.stream.destroy();
      throw unavailableFileBody();
    }
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(
      opened.stream,
      async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          size += chunk.length;
          if (size > pdf.size) throw unavailableFileBody();
          hash.update(chunk);
          yield chunk;
        }
      },
      snapshot ? createWriteStream(snapshot) : new Writable({ write: (_chunk, _encoding, done) => done() }),
    );
    if (size !== pdf.size || hash.digest("hex") !== pdf.sha256) throw unavailableFileBody();
  } catch {
    throw unavailableFileBody();
  }
}
