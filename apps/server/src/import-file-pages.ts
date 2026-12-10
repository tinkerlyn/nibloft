import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  FILE_INTERCHANGE_MANIFEST,
  FILE_INTERCHANGE_MAX_MANIFEST_BYTES,
  FILE_INTERCHANGE_VERSION,
  fileInterchangeManifest,
  isInterchangePath,
  t,
  type CellValue,
  type DatabaseProperty,
  type FileInterchangeEntry,
  type NotionImportDetail,
} from "@nibloft/shared";
import yauzl from "yauzl";
import { assignUniqueIds, listProperties, validateValues } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { assertFilePageDestination, insertFilePageRecord } from "./file-pages.js";
import { fileStore, holdFiles } from "./files.js";
import { HttpError, notFound } from "./http.js";
import type { FileImportOptions } from "./import-files.js";
import { hasPdfHeader, PDF_HEADER_WINDOW } from "./pdf.js";
import { requirePageRole } from "./permissions.js";
import { isSurfaceArchiveName, unsupportedSurfaceImport } from "./surface-export.js";

const invalidManifest = () => new HttpError(400, "invalid_file_manifest", t("fileImport.error.invalidManifest"));
const invalidPdf = (where: string) => new HttpError(400, "invalid_file_pdf", t("fileImport.error.invalidPdf", { where }));
const maxMb = (bytes: number) => Math.round(bytes / 1024 / 1024);
const key = (name: string) => name.normalize("NFC").toLowerCase();

interface ZipMember {
  name: string;
  entry: yauzl.Entry;
}

