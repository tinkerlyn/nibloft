import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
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
import { listProperties, validateValues } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { assertFilePageDestination, insertFilePageRecord } from "./file-pages.js";
import { fileStore, holdFiles } from "./files.js";
import { HttpError, notFound } from "./http.js";
import type { FileImportOptions, SourceFile } from "./import-files.js";
import { hasPdfHeader, PDF_HEADER_WINDOW } from "./pdf.js";
import { requirePageRole } from "./permissions.js";
import { recordChanges } from "./row-changes.js";
import { beginStorageWrites, consumeStorage } from "./storage-quota.js";
import { isSurfaceArchiveName, SURFACE_ARCHIVE_SUFFIX } from "./surface-export.js";
import { assertSurfaceArchiveSize, invalidSurfaceArchive, readSurfaceArchive, type ImportedSurface } from "./surface-import.js";
import { SURFACE_ASSET_MANIFEST, SURFACE_ASSET_VERSION, surfaceAssetManifest, type SurfaceAssetEntry } from "./surface-workspace-assets.js";

const invalidManifest = () => new HttpError(400, "invalid_file_manifest", t("fileImport.error.invalidManifest"));
const invalidPdf = (where: string) => new HttpError(400, "invalid_file_pdf", t("fileImport.error.invalidPdf", { where }));
const maxMb = (bytes: number) => Math.round(bytes / 1024 / 1024);
const key = (name: string) => name.normalize("NFC").toLowerCase();
export const isWorkspaceAssetPath = (name: string) =>
  /^(?:nibloft-assets|files|fichiers|dateien|archivos|file)\/(?:[0-9a-f]{8}-|[0-9a-f-]{36}-)[^/]+$/i.test(name);
const stubPath = (name: string) => name.slice(0, -SURFACE_ARCHIVE_SUFFIX.length) + ".md";
const isSurfaceProjection = (name: string, names: ReadonlySet<string>) =>
  isSurfaceArchiveName(name) && (!isWorkspaceAssetPath(name) || names.has(key(stubPath(name))));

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

type PortableFile = ReturnType<typeof preparePdf>;
export interface SurfaceWorkspaceArchive {
  files: SourceFile[];
  surfaces: Map<string, ImportedSurface>;
  pdfs: PortableFile[];
  assets: Map<string, SurfaceAssetEntry>;
}

function preparePdf({ entry, disk }: StagedPdf) {
  return {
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
  };
}

