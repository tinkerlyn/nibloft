import { randomBytes, randomUUID } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { keptCopyChanged } from "../../src/connection/assets";
import { ConnectionError } from "../../src/connection/errors";
import { uuid7 } from "../../src/sync/outbox";

/** The request that the native transport makes of one part of a kept file, which it reads from the replica's files itself. */
export async function chunkRequest({ asset, ...request }) {
  if (asset.kind !== "chunk") throw new ConnectionError("invalid_request");
  const { path, offset, length } = asset.upload;
  const handle = await open(path, "r");
  const body = Buffer.alloc(length);
  try {
    const { bytesRead } = await handle.read(body, 0, length, offset);
    if (bytesRead !== length) throw new ConnectionError("storage", { delivery: "unsent", serverCode: keptCopyChanged });
  } finally {
    await handle.close();
  }
  return { ...request, headers: { ...request.headers, "content-type": "application/octet-stream", "content-length": String(length) }, body };
}

/** What a picker hands over: files in the replica's stages, as `stageFiles` gives them to be kept. */
export async function pickedFiles(replica, files, digest) {
  const picked = [];
  for (const { filename, contentType, bytes } of files) {
    const { id: stageId, path } = await replica.createAuthoredFile();
    await writeFile(path, bytes);
    picked.push({ stageId, filename, contentType, size: bytes.length, hash: digest(bytes).toString("hex") });
  }
  return picked;
}

/** As the app makes them for `keepCommentFiles`. */
export const commentFileMaking = (userId, digest, now = Date.now) => ({ userId, digest: async (text) => digest(text), newKey: randomUUID, requestId: () => uuid7(randomBytes(16), now()), now });