function readDirectory(disk: string, maxEntries: number): Promise<{ zip: yauzl.ZipFile; members: ZipMember[] }> {
  return new Promise((resolve, reject) => {
    yauzl.open(disk, { lazyEntries: true, decodeStrings: false, autoClose: false, validateEntrySizes: true }, (error, zip) => {
      if (!zip || error) return reject(error);
      if (zip.entryCount > maxEntries) {
        zip.close();
        return reject(new HttpError(413, "too_many_files", t("fileImport.error.tooManyFiles", { max: maxEntries })));
      }
      const members: ZipMember[] = [];
      zip.on("error", (e) => {
        zip.close();
        reject(e);
      });
      zip.on("end", () => resolve({ zip, members }));
      zip.on("entry", (entry: yauzl.Entry) => {
        const name = (entry.fileName as unknown as Buffer).toString((entry.generalPurposeBitFlag & 0x800) !== 0 ? "utf8" : "latin1");
        members.push({ name, entry });
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

function memberStream(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => (error || !stream ? reject(error ?? invalidManifest()) : resolve(stream as Readable)));
  });
}

interface StagedPdf {
  entry: FileInterchangeEntry;
  disk: string;
}

async function parseArchive(zip: yauzl.ZipFile, members: ZipMember[], o: FileImportOptions): Promise<StagedPdf[]> {
  const { limits } = o;
  const expandedLimit = () => new HttpError(413, "too_large", t("fileImport.error.tooLarge", { max: maxMb(limits.maxTotalBytes) }));
  const files = new Map<string, yauzl.Entry>();
  const names = new Set<string>();
  let total = 0;
  for (const { name, entry } of members) {
    const directory = name.endsWith("/");
    const memberPath = directory ? name.slice(0, -1) : name;
    const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
    if (
      !isInterchangePath(memberPath) ||
      names.has(key(memberPath)) ||
      (directory ? entry.uncompressedSize !== 0 || (mode !== 0 && mode !== 0o040000) : mode !== 0 && mode !== 0o100000)
    ) {
      throw invalidManifest();
    }
    names.add(key(memberPath));
    if (!directory) files.set(name, entry);
    total += entry.uncompressedSize;
    if (total > limits.maxTotalBytes) throw expandedLimit();
  }
  // An entry cannot be both an ordinary file and a directory implied by another member's path.
  const fileNames = new Set([...files.keys()].map(key));
  for (const name of names) {
    for (let slash = name.lastIndexOf("/"); slash !== -1; slash = name.lastIndexOf("/", slash - 1)) {
      if (fileNames.has(name.slice(0, slash))) throw invalidManifest();
    }
  }

  const manifestMember = files.get(FILE_INTERCHANGE_MANIFEST);
  if (!manifestMember) throw invalidManifest();
  const manifestLimit = () => new HttpError(413, "file_manifest_too_large", t("fileImport.error.manifestTooLarge"));
  if (manifestMember.uncompressedSize > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) throw manifestLimit();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of await memberStream(zip, manifestMember)) {
    size += chunk.length;
    if (size > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) throw manifestLimit();
    chunks.push(chunk as Buffer);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw invalidManifest();
  }
  if (raw && typeof raw === "object" && "version" in raw && Number.isInteger(raw.version) && raw.version !== FILE_INTERCHANGE_VERSION) {
    throw new HttpError(400, "unsupported_file_manifest", t("fileImport.error.unsupportedManifest"));
  }
  const parsed = fileInterchangeManifest.safeParse(raw);
  if (!parsed.success || parsed.data.files.length > limits.maxEntries) throw invalidManifest();

  const pages = new Set<string>();
  const assets = new Map<string, StagedPdf>();
  for (const entry of parsed.data.files) {
    if (!files.has(entry.page) || !files.has(entry.path) || pages.has(key(entry.page)) || assets.has(entry.path)) throw invalidManifest();
    pages.add(key(entry.page));
    if (entry.size > limits.maxFileBytes || files.get(entry.path)!.uncompressedSize > limits.maxFileBytes) {
      throw new HttpError(413, "too_large", t("fileImport.error.uploadTooLarge", { max: maxMb(limits.maxFileBytes) }));
    }
    if (files.get(entry.path)!.uncompressedSize !== entry.size) throw invalidPdf(entry.path);
    assets.set(entry.path, { entry, disk: path.join(o.workDir, `pdf-${assets.size}`) });
  }

  // Verify expanded sizes even for the other projections; only the declared originals are retained.
  let expanded = size;
  for (const { name, entry } of members) {
    if (name === FILE_INTERCHANGE_MANIFEST) continue;
    const asset = assets.get(name);
    const hash = createHash("sha256");
    let prefix = Buffer.alloc(0);
    let read = 0;
    try {
      await pipeline(
        await memberStream(zip, entry),
        async function* (stream: AsyncIterable<Buffer>) {
          for await (const chunk of stream) {
            expanded += chunk.length;
            if (expanded > limits.maxTotalBytes) throw expandedLimit();
            if (asset) {
              read += chunk.length;
              if (read > asset.entry.size) throw invalidPdf(name);
              if (prefix.length < PDF_HEADER_WINDOW) prefix = Buffer.concat([prefix, chunk.subarray(0, PDF_HEADER_WINDOW - prefix.length)]);
              hash.update(chunk);
            }
            yield chunk;
          }
        },
        asset ? createWriteStream(asset.disk, { flags: "wx" }) : new Writable({ write: (_chunk, _encoding, done) => done() }),
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw asset ? invalidPdf(name) : invalidManifest();
    }
    if (asset && (read !== asset.entry.size || !hasPdfHeader(prefix) || hash.digest("hex") !== asset.entry.sha256)) {
      throw invalidPdf(name);
    }
  }
  return [...assets.values()];
}

type PortableCell = NonNullable<FileInterchangeEntry["props"]>[number];

function optionValue(property: DatabaseProperty, label: unknown) {
  const options = property.config.options?.filter((option) => option.name === label);
  return options?.length === 1 ? options[0]!.id : undefined;
}

function mappedValue(property: DatabaseProperty, value: unknown) {
  if (value === undefined || ["relation", "person", "file", "plugin", "title"].includes(property.type)) return undefined;
  if (property.type === "select" || property.type === "status") return optionValue(property, value);
  if (property.type === "multi_select") {
    if (!Array.isArray(value)) return undefined;
    const ids = value.map((label) => optionValue(property, label));
    return ids.includes(undefined) ? undefined : ids;
  }
  return value;
}

const cellKey = ({ name, type }: Pick<DatabaseProperty, "name" | "type">) => JSON.stringify([name, type]);

function mapCell(db: DbLike, cell: PortableCell, property: DatabaseProperty | null | undefined) {
  if (!property) return null;
  const value = mappedValue(property, cell.value);
  if (value === undefined) return null;
  try {
    return validateValues(db, [property], null, { [property.id]: value }).values;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 400) return null;
    throw error;
  }
}

function destination(o: FileImportOptions, db: DbLike = o.db) {
  const parent = o.parentId ? requirePageRole(db, o.userId, o.parentId, "editor").page : null;
  if (parent && parent.kind !== "page" && parent.kind !== "database") throw notFound();
  const target = {
    workspaceId: o.workspaceId,
    parentId: o.parentId,
    kind: parent?.kind === "database" ? ("row" as const) : ("page" as const),
    userId: o.userId,
  };
  assertFilePageDestination(db, target);
  return target;
}

/** An interchange archive is an explicit File import; without its root manifest the legacy importer takes over. */
export async function importFileInterchange(o: FileImportOptions, note: (what: string, detail?: NotionImportDetail) => void): Promise<boolean> {
  for (const upload of o.uploads) {
    if (!/\.zip$/i.test(upload.name)) continue;
    const archive = await readDirectory(upload.disk, o.limits.maxEntries).catch((error) => {
      if (error instanceof HttpError) throw error;
      return null;
    });
    if (!archive) continue;
    const { zip, members } = archive;
    let staged: StagedPdf[];
    try {
      if (members.some(({ name }) => isSurfaceArchiveName(name))) throw unsupportedSurfaceImport();
      const hasManifest = members.some(({ name }) => key(name.replace(/^(\.\/)+/, "")) === FILE_INTERCHANGE_MANIFEST);
      if (!hasManifest) continue;
      if (o.uploads.length !== 1) throw new HttpError(400, "file_manifest_batch", t("fileImport.error.manifestBatch"));
      destination(o);
      try {
        staged = await parseArchive(zip, members, o);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw invalidManifest();
      }
    } finally {
      zip.close();
    }

    const store = fileStore(o.dataDir);
    const inputs = staged.map(({ entry, disk }) => ({
      entry,
      disk,
      id: randomUUID(),
      attachment: {
        id: randomUUID(),
        filename: entry.filename.replace(/[\\/\u0000-\u001f]/g, "_"),
        mimeType: "application/pdf" as const,
        size: entry.size,
        sha256: entry.sha256,
      },
    }));
    const ids = inputs.map(({ attachment }) => attachment.id);
    const unmapped: NotionImportDetail[] = [];
    Object.assign(o.job, { phase: "pages", total: inputs.length, done: 0 });
    const kind = await holdFiles(ids, async () => {
      const attempted: string[] = [];
      try {
        for (const input of inputs) {
          attempted.push(input.attachment.id);
          try {
            const size = await store.putFile(input.attachment.id, input.disk, input.attachment.mimeType);
            if (size !== input.attachment.size || (await store.size(input.attachment.id)) !== size) throw invalidPdf(input.entry.path);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(500, "file_import_storage", t("fileImport.error.storage"));
          }
        }
        // Recheck the live target and flag, then publish the whole batch and its row values in one transaction.
        return o.db.transaction(
          (tx) => {
            o.authorize?.(tx);
            const target = destination(o, tx);
            const properties = new Map<string, DatabaseProperty | null>();
            if (target.kind === "row") {
              for (const property of listProperties(tx, target.parentId!)) {
                const key = cellKey(property);
                properties.set(key, properties.has(key) ? null : property);
              }
            }
            for (const { id, entry, attachment } of inputs) {
              const values: Record<string, CellValue> = {};
              const cells = entry.props ?? [];
              const counts = new Map<string, number>();
              for (const cell of cells) {
                const key = cellKey(cell);
                counts.set(key, (counts.get(key) ?? 0) + 1);
              }
              for (const cell of cells) {
                const key = cellKey(cell);
                const mapped = counts.get(key) === 1 ? mapCell(tx, cell, properties.get(key)) : null;
                if (mapped) Object.assign(values, mapped);
                else unmapped.push({ where: entry.page, item: cell.name });
              }
              insertFilePageRecord(tx, { ...target, id, title: entry.title, attachment, props: values });
            }
            if (target.kind === "row") assignUniqueIds(tx, target.parentId!);
            return target.kind;
          },
          o.authorize ? { behavior: "immediate" } : undefined,
        );
      } catch (error) {
        await Promise.allSettled(attempted.map((id) => store.remove(id)));
        throw error;
      }
    });
    for (const detail of unmapped) note("unmappedFileCell", detail);
    o.job.created.push(...inputs.map(({ id }) => id));
    o.job.report[kind === "row" ? "rows" : "pages"] += inputs.length;
    o.job.report.files += inputs.length;
    o.job.done = inputs.length;
    return true;
  }
  return false;
}
