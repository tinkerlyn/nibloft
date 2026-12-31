import fs from "node:fs";
import type { FastifyInstance, FastifyReply } from "fastify";
import { isCommentPicture, type mobileCommentFileQuery } from "@nibloft/shared";
import type { z } from "zod";
import { sendAttachment } from "../../attachments.js";
import { readableCommentFile } from "../../comment-files.js";
import type { DbLike } from "../../db/index.js";
import { imageVariant, imageWidth } from "../../image-variants.js";

/**
 * Sends a picture or file of a comment to a device, under the browser's rule (`readableCommentFile`), asked again after each wait:
 * nothing goes out to somebody who lost the comment meanwhile. With `w`, a picture comes as its smaller copy, if it has one.
 * The bytes under an id never change, so the id is what the parts of one download are checked against.
 */
export async function sendDeviceCommentFile(
  reply: FastifyReply,
  { db, config: { dataDir }, log }: FastifyInstance,
  { id, w }: z.infer<typeof mobileCommentFileQuery>,
  reader: (tx: DbLike) => string,
) {
  const read = () => db.transaction((tx) => readableCommentFile(tx, reader(tx), id));
  const file = read();
  const picture = isCommentPicture(file);
  const width = picture ? imageWidth(w) : null;
  if (width) {
    const copy = await imageVariant(dataDir, file, width)
      .then((path) => (path ? fs.promises.readFile(path) : null))
      .catch((err: unknown) => log.warn({ err, fileId: id }, "Couldn't make a smaller copy of a picture"));
    read();
    if (copy) return reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff").type("image/webp").send(copy);
  }
  return sendAttachment(reply, dataDir, file, {
    download: !picture,
    noStore: true,
    range: reply.request.headers.range,
    verified: { etag: `"${id}"`, ifRange: reply.request.headers["if-range"]?.toString(), authorize: read },
  });
}
