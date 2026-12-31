import { deepStrictEqual } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { z } from "zod";
import { holdBackupFiles } from "./attachments.js";
import { prepareBackupDatabase } from "./backup-database.js";
import { isFileId, fileStore, S3Store } from "./files.js";
import {
  assertDigest,
  inventory,
  localDirectories,
  localRoots,
  readBucketObject,
  readDiskFile,
  requireDirectoryIfPresent,
  safePath,
  type FileDigest,
} from "./instance-backup-files.js";
import type { S3Client, S3Settings } from "./s3.js";

const DB_FILE = "nibloft.db";
const MANIFEST_FILE = "manifest.json";
const bytes = z.int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const digest = { bytes, sha256 };
const isLocalPath = (name: string) =>
  safePath(name) &&
  (name === "vapid.json" ||
    localDirectories.some((dir) => name.startsWith(`${dir}/`)) ||
    (name.startsWith("uploads/") && isFileId(name.slice("uploads/".length))));

const manifestSchema = z.strictObject({
  version: z.literal(1),
  attachmentStore: z.enum(["folder", "s3"]),
  database: z.strictObject(digest),
  local: z.array(z.strictObject({ name: z.string().refine(isLocalPath), ...digest })),
  bucket: z.array(z.strictObject({ id: z.string().refine(isFileId), ...digest, versionId: z.string().min(1).nullable() })),
});
type Manifest = z.infer<typeof manifestSchema>;
type Attachment = { id: string; bytes: number; sha256: string | null; mimeType: string };
type LocalReference = { name: string; bytes: number | null };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function verifyMetadata(manifest: Manifest) {
  return {
    version: manifest.version,
    attachmentStore: manifest.attachmentStore,
    database: manifest.database,
    localFiles: { count: manifest.local.length, sha256: hash(manifest.local.map(({ name, bytes, sha256 }) => [name, bytes, sha256])) },
    bucketManifest: { count: manifest.bucket.length, sha256: hash(manifest.bucket.map(({ id, bytes, sha256, versionId }) => [id, bytes, sha256, versionId])) },
  };
}

export type InstanceBackupVerification = ReturnType<typeof verifyMetadata>;

export class InstanceBackupError extends Error {
  constructor(readonly phase: "capture" | "verify" | "restore" | "cleanup") {
    super(`Instance backup ${phase} failed`);
  }
}

/** Every file in the store: those of pages, and those of comments, which a copy from before there were any doesn't have. */
function storedFiles(database: Database.Database, columns: string) {
  const tables = database.prepare<[], string>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('attachments', 'comment_attachments')").pluck().all();
  return `${tables.map((table) => `SELECT ${columns} FROM ${table}`).join(" UNION ALL ")} ORDER BY id`;
}

function readSnapshot(file: string, verify: boolean) {
  const snapshot = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (verify) {
      deepStrictEqual(snapshot.pragma("integrity_check", { simple: true }), "ok");
      deepStrictEqual(snapshot.pragma("foreign_key_check"), []);
      deepStrictEqual(snapshot.pragma("journal_mode", { simple: true }), "delete");
      deepStrictEqual(snapshot.prepare("SELECT rotate_on_start FROM sync_instance WHERE id = 1").pluck().get(), 1);
    }
    const attachments = snapshot.prepare<[], Attachment>(storedFiles(snapshot, "id, size AS bytes, sha256, mime_type AS mimeType")).all();
    const localRefs = snapshot
      .prepare<[], LocalReference>(
        `
      SELECT 'avatars/' || avatar AS name, avatar_bytes AS bytes FROM users WHERE avatar IS NOT NULL
      UNION ALL SELECT 'icons/' || file, bytes FROM custom_icons
      UNION ALL SELECT 'branding/' || json_extract(config, '$.logo'), logo_bytes
        FROM instance_settings WHERE id = 'default' AND json_extract(config, '$.logo') IS NOT NULL
    `,
      )
      .all();
    return { attachments, localRefs };
  } finally {
    snapshot.close();
  }
}

function matchSnapshot(manifest: Manifest, snapshot: ReturnType<typeof readSnapshot>) {
  const local = new Map(manifest.local.map((entry) => [entry.name, entry]));
  const bucket = new Map(manifest.bucket.map((entry) => [entry.id, entry]));
  const localUploads = manifest.local.filter((entry) => entry.name.startsWith("uploads/")).length;
  deepStrictEqual(localUploads, manifest.attachmentStore === "folder" ? snapshot.attachments.length : 0);
  deepStrictEqual(bucket.size, manifest.attachmentStore === "s3" ? snapshot.attachments.length : 0);
  for (const attachment of snapshot.attachments) {
    const found = manifest.attachmentStore === "folder" ? local.get(`uploads/${attachment.id}`) : bucket.get(attachment.id);
    if (!found || !isFileId(attachment.id)) throw new Error("Missing attachment");
    assertDigest(found, attachment);
  }
  for (const { name, bytes } of snapshot.localRefs) {
    const found = local.get(name);
    if (!found || (bytes !== null && bytes !== found.bytes)) throw new Error("Missing or incorrectly sized local image");
  }
}

