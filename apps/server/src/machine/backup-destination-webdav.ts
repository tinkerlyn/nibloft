import { randomUUID } from "node:crypto";
import { constants, createReadStream, openSync } from "node:fs";
import fs from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { addAbortSignal } from "node:stream";
import { assertDigest, type FileDigest } from "../instance-backup-files.js";
import { packBackupArchive, receiveArchive, unpackBackupArchive } from "./backup-destination-archive.js";
import type { BackupDestinationStore } from "./backup-destination-s3.js";
import { requestBackupWebDav, type BackupDestinationWebDavTransport } from "./backup-destination-webdav-transport.js";
import { backupId } from "./backup-destinations.js";

const maxBytes = 5_000_000_000;
const storageError = () => new Error("Backup destination storage operation failed");
const strongETag = (value: string | null): value is string => value !== null && /^"[\x21\x23-\x2b\x2d-\x7e]+"$/.test(value);

export interface BackupDestinationWebDavSettings {
  /** Private HTTPS collection with a trailing slash. */
  endpoint: string;
  address: string;
  /** Lowercase hex SHA-256 fingerprint of the peer certificate. */
  certificateSha256: string;
  username: string;
  password: string;
  /** Operator has verified the provider guarantees and restrictions documented in Deployment. */
  verifiedProvider: true;
  maxArtifactBytes?: number;
}

function isPrivateIPv4(address: string) {
  if (isIP(address) !== 4) return false;
  const [first, second] = address.split(".").map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

/** Says which setting is wrong, never what it holds. */
export function validateBackupDestinationWebDav(settings: BackupDestinationWebDavSettings) {
  const limit = settings.maxArtifactBytes ?? maxBytes;
  const url = URL.parse(settings.endpoint);
  const text = (value: unknown, max: number, forbidden: RegExp) => typeof value === "string" && value !== "" && value.length <= max && !forbidden.test(value);
  const valid: Record<keyof BackupDestinationWebDavSettings, boolean> = {
    endpoint:
      url?.href === settings.endpoint &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname) &&
      !isIP(url.hostname) &&
      url.pathname.length <= 512 &&
      /^\/(?:[A-Za-z0-9_-]+\/)+$/.test(url.pathname),
    address: isPrivateIPv4(settings.address),
    certificateSha256: text(settings.certificateSha256, 64, /[^a-f0-9]/) && settings.certificateSha256.length === 64,
    username: text(settings.username, 256, /[^\x21-\x39\x3b-\x7e]/),
    password: text(settings.password, 1024, /[^\x21-\x7e]/),
    verifiedProvider: settings.verifiedProvider === true,
    maxArtifactBytes: Number.isSafeInteger(limit) && limit >= 1 && limit <= maxBytes,
  };
  const wrong = Object.entries(valid).find(([, ok]) => !ok);
  if (!url || wrong) throw new Error(`Invalid WebDAV backup destination configuration: ${wrong?.[0] ?? "endpoint"}`);
  return { url, limit };
}

async function makeScratch(scratchRoot: string, dataDir: string) {
  try {
    const root = await fs.realpath(scratchRoot);
    const relative = path.relative(await fs.realpath(dataDir), root);
    const stat = await fs.stat(root);
    if (
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) ||
      !stat.isDirectory() ||
      (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!()))
    ) {
      throw new Error();
    }
    return await fs.mkdtemp(path.join(root, "nibloft-webdav-"));
  } catch {
    throw new Error("Backup destination scratch must be private and outside the live data directory");
  }
}

async function disposeScratch(directory: string) {
  await fs.rm(directory, { recursive: true, force: true }).catch(() => {
    throw storageError();
  });
}

