import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Transform, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import yazl from "yazl";
import { safePath, type FileDigest } from "../instance-backup-files.js";

const maxEntries = 100_000;
const invalidArchive = () => new Error("Invalid backup destination archive");

export async function receiveArchive(stream: Readable, limit: number, file?: string): Promise<FileDigest> {
  const hash = createHash("sha256");
  let bytes = 0;
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > limit) return done(invalidArchive());
      hash.update(chunk);
      done(null, chunk);
    },
  });
  const sink = file ? createWriteStream(file, { flags: "wx", mode: 0o600 }) : new Writable({ write: (_chunk, _encoding, done) => done() });
  await pipeline(stream, measure, sink);
  return { bytes, sha256: hash.digest("hex") };
}

function safeArchivePath(name: string) {
  return (
    safePath(name) &&
    (process.platform !== "win32" ||
      name.split("/").every((part) => !/[ .]$|[<>"|?*]/.test(part) && !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/i.test(part)))
  );
}

export async function packBackupArchive(directory: string, file: string, limit: number): Promise<FileDigest> {
  const members: { name: string; size: number | null }[] = [];
  let bytes = 0;
  async function add(parent: string) {
    for (const localName of (await fs.readdir(path.join(directory, parent))).sort()) {
      const name = parent ? `${parent}/${localName}` : localName;
      if (members.length >= maxEntries || !safeArchivePath(name)) throw invalidArchive();
      const stat = await fs.lstat(path.join(directory, name));
      if (stat.isDirectory()) {
        members.push({ name, size: null });
        await add(name);
      } else {
        bytes += stat.size;
        if (!stat.isFile() || bytes > limit) throw invalidArchive();
        members.push({ name, size: stat.size });
      }
    }
  }
  await add("");

  const zip = new yazl.ZipFile();
  const output = zip.outputStream as Readable;
  let active: Readable | undefined;
  output.once("close", () => active?.destroy());
  zip.on("error", (error) => output.destroy(error));
  const writing = receiveArchive(output, limit, file);
  try {
    for (const { name, size } of members) {
      if (size === null) zip.addEmptyDirectory(name, { mode: 0o40700 });
      else
        zip.addReadStreamLazy(name, { compress: false, size, mode: 0o100600 }, (open) => {
          void fs
            .open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW)
            .then(async (handle) => {
              if (output.destroyed) {
                await handle.close();
                return;
              }
              active = handle.createReadStream();
              active.once("error", (error) => output.destroy(error));
              open(null, active);
            })
            .catch((error: Error) => output.destroy(error));
        });
    }
    zip.end();
  } catch (error) {
    output.destroy(error as Error);
  }
  return writing;
}

export async function unpackBackupArchive(file: string, directory: string, limit: number) {
  const zip = await yauzl.openPromise(file, { lazyEntries: true, strictFileNames: true });
  let bytes = 0;
  try {
    if (zip.entryCount > maxEntries) throw invalidArchive();
    for await (const entry of zip.eachEntry()) {
      const folder = entry.fileName.endsWith("/");
      const name = folder ? entry.fileName.slice(0, -1) : entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      bytes += entry.uncompressedSize;
      if (
        !safeArchivePath(name) ||
        entry.isEncrypted() ||
        entry.compressionMethod !== 0 ||
        entry.compressedSize !== entry.uncompressedSize ||
        (folder && entry.uncompressedSize !== 0) ||
        mode !== (folder ? 0o040000 : 0o100000) ||
        bytes > limit
      ) {
        throw invalidArchive();
      }
      const target = path.join(directory, name);
      if (folder) await fs.mkdir(target, { mode: 0o700 });
      else await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(target, { flags: "wx", mode: 0o600 }));
    }
  } finally {
    zip.close();
  }
}