function assertSortedUnique(keys: string[]) {
  if (keys.some((key, index) => index > 0 && key <= keys[index - 1]!)) throw new Error("Invalid manifest order");
}

async function inspectBackup(directory: string, expected: InstanceBackupVerification) {
  deepStrictEqual((await fs.readdir(directory)).sort(), [MANIFEST_FILE, DB_FILE, "local", "bucket"].sort());
  for (const subdir of ["local", "bucket"]) if (!(await fs.lstat(path.join(directory, subdir))).isDirectory()) throw new Error("Invalid backup directory");
  const manifestPath = path.join(directory, MANIFEST_FILE);
  if (!(await fs.lstat(manifestPath)).isFile()) throw new Error("Invalid manifest file");
  const manifest = manifestSchema.parse(JSON.parse(await fs.readFile(manifestPath, "utf8")));
  assertSortedUnique(manifest.local.map((entry) => entry.name));
  assertSortedUnique(manifest.bucket.map((entry) => entry.id));
  deepStrictEqual(verifyMetadata(manifest), expected);
  deepStrictEqual(
    [...inventory(path.join(directory, "local")).keys()].sort(),
    manifest.local.map((entry) => entry.name),
  );
  deepStrictEqual(
    [...inventory(path.join(directory, "bucket")).keys()].sort(),
    manifest.bucket.map((entry) => entry.id),
  );
  return manifest;
}

async function verifyPayload(directory: string, manifest: Manifest) {
  const dbFile = path.join(directory, DB_FILE);
  assertDigest(await readDiskFile(dbFile), manifest.database);
  matchSnapshot(manifest, readSnapshot(dbFile, true));
  for (const entry of manifest.local) assertDigest(await readDiskFile(path.join(directory, "local", entry.name)), entry);
  for (const entry of manifest.bucket) assertDigest(await readDiskFile(path.join(directory, "bucket", entry.id)), entry);
}

/** Check the complete staged artifact against verification metadata retained by the caller. */
export async function verifyInstanceBackup(directory: string, expected: InstanceBackupVerification): Promise<InstanceBackupVerification> {
  try {
    const manifest = await inspectBackup(directory, expected);
    await verifyPayload(directory, manifest);
    return verifyMetadata(manifest);
  } catch {
    throw new InstanceBackupError("verify");
  }
}

async function copySnapshot(app: FastifyInstance, destination: string, folderAttachments: boolean) {
  const live = app.db.$client;
  if (live.memory || live.pragma("journal_mode", { simple: true }) !== "wal") throw new Error("A file-backed WAL database is required");
  const source = new Database(live.name, { readonly: true, fileMustExist: true });
  try {
    source.exec("BEGIN");
    source.prepare("SELECT count(*) FROM sqlite_schema").pluck().get(); // Establish the read view before yielding.
    const local = inventory(app.config.dataDir, localRoots);
    // Record local attachment metadata at the same instant, even for old rows with no content digest.
    if (folderAttachments) requireDirectoryIfPresent(path.join(app.config.dataDir, "uploads"));
    const uploads = folderAttachments
      ? inventory(
          app.config.dataDir,
          source
            .prepare(storedFiles(source, "id"))
            .pluck()
            .all()
            .map((id) => {
              if (typeof id !== "string" || !isFileId(id)) throw new Error("Invalid attachment identifier");
              return `uploads/${id}`;
            }),
        )
      : new Map();
    await source.backup(destination);
    return { local, uploads };
  } finally {
    source.close();
  }
}

interface CapturedInstanceBackup {
  directory: string;
  verification: InstanceBackupVerification;
  dispose(): Promise<void>;
}

