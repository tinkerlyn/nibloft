import { createHash } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { S3Client } from "./s3.js";

export const localDirectories = ["avatars", "icons", "branding", "plugins", "plugin-data"];
export const localRoots = [...localDirectories, "vapid.json"];

export const safePath = (name: string) => name.split("/").every((part) => part && part !== "." && part !== ".." && !/[\\:\x00-\x1f]/.test(part));

export interface FileDigest {
  bytes: number;
  sha256: string;
}

export type Inventory = Map<string, BigIntStats>;

export function requireDirectoryIfPresent(dir: string) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error("Unexpected filesystem entry");
}

/** Synchronous metadata walk. The live walk runs in the same turn that pins the SQLite read view. */
export function inventory(root: string, names?: string[]): Inventory {
  const files: Inventory = new Map();
  function visit(name: string) {
    if (!safePath(name)) throw new Error("Invalid file path");
    if (names && path.basename(name).endsWith(".part")) return;
    const stat = fs.lstatSync(path.join(root, name), { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isFile()) files.set(name, stat);
    else if (stat.isDirectory()) for (const child of fs.readdirSync(path.join(root, name))) visit(`${name}/${child}`);
    else throw new Error("Unexpected filesystem entry");
  }
  for (const name of names ?? fs.readdirSync(root)) visit(name);
  return files;
}

const sameFile = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

export function assertDigest(actual: FileDigest, expected: { bytes: number; sha256: string | null }) {
  if (actual.bytes !== expected.bytes || (expected.sha256 !== null && actual.sha256 !== expected.sha256)) {
    throw new Error("File failed byte verification");
  }
}

async function consume(stream: Readable, bytes: number, destination?: string): Promise<FileDigest> {
  const hash = createHash("sha256");
  let seen = 0;
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > bytes) return done(new Error("File exceeded expected size"));
      hash.update(chunk);
      done(null, chunk);
    },
  });
  const sink = destination ? fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }) : new Writable({ write: (_chunk, _encoding, done) => done() });
  await pipeline(stream, measure, sink);
  if (seen !== bytes) throw new Error("File did not reach expected size");
  return { bytes: seen, sha256: hash.digest("hex") };
}

export async function readDiskFile(source: string, destination?: string, observed?: BigIntStats): Promise<FileDigest> {
  if (destination) await fs.promises.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  const file = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const initial = await file.stat({ bigint: true });
    const bytes = Number(initial.size);
    if (!initial.isFile() || !Number.isSafeInteger(bytes) || (observed && !sameFile(observed, initial))) throw new Error("File changed before copying");
    const result = await consume(file.createReadStream({ autoClose: false }), bytes, destination);
    if (!sameFile(initial, await file.stat({ bigint: true }))) throw new Error("File changed during copying");
    return result;
  } finally {
    await file.close();
  }
}

export async function readBucketObject(
  bucket: S3Client,
  id: string,
  expected: { bytes: number; sha256: string | null },
  destination?: string,
): Promise<FileDigest & { versionId: string | null }> {
  const head = await bucket.headObject(id);
  if (head?.get("content-length") !== String(expected.bytes)) throw new Error("Missing or incorrectly sized bucket attachment");
  const versionId = head.get("x-amz-version-id");
  const etag = head.get("etag");
  if (!(versionId && versionId !== "null") && !etag && !expected.sha256) throw new Error("Bucket attachment cannot be pinned");
  const response = await bucket.getObserved(id, versionId, etag);
  if (
    !response?.body ||
    response.status !== 200 ||
    response.headers.get("content-length") !== String(expected.bytes) ||
    response.headers.get("x-amz-version-id") !== versionId ||
    response.headers.get("etag") !== etag
  ) {
    await response?.body?.cancel();
    throw new Error("Bucket attachment changed before copying");
  }
  // Response.body yields bytes from the provider. The SQLite hash is authoritative when one was recorded.
  const digest = await consume(Readable.fromWeb(response.body as never), expected.bytes, destination);
  assertDigest(digest, expected);
  return { ...digest, versionId };
}
