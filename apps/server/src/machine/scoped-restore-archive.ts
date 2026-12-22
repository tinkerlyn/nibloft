import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { FILE_INTERCHANGE_MANIFEST, FILE_INTERCHANGE_MAX_MANIFEST_BYTES, fileInterchangeManifest, isInterchangePath } from "@nibloft/shared";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { z } from "zod";
import type { ImportLimits } from "../import-files.js";
import { assertDigest, readDiskFile, type FileDigest } from "../instance-backup-files.js";
import { splitFrontMatter } from "../markdown-in.js";
import {
  isPortableScopedArchive,
  maxScopedManifestBytes,
  scopedArchiveFormat,
  scopedArchiveNamePattern,
  scopedBackupManifestSchema,
  scopedManifestName,
  type ScopedBackupArchive,
} from "../scoped-backup-format.js";
import { maxScopedProjectionBytes } from "../scoped-backup-interchange.js";
import { verifyScopedBackup } from "../scoped-backup.js";
import { SURFACE_ARCHIVE_SUFFIX } from "../surface-export.js";
import { readSurfaceArchive, type ImportedSurface } from "../surface-import.js";
import { SURFACE_ASSET_MANIFEST, surfaceAssetManifest } from "../surface-workspace-assets.js";
import type { ScopedBackupDrillInput } from "./backup-destination-binding.js";

const uuid = z.uuid();
const originalId = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:-|\.pdf$)/;
const pathKey = (name: string) => name.normalize("NFC").toLowerCase();

type Original = FileDigest & { id: string; owner: string; filename: string; mimeType?: string; primary?: boolean };
export type ProjectedPage = {
  member: string;
  title?: string;
  sourceId?: string;
  markdown?: string;
  csv?: string;
  database?: z.infer<typeof databaseProjection>;
  surface?: ImportedSurface;
  pdf?: Original;
};
export type RestoreProjection = { pages: Map<string, ProjectedPage>; originals: Map<string, Original> };

const databaseProjection = z.strictObject({
  database: z.strictObject({ id: uuid, title: z.string() }),
  properties: z.array(z.strictObject({ name: z.string(), type: z.string() })),
  rows: z.array(z.strictObject({ id: uuid, values: z.record(z.string(), z.unknown()) })),
});

function invalid(): never {
  throw new Error("Invalid scoped restore archive");
}

/** Snapshot the readback so the importer only opens members whose exact bytes were verified in private staging. */
export async function stageRestoreArchive(input: ScopedBackupDrillInput, observed: string, staging: string, maxBackupBytes: number) {
  const { scope, verification, assertAuthorized } = input;
  const names = await fs.readdir(observed);
  if (names.length !== verification.archiveCount + 1 || !names.includes(scopedManifestName)) invalid();
  assertAuthorized();
  const manifestSource = path.join(observed, scopedManifestName);
  const manifestDisk = path.join(staging, scopedManifestName);
  const manifestStat = await fs.lstat(manifestSource, { bigint: true });
  if (!manifestStat.isFile() || manifestStat.size > maxScopedManifestBytes || Number(manifestStat.size) !== verification.manifestBytes) invalid();
  assertDigest(await readDiskFile(manifestSource, manifestDisk, manifestStat), { bytes: verification.manifestBytes, sha256: verification.manifestSha256 });
  const manifest = scopedBackupManifestSchema.parse(JSON.parse(utf8(await fs.readFile(manifestDisk))));
  if (manifest.scope.kind !== scope.kind || manifest.scope.id !== scope.id) invalid();
  let total = verification.manifestBytes;
  if (total > maxBackupBytes) invalid();
  for (const name of names) {
    if (name === scopedManifestName) continue;
    assertAuthorized();
    if (!scopedArchiveNamePattern.test(name)) invalid();
    const source = path.join(observed, name);
    const stat = await fs.lstat(source, { bigint: true });
    total += Number(stat.size);
    if (!stat.isFile() || total > maxBackupBytes) invalid();
    await readDiskFile(source, path.join(staging, name), stat);
  }
  assertAuthorized();
  await verifyScopedBackup(staging, scope, verification);
  assertAuthorized();
  return manifest;
}

