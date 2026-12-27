import { randomUUID } from "node:crypto";
import { constants, createReadStream, openSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { assertDigest, type FileDigest } from "../instance-backup-files.js";
import { authorization, S3Client, type S3Settings } from "../s3.js";
import { packBackupArchive, receiveArchive, unpackBackupArchive } from "./backup-destination-archive.js";
import { disposeScratch, makeScratch, storageError } from "./backup-destination-scratch.js";
import { backupId } from "./backup-destinations.js";

const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const maxPutBytes = 5_000_000_000;

export type BackupDestinationS3Settings = Omit<S3Settings, "redirect"> & {
  /** The operator has confirmed conditional PUT and SHA-256 checksum enforcement for this provider. */
  verifiedCreateOnly: true;
  /** Limit for the single, streamed archive object, including its ZIP overhead. */
  maxArtifactBytes?: number;
};

/** Says which setting is wrong, never what it holds. */
export function validateBackupDestinationS3(settings: BackupDestinationS3Settings): number {
  const limit = settings.maxArtifactBytes ?? maxPutBytes;
  const endpoint = URL.parse(settings.endpoint);
  const valid: Record<keyof BackupDestinationS3Settings, boolean> = {
    endpoint: endpoint?.protocol === "https:" && !endpoint.username && !endpoint.password && endpoint.pathname === "/" && !endpoint.search && !endpoint.hash,
    bucket:
      /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(settings.bucket) && settings.bucket.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part)),
    prefix: settings.prefix.length <= 512 && /^(?:[A-Za-z0-9_-]+\/)+$/.test(settings.prefix),
    region: /^[A-Za-z0-9-]+$/.test(settings.region),
    accessKeyId: /^[A-Za-z0-9_-]+$/.test(settings.accessKeyId),
    secretAccessKey: !!settings.secretAccessKey,
    pathStyle: typeof settings.pathStyle === "boolean",
    verifiedCreateOnly: settings.verifiedCreateOnly === true,
    maxArtifactBytes: Number.isSafeInteger(limit) && limit >= 1 && limit <= maxPutBytes,
  };
  const wrong = Object.entries(valid).find(([, ok]) => !ok);
  if (wrong) throw new Error(`Invalid S3 backup destination configuration: ${wrong[0]}`);
  return limit;
}