/** Make a private staging directory. The caller owns its lifetime after a successful capture. */
export async function captureInstanceBackup(app: FastifyInstance, scratchRoot: string): Promise<CapturedInstanceBackup> {
  let directory: string | undefined;
  let release: (() => void) | undefined;
  try {
    const root = await fs.realpath(scratchRoot);
    const data = await fs.realpath(app.config.dataDir);
    const relative = path.relative(data, root);
    if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))) {
      throw new Error("Backup staging must be outside the instance data directory");
    }
    const staging = (directory = await fs.mkdtemp(path.join(root, "nibloft-backup-")));
    const dbFile = path.join(staging, DB_FILE);
    await fs.mkdir(path.join(staging, "local"), { mode: 0o700 });
    await fs.mkdir(path.join(staging, "bucket"), { mode: 0o700 });
    await app.collab.flushPendingStores();
    release = holdBackupFiles(app.db, app.config.dataDir, () => app.log.warn("Could not resume attachment cleanup after backup"));
    const files = fileStore(app.config.dataDir);
    const observed = await copySnapshot(app, dbFile, files.kind === "folder");
    const copy = new Database(dbFile, { fileMustExist: true });
    try {
      prepareBackupDatabase(copy);
      copy.pragma("journal_mode = DELETE");
    } finally {
      copy.close();
    }

    const snapshot = readSnapshot(dbFile, false);
    const local: Manifest["local"] = [];
    const bucket: Manifest["bucket"] = [];
    for (const [name, stat] of observed.local) {
      if (!isLocalPath(name)) throw new Error("Invalid local backup path");
      const digest = await readDiskFile(path.join(data, name), path.join(staging, "local", name), stat);
      local.push({ name, ...digest });
    }
    for (const attachment of snapshot.attachments) {
      const { id } = attachment;
      if (!isFileId(id)) throw new Error("Invalid attachment identifier");
      if (files instanceof S3Store) {
        const digest = await readBucketObject(files.client, id, attachment, path.join(staging, "bucket", id));
        bucket.push({ id, ...digest });
      } else {
        const name = `uploads/${id}`;
        const stat = observed.uploads.get(name);
        if (!stat) throw new Error("Missing local attachment");
        const digest = await readDiskFile(path.join(data, name), path.join(staging, "local", name), stat);
        assertDigest(digest, attachment);
        local.push({ name, ...digest });
      }
    }
    release();
    release = undefined;
    local.sort((a, b) => (a.name < b.name ? -1 : a.name === b.name ? 0 : 1));
    bucket.sort((a, b) => (a.id < b.id ? -1 : a.id === b.id ? 0 : 1));
    const database: FileDigest = await readDiskFile(dbFile);
    const manifest = manifestSchema.parse({ version: 1, attachmentStore: files.kind, database, local, bucket });
    const verification = verifyMetadata(manifest);
    await fs.writeFile(path.join(staging, MANIFEST_FILE), JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
    await verifyInstanceBackup(staging, verification);
    const dispose = () => removeStaging(staging);
    return { directory: staging, verification, dispose };
  } catch {
    if (directory) await removeStaging(directory);
    throw new InstanceBackupError("capture");
  } finally {
    release?.();
  }
}

async function removeStaging(directory: string) {
  try {
    await fs.rm(directory, { recursive: true, force: true });
  } catch {
    throw new InstanceBackupError("cleanup");
  }
}

/** The drill operator supplies a disposable bucket lease for exactly the requested fresh prefix. */
export type OpenRestoreBucket = (prefix: string) => Promise<{ client: S3Client; dispose(): Promise<void> }>;

export interface IsolatedInstanceRestore {
  dataDir: string;
  files: S3Settings | null;
}

async function disposeRestore(dataDir: string, bucket?: Awaited<ReturnType<OpenRestoreBucket>>) {
  try {
    await bucket?.dispose();
  } catch {
    throw new InstanceBackupError("cleanup");
  } finally {
    await removeStaging(dataDir);
  }
}

/** Stage and verify an isolated restore, then let the caller exercise the private instance before teardown. */
export async function withIsolatedInstanceRestore(
  directory: string,
  expected: InstanceBackupVerification,
  options: { scratchRoot: string; openBucket?: OpenRestoreBucket },
  drill: (restore: IsolatedInstanceRestore) => Promise<void>,
): Promise<InstanceBackupVerification> {
  try {
    const manifest = await inspectBackup(directory, expected);
    const dataDir = await fs.mkdtemp(path.join(options.scratchRoot, "nibloft-restore-"));
    let bucket: Awaited<ReturnType<OpenRestoreBucket>> | undefined;
    try {
      const dbFile = path.join(dataDir, DB_FILE);
      assertDigest(await readDiskFile(path.join(directory, DB_FILE), dbFile), manifest.database);
      const snapshot = readSnapshot(dbFile, true);
      matchSnapshot(manifest, snapshot);
      for (const entry of manifest.local) {
        assertDigest(await readDiskFile(path.join(directory, "local", entry.name), path.join(dataDir, entry.name)), entry);
      }
      if (manifest.attachmentStore === "s3") {
        if (!options.openBucket) throw new Error("A disposable restore bucket is required");
        const prefix = `instance-restore-${randomUUID()}/`;
        const lease = await options.openBucket(prefix);
        if (lease.client.settings.prefix !== prefix) throw new Error("Restore bucket namespace was not isolated");
        bucket = lease;
        const types = new Map(snapshot.attachments.map(({ id, mimeType }) => [id, mimeType]));
        for (const entry of manifest.bucket) {
          const file = path.join(directory, "bucket", entry.id);
          assertDigest(await readDiskFile(file), entry);
          const body = entry.bytes === 0 ? Buffer.alloc(0) : { file, size: entry.bytes };
          await bucket.client.put(entry.id, body, types.get(entry.id), true);
          await readBucketObject(bucket.client, entry.id, entry);
        }
      }
      await drill({ dataDir, files: bucket?.client.settings ?? null });
      return verifyMetadata(manifest);
    } finally {
      await disposeRestore(dataDir, bucket);
    }
  } catch (error) {
    if (error instanceof InstanceBackupError && error.phase === "cleanup") throw error;
    throw new InstanceBackupError("restore");
  }
}