const utf8 = (value: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(value);

async function zipMember(zip: ZipFile, entry: Entry, authorize: () => void, limit: number, asText: boolean) {
  if (entry.uncompressedSize > limit) invalid();
  const hash = createHash("sha256");
  const buffered: Buffer[] = [];
  let bytes = 0;
  let nextCheck = 8 * 1024 * 1024;
  const stream = await zip.openReadStreamPromise(entry);
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > entry.uncompressedSize) invalid();
    hash.update(chunk);
    if (asText) buffered.push(chunk);
    if (bytes >= nextCheck) {
      authorize();
      nextCheck = bytes + 8 * 1024 * 1024;
    }
  }
  authorize();
  if (bytes !== entry.uncompressedSize) invalid();
  return { bytes, sha256: hash.digest("hex"), data: asText ? Buffer.concat(buffered, bytes) : undefined };
}

/** Read only the ZIP vocabulary emitted by scoped capture. Member names remain archive keys. */
export async function readRestoreProjection(
  disk: string,
  archive: ScopedBackupArchive,
  limits: ImportLimits,
  authorize: () => void,
): Promise<RestoreProjection> {
  const portable = isPortableScopedArchive(archive.format);
  const zip = await yauzl.openPromise(disk, { strictFileNames: true, lazyEntries: true });
  const projection = new Map<string, Buffer>();
  const assets = new Map<string, FileDigest>();
  try {
    const used = new Set<string>();
    let expanded = 0;
    let projected = 0;
    if (zip.entryCount > limits.maxEntries) invalid();
    for await (const entry of zip.eachEntry()) {
      authorize();
      const name = entry.fileName;
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      expanded += entry.uncompressedSize;
      if (
        !isInterchangePath(name) ||
        name.split("/").length > 128 ||
        used.has(pathKey(name)) ||
        entry.isEncrypted() ||
        (mode !== 0 && mode !== 0o100000) ||
        ![0, 8].includes(entry.compressionMethod) ||
        expanded > limits.maxTotalBytes
      )
        invalid();
      used.add(pathKey(name));
      // Capture stores original bytes and deflates the generated projections.
      const isAsset = entry.compressionMethod === 0 && originalId.test(path.posix.basename(name));
      if (!isAsset && !/\.(?:md|csv|json)$/.test(name)) invalid();
      const largeProjection = name.endsWith(SURFACE_ARCHIVE_SUFFIX) && archive.format === "surface";
      const limit = isAsset ? limits.maxFileBytes : largeProjection ? maxScopedProjectionBytes : FILE_INTERCHANGE_MAX_MANIFEST_BYTES;
      if (!isAsset) projected += entry.uncompressedSize;
      if (projected > maxScopedProjectionBytes + FILE_INTERCHANGE_MAX_MANIFEST_BYTES) invalid();
      const { data, ...digest } = await zipMember(zip, entry, authorize, limit, !isAsset);
      if (data) projection.set(name, data);
      else assets.set(name, digest);
    }
    for (const name of used) {
      for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent)) if (used.has(parent)) invalid();
    }
  } finally {
    zip.close();
  }

  const json = (value: Buffer) => JSON.parse(utf8(value)) as unknown;
  const originals = new Map<string, Original>();
  function original(member: string, owner: string, filename: string, expected?: FileDigest, mimeType?: string, primary?: boolean) {
    const digest = assets.get(member);
    const id = originalId.exec(path.posix.basename(member))?.[1];
    if (!digest || !id || originals.has(member)) invalid();
    if (expected) assertDigest(digest, expected);
    const file = { ...digest, id, owner, filename, mimeType, primary };
    originals.set(member, file);
    return file;
  }

  const pages = new Map<string, ProjectedPage>();
  const fileManifest = projection.get(FILE_INTERCHANGE_MANIFEST);
  const assetManifest = projection.get(SURFACE_ASSET_MANIFEST);
  if (archive.format === "markdown" && (fileManifest || assetManifest)) invalid();
  if (archive.format === "file" && (!fileManifest || assetManifest)) invalid();
  if (archive.format === "mixed" && (!fileManifest || !assetManifest)) invalid();
  const pdfs = new Map<string, Original>();
  const fileTitles = new Map<string, string>();
  for (const entry of fileManifest ? fileInterchangeManifest.parse(json(fileManifest)).files : []) {
    if (pdfs.has(entry.page) || !/^nibloft-files\/[^/]+\.pdf$/.test(entry.path) || entry.props) invalid();
    pdfs.set(
      entry.page,
      original(
        entry.path,
        entry.page,
        entry.filename.replace(/[\\/\u0000-\u001f]/g, "_"),
        { bytes: entry.size, sha256: entry.sha256 },
        "application/pdf",
        true,
      ),
    );
    fileTitles.set(entry.page, entry.title);
  }
  for (const entry of assetManifest ? surfaceAssetManifest.parse(json(assetManifest)).assets : []) {
    original(entry.path, entry.page, entry.filename, { bytes: entry.size, sha256: entry.sha256 }, entry.mimeType);
  }
  for (const [member, contents] of projection) {
    if (member === FILE_INTERCHANGE_MANIFEST || member === SURFACE_ASSET_MANIFEST) continue;
    authorize();
    const stem = member.slice(0, -path.posix.extname(member).length);
    if (member.endsWith(".csv") && archive.format !== "file") {
      const data = projection.get(`${stem}.json`);
      if (portable !== !!data) invalid();
      const database = data ? databaseProjection.parse(json(data)) : undefined;
      pages.set(member, { member, csv: utf8(contents), database, title: database?.database.title, sourceId: database?.database.id });
    } else if (member.endsWith(".md")) {
      const { data, body } = splitFrontMatter(utf8(contents));
      const sourceId = uuid.parse(data.nibloft_id);
      const surfaceData = projection.get(stem + SURFACE_ARCHIVE_SUFFIX);
      const surface = surfaceData ? readSurfaceArchive(surfaceData) : undefined;
      const pdf = pdfs.get(member);
      const title = data.title === undefined ? undefined : z.string().parse(data.title);
      const pageType = surface?.pageType ?? (pdf ? "file" : undefined);
      if (data.pageType !== pageType || (archive.format === "file" && !pdf) || (surface && (archive.format !== "surface" || surface.pageId !== sourceId)))
        invalid();
      const pdfTitle = pageType === "file" ? fileTitles.get(member) : undefined;
      pages.set(member, { member, sourceId, title: surface?.title ?? pdfTitle ?? title, surface, pdf, markdown: pageType ? undefined : body });
    } else if (member.endsWith(SURFACE_ARCHIVE_SUFFIX)) {
      if (archive.format !== "surface" || !projection.has(member.slice(0, -SURFACE_ARCHIVE_SUFFIX.length) + ".md")) invalid();
    } else if (!portable || !member.endsWith(".json") || !projection.has(stem + ".csv")) invalid();
  }
  if (archive.format === "markdown") {
    for (const name of assets.keys()) {
      const stem = path.posix.dirname(name);
      const owner = pages.has(stem + ".md") ? stem + ".md" : stem + ".csv";
      original(name, owner, path.posix.basename(name).slice(0, 255));
    }
  }
  const projectedPages = [...pages.values()];
  const projectedFormat = scopedArchiveFormat(
    projectedPages.some(({ surface }) => surface),
    projectedPages.some(({ pdf }) => pdf),
    projectedPages.some(({ pdf, surface }) => !pdf && !surface),
  );
  if (
    pages.size !== archive.pages ||
    originals.size !== archive.attachments ||
    originals.size !== assets.size ||
    projectedFormat !== archive.format ||
    [...originals.values()].some(({ owner }) => !pages.has(owner))
  )
    invalid();
  return { pages, originals };
}