export function s3BackupDestinationStore(options: {
  settings: BackupDestinationS3Settings;
  generation: string;
  scratchRoot: string;
  dataDir: string;
  transport?: typeof fetch;
}) {
  const { generation, scratchRoot, dataDir, transport = fetch } = options;
  const settings = { ...options.settings };
  const limit = validateBackupDestinationS3(settings);
  if (!backupId.safeParse(generation).success) throw new Error("Invalid backup destination generation");
  const urls = new S3Client({ ...settings, prefix: `${settings.prefix}${generation}/`, redirect: false });

  function captureKey(id: string) {
    if (!backupId.safeParse(id).success) throw storageError();
    return `captures/${id}.zip`;
  }

  async function send(method: "GET" | "PUT" | "DELETE", key: string, upload?: FileDigest & { file: string }): Promise<Response> {
    const url = urls.url(key);
    const at = new Date();
    const payloadHash = upload?.sha256 ?? emptyHash;
    const checksum = upload && Buffer.from(upload.sha256, "hex").toString("base64");
    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-date": at.toISOString().replace(/[-:]|\.\d{3}/g, ""),
      "x-amz-content-sha256": payloadHash,
    };
    if (upload && checksum) {
      headers["if-none-match"] = "*";
      headers["content-type"] = "application/zip";
      headers["content-length"] = String(upload.bytes);
      headers["x-amz-checksum-sha256"] = checksum;
    }
    headers.authorization = authorization(settings, { method, path: url.pathname, query: {}, headers, payloadHash, at });
    delete headers.host;
    const init: RequestInit & { duplex?: "half" } = { method, headers, redirect: "error", signal: AbortSignal.timeout(30 * 60_000) };
    let stream: ReturnType<typeof createReadStream> | undefined;
    try {
      if (upload) {
        const fd = openSync(upload.file, constants.O_RDONLY | constants.O_NOFOLLOW);
        stream = createReadStream(upload.file, { fd });
        init.body = Readable.toWeb(stream) as ReadableStream;
        init.duplex = "half";
      }
      const response = await transport(url.href, init);
      if (method === "GET" && response.status === 200 && !response.headers.has("content-encoding")) return response;
      await response.body?.cancel();
      if (method === "PUT" && ((response.status === 200 && response.headers.get("x-amz-checksum-sha256") === checksum) || response.status === 412))
        return response;
      if (method === "DELETE" && (response.status === 204 || response.status === 404)) return response;
      throw storageError();
    } catch {
      throw storageError();
    } finally {
      stream?.destroy();
    }
  }

  async function read(key: string, expected?: FileDigest, file?: string) {
    try {
      const response = await send("GET", key);
      const length = response.headers.get("content-length");
      const bytes = Number(length);
      if (!response.body || !length || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > limit || (expected && bytes !== expected.bytes)) {
        await response.body?.cancel();
        throw storageError();
      }
      const received = await receiveArchive(Readable.fromWeb(response.body as never), bytes, file);
      assertDigest(received, { bytes, sha256: expected?.sha256 ?? null });
      return received;
    } catch {
      throw storageError();
    }
  }

  async function unpack(file: string, directory: string) {
    try {
      await fs.mkdir(directory, { mode: 0o700 });
      await unpackBackupArchive(file, directory, limit);
    } catch {
      throw storageError();
    }
  }

  return {
    async openStage(captureId: string, assertAuthorized: () => void) {
      const published = captureKey(captureId);
      assertAuthorized();
      const root = await makeScratch(scratchRoot, dataDir, "nibloft-destination-");
      const staging = `staging/${captureId}/${randomUUID()}.zip`;
      const readback = path.join(root, "readback.zip");
      const directory = path.join(root, "archive");
      let stagingAttempted = false;
      let transferStarted = false;
      let publishAttempted = false;
      let verified: FileDigest | undefined;
      let disposed = false;
      return {
        async transfer(source: string) {
          if (transferStarted || disposed) throw storageError();
          transferStarted = true;
          assertAuthorized();
          const file = path.join(root, "upload.zip");
          const original = await packBackupArchive(source, file, limit).catch(() => {
            throw storageError();
          });
          assertAuthorized();
          stagingAttempted = true;
          const result = await send("PUT", staging, { ...original, file });
          if (result.status === 412) {
            stagingAttempted = false;
            throw storageError();
          }
          await fs.unlink(file).catch(() => {
            throw storageError();
          });
          assertAuthorized();
          const received = await read(staging, original, readback);
          await unpack(readback, directory);
          verified = received;
          return directory;
        },
        async publish() {
          if (!verified || publishAttempted || disposed) throw storageError();
          publishAttempted = true;
          assertAuthorized();
          const result = await send("PUT", published, { ...verified, file: readback });
          if (result.status === 412) throw storageError();
          assertAuthorized();
          await read(published, verified);
        },
        async dispose() {
          if (disposed) return;
          disposed = true;
          try {
            if (stagingAttempted) await send("DELETE", staging);
          } finally {
            await disposeScratch(root);
          }
        },
      };
    },
    async open(captureId: string, assertAuthorized: () => void) {
      const key = captureKey(captureId);
      assertAuthorized();
      const root = await makeScratch(scratchRoot, dataDir, "nibloft-destination-");
      try {
        assertAuthorized();
        const file = path.join(root, "readback.zip");
        const directory = path.join(root, "archive");
        await read(key, undefined, file);
        await unpack(file, directory);
        return { directory, dispose: () => disposeScratch(root) };
      } catch (error) {
        await disposeScratch(root);
        throw error;
      }
    },
  };
}

export type BackupDestinationStore = ReturnType<typeof s3BackupDestinationStore>;