async function parseArchive(zip: yauzl.ZipFile, members: ZipMember[], o: FileImportOptions, mixed: boolean): Promise<SurfaceWorkspaceArchive> {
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
      memberPath.split("/").length > 128 ||
      names.has(key(memberPath)) ||
      (directory ? entry.uncompressedSize !== 0 || (mode !== 0 && mode !== 0o040000) : mode !== 0 && mode !== 0o100000)
    ) {
      throw invalidManifest();
    }
    names.add(key(memberPath));
    if (!directory) {
      files.set(name, entry);
      if (mixed && isSurfaceArchiveName(name)) assertSurfaceArchiveSize(entry.uncompressedSize);
    }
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
  const manifestLimit = () => new HttpError(413, "file_manifest_too_large", t("fileImport.error.manifestTooLarge"));
  let expanded = 0;
  let records: FileInterchangeEntry[] = [];
  if (manifestMember) {
    if (manifestMember.uncompressedSize > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) throw manifestLimit();
    const chunks: Buffer[] = [];
    for await (const chunk of await memberStream(zip, manifestMember)) {
      expanded += chunk.length;
      if (expanded > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) throw manifestLimit();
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
    records = parsed.data.files;
  } else if (!mixed) throw invalidManifest();

  const pages = new Set<string>();
  const assets = new Map<string, StagedPdf>();
  for (const entry of records) {
    if (!files.has(entry.page) || !files.has(entry.path) || pages.has(key(entry.page)) || assets.has(entry.path)) throw invalidManifest();
    pages.add(key(entry.page));
    if (entry.size > limits.maxFileBytes || files.get(entry.path)!.uncompressedSize > limits.maxFileBytes) {
      throw new HttpError(413, "too_large", t("fileImport.error.uploadTooLarge", { max: maxMb(limits.maxFileBytes) }));
    }
    if (files.get(entry.path)!.uncompressedSize !== entry.size) throw invalidPdf(entry.path);
    assets.set(entry.path, { entry, disk: path.join(o.workDir, `pdf-${assets.size}`) });
  }

  // Legacy File archives only retain declared originals. A mixed archive stages its projections too.
  const projections: SourceFile[] = [];
  const surfaces = new Map<string, ImportedSurface>();
  const surfaceIds = new Set<string>();
  for (const [index, { name, entry }] of members.entries()) {
    if (name === FILE_INTERCHANGE_MANIFEST || name.endsWith("/")) continue;
    const asset = assets.get(name);
    const surface = isSurfaceProjection(name, names);
    const disk = asset?.disk ?? (mixed ? path.join(o.workDir, `portable-${index}`) : undefined);
    const hash = asset ? createHash("sha256") : undefined;
    let prefix = Buffer.alloc(0);
    let read = 0;
    try {
      await pipeline(
        await memberStream(zip, entry),
        async function* (stream: AsyncIterable<Buffer>) {
          for await (const chunk of stream) {
            expanded += chunk.length;
            read += chunk.length;
            if (expanded > limits.maxTotalBytes) throw expandedLimit();
            if (asset) {
              if (read > asset.entry.size) throw invalidPdf(name);
              if (prefix.length < PDF_HEADER_WINDOW) prefix = Buffer.concat([prefix, chunk.subarray(0, PDF_HEADER_WINDOW - prefix.length)]);
              hash!.update(chunk);
            }
            yield chunk;
          }
        },
        disk ? createWriteStream(disk, { flags: "wx", mode: 0o600 }) : new Writable({ write: (_chunk, _encoding, done) => done() }),
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw asset ? invalidPdf(name) : invalidManifest();
    }
    if (asset && (read !== asset.entry.size || !hasPdfHeader(prefix) || hash!.digest("hex") !== asset.entry.sha256)) {
      throw invalidPdf(name);
    }
    if (!disk || asset) continue;
    if (surface) {
      const stub = stubPath(name);
      if (!files.has(stub) || pages.has(key(stub))) throw invalidSurfaceArchive();
      // Allow packed ink archives larger than the per-attachment limit, within the expanded import and surface limits.
      const archive = readSurfaceArchive(readFileSync(disk));
      if (surfaceIds.has(archive.pageId)) throw invalidSurfaceArchive();
      surfaceIds.add(archive.pageId);
      surfaces.set(stub, archive);
    } else projections.push({ path: name, disk, size: read });
  }
  const byPath = new Map(projections.map((file) => [file.path, file]));
  const assetManifest = byPath.get(SURFACE_ASSET_MANIFEST);
  const ordinaryAssets = new Map<string, SurfaceAssetEntry>();
  if (mixed && assetManifest) {
    if (assetManifest.size > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) throw manifestLimit();
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(assetManifest.disk)));
    } catch {
      throw invalidManifest();
    }
    if (raw && typeof raw === "object" && "version" in raw && Number.isInteger(raw.version) && raw.version !== SURFACE_ASSET_VERSION) {
      throw new HttpError(400, "unsupported_asset_manifest", t("fileImport.error.unsupportedManifest"));
    }
    const manifest = surfaceAssetManifest.safeParse(raw);
    if (!manifest.success || manifest.data.assets.length > limits.maxEntries) throw invalidManifest();
    for (const entry of manifest.data.assets) {
      const file = byPath.get(entry.path);
      if (
        !file ||
        file.size !== entry.size ||
        ordinaryAssets.has(entry.path) ||
        !byPath.has(entry.page) ||
        pages.has(key(entry.page)) ||
        surfaces.has(entry.page)
      )
        throw invalidManifest();
      if (file.size > limits.maxFileBytes) {
        throw new HttpError(413, "too_large", t("fileImport.error.uploadTooLarge", { max: maxMb(limits.maxFileBytes) }));
      }
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file.disk)) hash.update(chunk);
      if (hash.digest("hex") !== entry.sha256) throw invalidManifest();
      ordinaryAssets.set(entry.path, entry);
    }
    byPath.delete(SURFACE_ASSET_MANIFEST);
  }
  return { files: [...byPath.values()], surfaces, pdfs: [...assets.values()].map(preparePdf), assets: ordinaryAssets };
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