export function webDavBackupDestinationStore(options: {
  settings: BackupDestinationWebDavSettings;
  generation: string;
  scratchRoot: string;
  dataDir: string;
  transport?: BackupDestinationWebDavTransport;
}): BackupDestinationStore {
  const { generation, scratchRoot, dataDir, transport = requestBackupWebDav } = options;
  const settings = { ...options.settings };
  const { url, limit } = validateBackupDestinationWebDav(settings);
  if (!backupId.safeParse(generation).success) throw new Error("Invalid backup destination generation");
  const collection = new URL(`${generation}/`, url);
  const auth = `Basic ${Buffer.from(`${settings.username}:${settings.password}`).toString("base64")}`;

  function captureKey(id: string) {
    if (!backupId.safeParse(id).success) throw storageError();
    return `captures/${id}.zip`;
  }

  function send(
    method: "GET" | "PUT" | "DELETE",
    key: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    body?: ReturnType<typeof createReadStream>,
  ) {
    const resource = new URL(key, collection);
    return transport(
      { url: resource, address: settings.address, certificateSha256: settings.certificateSha256 },
      { method, headers: { ...headers, authorization: auth, "cache-control": "no-cache, no-store", "accept-encoding": "identity" }, signal, body },
    );
  }

  async function create(key: string, file: string, digest: FileDigest) {
    let upload: ReturnType<typeof createReadStream> | undefined;
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      upload = createReadStream(file, { fd });
      const response = await send(
        "PUT",
        key,
        {
          "if-none-match": "*",
          "content-type": "application/zip",
          "content-length": String(digest.bytes),
          "content-digest": `sha-256=:${Buffer.from(digest.sha256, "hex").toString("base64")}:`,
        },
        AbortSignal.timeout(30 * 60_000),
        upload,
      );
      response.body.destroy();
      const etag = response.headers.get("etag");
      const location = response.headers.get("location");
      const resource = new URL(key, collection);
      if (response.status !== 201 || !strongETag(etag) || (location !== null && location !== resource.href && location !== resource.pathname)) {
        throw storageError();
      }
      return etag;
    } catch {
      throw storageError();
    } finally {
      upload?.destroy();
    }
  }

  async function read(key: string, expected?: FileDigest & { etag: string }, file?: string) {
    const signal = AbortSignal.timeout(30 * 60_000);
    try {
      const response = await send("GET", key, expected ? { "if-match": expected.etag } : {}, signal);
      const length = response.headers.get("content-length");
      const bytes = Number(length);
      if (
        response.status !== 200 ||
        response.headers.has("content-encoding") ||
        response.headers.has("content-range") ||
        !strongETag(response.headers.get("etag")) ||
        !length ||
        !/^[1-9][0-9]*$/.test(length) ||
        !Number.isSafeInteger(bytes) ||
        bytes > limit ||
        (expected && (bytes !== expected.bytes || response.headers.get("etag") !== expected.etag))
      ) {
        response.body.destroy();
        throw storageError();
      }
      const received = await receiveArchive(addAbortSignal(signal, response.body), bytes, file);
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

  async function cleanup(stage: string, etag: string) {
    try {
      const response = await send("DELETE", stage, { "if-match": etag }, AbortSignal.timeout(30_000));
      response.body.destroy();
      if (![204, 404, 412].includes(response.status)) throw storageError();
    } catch {
      throw storageError();
    }
  }

  return {
    async openStage(captureId, assertAuthorized) {
      const published = captureKey(captureId);
      assertAuthorized();
      const root = await makeScratch(scratchRoot, dataDir);
      const staging = `staging/${captureId}-${randomUUID()}.zip`;
      const readback = path.join(root, "readback.zip");
      const directory = path.join(root, "archive");
      let stageETag: string | undefined;
      let verified: FileDigest | undefined;
      let transferStarted = false;
      let publishAttempted = false;
      let disposed = false;
      return {
        async transfer(source) {
          if (transferStarted || disposed) throw storageError();
          transferStarted = true;
          assertAuthorized();
          const file = path.join(root, "upload.zip");
          const original = await packBackupArchive(source, file, limit).catch(() => {
            throw storageError();
          });
          assertAuthorized();
          stageETag = await create(staging, file, original);
          await fs.unlink(file).catch(() => {
            throw storageError();
          });
          assertAuthorized();
          const received = await read(staging, { ...original, etag: stageETag }, readback);
          assertAuthorized();
          await unpack(readback, directory);
          verified = received;
          return directory;
        },
        async publish() {
          if (!verified || publishAttempted || disposed) throw storageError();
          publishAttempted = true;
          assertAuthorized();
          const etag = await create(published, readback, verified);
          assertAuthorized();
          await read(published, { ...verified, etag });
          assertAuthorized();
        },
        async dispose() {
          if (disposed) return;
          disposed = true;
          try {
            if (stageETag) await cleanup(staging, stageETag);
          } finally {
            await disposeScratch(root);
          }
        },
      };
    },
    async open(captureId, assertAuthorized) {
      const key = captureKey(captureId);
      assertAuthorized();
      const root = await makeScratch(scratchRoot, dataDir);
      try {
        assertAuthorized();
        const file = path.join(root, "readback.zip");
        const directory = path.join(root, "archive");
        await read(key, undefined, file);
        assertAuthorized();
        await unpack(file, directory);
        return { directory, dispose: () => disposeScratch(root) };
      } catch (error) {
        await disposeScratch(root);
        throw error;
      }
    },
  };
}