const fileCellKey = ({ name, type }: Pick<DatabaseProperty, "name" | "type">) => JSON.stringify([name, type]);

function mapFileCell(db: DbLike, cell: PortableCell, property: DatabaseProperty | null | undefined) {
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

export function portableFileCellTargets(properties: readonly DatabaseProperty[]) {
  const targets = new Map<string, DatabaseProperty | null>();
  for (const property of properties) {
    const key = fileCellKey(property);
    targets.set(key, targets.has(key) ? null : property);
  }
  return targets;
}

export function portableFileValues(
  db: DbLike,
  entry: FileInterchangeEntry,
  targets: ReturnType<typeof portableFileCellTargets>,
  unmapped: (detail: NotionImportDetail) => void,
) {
  const values: Record<string, CellValue> = {};
  const cells = entry.props ?? [];
  const counts = new Map<string, number>();
  for (const cell of cells) {
    const key = fileCellKey(cell);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const cell of cells) {
    const key = fileCellKey(cell);
    const mapped = counts.get(key) === 1 ? mapFileCell(db, cell, targets.get(key)) : null;
    if (mapped) Object.assign(values, mapped);
    else unmapped({ where: entry.page, item: cell.name });
  }
  return values;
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

/** Recognize typed ZIPs before the legacy importer can treat their members as loose files. */
export async function importFileInterchange(
  o: FileImportOptions,
  note: (what: string, detail?: NotionImportDetail) => void,
): Promise<boolean | SurfaceWorkspaceArchive> {
  for (const upload of o.uploads) {
    if (!/\.zip$/i.test(upload.name)) continue;
    const archive = await readDirectory(upload.disk, o.limits.maxEntries).catch((error) => {
      if (error instanceof HttpError) throw error;
      return null;
    });
    if (!archive) continue;
    const { zip, members } = archive;
    let parsed: SurfaceWorkspaceArchive;
    let mixed: boolean;
    try {
      const names = new Set(members.map(({ name }) => key(name)));
      const rootManifest = (manifest: string) => {
        const found = members.some(({ name }) => key(name.replace(/^(\.\/)+/, "")) === manifest);
        if (found && !members.some(({ name }) => name === manifest)) throw invalidManifest();
        return found;
      };
      const hasFileManifest = rootManifest(FILE_INTERCHANGE_MANIFEST);
      const hasAssetManifest = rootManifest(SURFACE_ASSET_MANIFEST);
      mixed = hasAssetManifest || members.some(({ name }) => isSurfaceProjection(name, names));
      if (!hasFileManifest && !mixed) continue;
      if (o.uploads.length !== 1) throw new HttpError(400, "file_manifest_batch", t("fileImport.error.manifestBatch"));
      if (!mixed) destination(o);
      try {
        parsed = await parseArchive(zip, members, o, mixed);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw invalidManifest();
      }
    } finally {
      zip.close();
    }

    if (mixed) return parsed;
    const store = o.store ?? fileStore(o.dataDir);
    const inputs = parsed.pdfs;
    const ids = inputs.map(({ attachment }) => attachment.id);
    const unmapped: NotionImportDetail[] = [];
    Object.assign(o.job, { phase: "pages", total: inputs.length, done: 0 });
    const kind = await holdFiles(ids, async () => {
      const { workspaceId } = destination(o);
      const reservation = beginStorageWrites(
        o.db,
        { workspaceId, accountId: o.userId },
        inputs.map(({ attachment }) => ({ id: attachment.id, bytes: attachment.size })),
      );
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
        return recordChanges(
          o.db,
          o.change,
          () => {
            const tx = o.db;
            (o.authorizePortable ?? o.authorize)?.(tx);
            const target = destination(o, tx);
            const properties = portableFileCellTargets(target.kind === "row" ? listProperties(tx, target.parentId!) : []);
            for (const { id, entry, attachment } of inputs) {
              const values = portableFileValues(tx, entry, properties, (detail) => unmapped.push(detail));
              insertFilePageRecord(tx, { ...target, id, title: entry.title, attachment, props: values });
              consumeStorage(tx, { id: attachment.id, workspaceId: target.workspaceId, bytes: attachment.size });
            }
            return target.kind;
          },
          { immediate: true },
        );
      } catch (error) {
        await Promise.allSettled(attempted.map((id) => store.remove(id)));
        throw error;
      } finally {
        reservation.close();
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
