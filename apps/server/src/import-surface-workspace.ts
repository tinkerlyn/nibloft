import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { t, type CellValue, type NotionImportDetail } from "@nibloft/shared";
import { z } from "zod";
import { writeInitialContent, type ProseMirrorNode } from "./collab.js";
import { listProperties } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { attachments, databaseProperties, databaseViews, pages } from "./db/schema.js";
import { insertFilePageBody } from "./file-pages.js";
import { fileStore, holdFiles } from "./files.js";
import { HttpError } from "./http.js";
import { IMPORT_MAX_ROWS, planImport } from "./import.js";
import { isWorkspaceAssetPath, portableFileCellTargets, portableFileValues, type SurfaceWorkspaceArchive } from "./import-file-pages.js";
import type { FileImportOptions, SourceFile } from "./import-files.js";
import { settleKeys } from "./item-keys.js";
import { checkContent, ContentError, splitFrontMatter, type ImportedFile, type MarkdownLinks } from "./markdown-in.js";
import { nextPosition } from "./pages.js";
import { assertPageTypeCreatable } from "./page-types.js";
import { recordChanges } from "./row-changes.js";
import { beginStorageWrites, checkSurfaceStorageGrowth, consumeStorage } from "./storage-quota.js";
import { insertSurfaceArchive, invalidSurfaceArchive, surfaceImportTarget, unsupportedSurfaceLayout, type ImportedSurface } from "./surface-import.js";

type Pdf = SurfaceWorkspaceArchive["pdfs"][number];
type StoredFile = { disk: string; row: typeof attachments.$inferInsert };
type Note = (what: string, detail?: NotionImportDetail) => void;

interface Node {
  id: string;
  sourceId?: string;
  file: SourceFile;
  title: string;
  icon: string | null;
  surface?: ImportedSurface;
  pdf?: Pdf;
  database?: { columns: Omit<typeof databaseProperties.$inferInsert, "databaseId">[] };
  children: Node[];
  values?: Record<string, CellValue>;
  doc?: ProseMirrorNode;
}

const projectionLimit = 5 * 1024 * 1024;
const databaseProjection = z.object({
  database: z.object({ id: z.uuid(), title: z.string() }),
  properties: z.array(z.object({ name: z.string(), type: z.string() })),
  rows: z.array(z.object({ id: z.uuid(), values: z.record(z.string(), z.unknown()) })).max(IMPORT_MAX_ROWS),
});

function textOf(file: SourceFile) {
  if (file.size > projectionLimit) throw new HttpError(413, "too_large", t("fileImport.error.uploadTooLarge", { max: 5 }));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file.disk));
  } catch {
    throw invalidSurfaceArchive();
  }
}

function readProjection(file: SourceFile) {
  try {
    return databaseProjection.parse(JSON.parse(textOf(file)));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw unsupportedSurfaceLayout();
  }
}

function projectedCell(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string" || typeof item === "number").join(", ");
  if (value && typeof value === "object" && "start" in value && typeof value.start === "string") {
    return "end" in value && typeof value.end === "string" ? value.start + " → " + value.end : value.start;
  }
  return "";
}

function planDatabase(db: DbLike, node: Node, projection: ReturnType<typeof readProjection>, requireRowStubs: boolean) {
  // JSON supplies the row identity even when titles repeat or every CSV cell is blank.
  if (new Set(projection.rows.map(({ id }) => id)).size !== projection.rows.length) throw unsupportedSurfaceLayout();
  const title = projection.properties.find(({ type }) => type === "title");
  if (!title) throw unsupportedSurfaceLayout();
  const names = [title.name, ...projection.properties.filter((property) => property !== title).map(({ name }) => name)];
  const cells = projection.rows.map(({ values }) => names.map((name) => projectedCell(values[name])));
  const csv = [names, ...cells];
  const titleProp = {
    id: randomUUID(),
    name: csv[0]?.[0]?.trim().slice(0, 100) || t("database.defaultTitle"),
    type: "title" as const,
    position: 0,
    config: {},
  };
  const plan = planImport(db, [titleProp], csv, { createColumns: true, canLink: () => false });
  const colIds = new Map<string, string>();
  node.database = {
    columns: [
      titleProp,
      ...plan.newColumns.map((column, i) => {
        const id = randomUUID();
        colIds.set(`new:${column.index}`, id);
        return { id, name: column.name, position: i + 1, type: column.type, config: column.config };
      }),
    ],
  };
  const supplied = new Map(node.children.map((row) => [row.sourceId, row]));
  if (supplied.size !== node.children.length || supplied.has(undefined)) throw unsupportedSurfaceLayout();
  const children: Node[] = [];
  for (const [index, { id }] of projection.rows.entries()) {
    const child = supplied.get(id);
    if (!child) {
      // Older surface ZIPs can list tabular rows outside the exported page tree.
      if (requireRowStubs) throw unsupportedSurfaceLayout();
      continue;
    }
    if (child.database) throw unsupportedSurfaceLayout();
    supplied.delete(id);
    child.values = Object.fromEntries(Object.entries(plan.rows[index]!.values).map(([key, value]) => [colIds.get(key) ?? key, value]));
    children.push(child);
  }
  if (supplied.size) throw unsupportedSurfaceLayout();
  node.children = children;
}

function planNodes(o: FileImportOptions, archive: SurfaceWorkspaceArchive) {
  const requireRowStubs = archive.surfaces.size === 0;
  const pdfs = new Map(archive.pdfs.map((pdf) => [pdf.entry.page, pdf]));
  const files = new Map(archive.files.map((file) => [file.path, file]));
  const nodes = new Map<string, Node>();
  const byStem = new Map<string, Node>();
  const dbProjections = new Map<Node, ReturnType<typeof readProjection>>();
  const sourceIds = new Set<string>();
  for (const file of files.values()) {
    const folder = path.posix.dirname(file.path);
    const legacyAsset = isWorkspaceAssetPath(file.path) && !files.has(folder + ".md") && !files.has(folder + ".csv");
    if (archive.assets.has(file.path) || legacyAsset) continue;
    if (!/\.(?:csv|md)$/.test(file.path)) continue;
    const stem = file.path.slice(0, -path.posix.extname(file.path).length);
    if (byStem.has(stem)) throw unsupportedSurfaceLayout();
    const surface = archive.surfaces.get(file.path);
    const pdf = pdfs.get(file.path);
    const projectionFile = file.path.endsWith(".csv") ? files.get(stem + ".json") : undefined;
    if (file.path.endsWith(".csv") && !projectionFile) throw unsupportedSurfaceLayout();
    const projection = projectionFile && readProjection(projectionFile);
    const data = projection ? {} : splitFrontMatter(textOf(file)).data;
    if (
      (requireRowStubs && data.pageType !== undefined && data.pageType !== "document" && data.pageType !== "file") ||
      (data.pageType === "file" && !pdf) ||
      ((data.pageType === "notebook" || data.pageType === "whiteboard") && !surface) ||
      (surface && data.pageType !== undefined && data.pageType !== surface.pageType) ||
      (surface && typeof data.nibloft_id === "string" && data.nibloft_id !== surface.pageId)
    )
      throw invalidSurfaceArchive();
    const sourceId = projection?.database.id ?? (typeof data.nibloft_id === "string" ? data.nibloft_id : surface?.pageId);
    if (sourceId && sourceIds.has(sourceId)) throw invalidSurfaceArchive();
    if (sourceId) sourceIds.add(sourceId);
    const title = surface?.title ?? pdf?.entry.title ?? projection?.database.title ?? (typeof data.title === "string" ? data.title : path.posix.basename(stem));
    const icon = typeof data.icon === "string" && /^\p{Extended_Pictographic}/u.test(data.icon) ? data.icon.slice(0, 16) : null;
    const node: Node = { id: pdf?.id ?? randomUUID(), sourceId, file, title, icon, surface, pdf, children: [] };
    byStem.set(stem, node);
    nodes.set(file.path, node);
    if (projection) dbProjections.set(node, projection);
  }
  for (const [stub] of [...archive.surfaces, ...pdfs]) if (!nodes.has(stub)) throw invalidSurfaceArchive();
  const roots: Node[] = [];
  for (const node of nodes.values()) {
    const directory = path.posix.dirname(node.file.path);
    if (directory === ".") {
      roots.push(node);
      continue;
    }
    const parent = byStem.get(directory);
    if (!parent || parent.surface || parent.pdf) throw unsupportedSurfaceLayout();
    parent.children.push(node);
  }
  for (const [node, projection] of dbProjections) planDatabase(o.db, node, projection, requireRowStubs);
  if (!roots.length) throw unsupportedSurfaceLayout();
  return { roots, nodes, files };
}

const legacyMime = (name: string) =>
  ({
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".avif": "image/avif",
    ".pdf": "application/pdf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
  })[path.posix.extname(name).toLowerCase()] ?? "application/octet-stream";
const localRef = /^(?:\/api\/|\/p\/|\/page\/)/i;

/** Local URLs copied as literal Markdown may refer to a different instance's IDs. */
function removeForeignReferences(node: ProseMirrorNode, urls: Set<string>) {
  for (const key of ["src", "url", "href"]) {
    if (typeof node.attrs?.[key] === "string" && localRef.test(node.attrs[key]) && !urls.has(node.attrs[key])) node.attrs[key] = null;
  }
  if (node.marks) {
    node.marks = node.marks.filter(
      (mark) => mark.type !== "link" || typeof mark.attrs?.href !== "string" || !localRef.test(mark.attrs.href) || urls.has(mark.attrs.href),
    );
  }
  for (const child of node.content ?? []) removeForeignReferences(child, urls);
}

function asLinkFile(row: Pick<typeof attachments.$inferInsert, "id" | "filename" | "size" | "mimeType">): ImportedFile {
  return { url: `/api/attachments/${row.id}`, name: row.filename, size: row.size, mimeType: row.mimeType };
}

export async function importSurfaceWorkspace(
  o: FileImportOptions,
  archive: SurfaceWorkspaceArchive,
  markdown: (node: { title: string; name: string }, text: string, links: MarkdownLinks) => ProseMirrorNode,
  note: Note,
) {
  const { db, userId, workspaceId, parentId, job } = o;
  const target = { userId, workspaceId, parentId };
  const { roots, nodes, files } = planNodes(o, archive);
  const checkTarget = (tx: DbLike) => {
    (o.authorizePortable ?? o.authorize)?.(tx);
    const kind = surfaceImportTarget(tx, target);
    if (kind === "row" && roots.some((node) => !node.surface && !node.pdf)) throw unsupportedSurfaceLayout();
    for (const type of new Set([...archive.surfaces.values()].map(({ pageType }) => pageType))) assertPageTypeCreatable(tx, type);
    if (archive.pdfs.length) assertPageTypeCreatable(tx, "file");
    return kind;
  };
  checkTarget(db);
  const staged: StoredFile[] = [];
  const globalFiles = new Map<string, ImportedFile>();
  const urls = new Set<string>();
  const stage = (file: StoredFile, name?: string) => {
    staged.push(file);
    const link = asLinkFile(file.row);
    urls.add(link.url);
    if (name) globalFiles.set(name, link);
    return link;
  };
  for (const { id, disk, entry, attachment } of archive.pdfs) {
    stage({ disk, row: { ...attachment, pageId: id, createdBy: userId } }, entry.path);
  }
  for (const [name, info] of archive.assets) {
    const owner = nodes.get(info.page);
    if (!owner || owner.surface || owner.pdf) throw invalidSurfaceArchive();
    const { disk } = files.get(name)!;
    stage(
      {
        disk,
        row: { id: randomUUID(), pageId: owner.id, filename: info.filename, mimeType: info.mimeType, size: info.size, sha256: info.sha256, createdBy: userId },
      },
      name,
    );
  }

  let linkCount = 0;
  const usedLegacyAssets = new Set<string>();
  for (const node of nodes.values()) {
    if (node.database || node.surface || node.pdf) continue;
    const legacy = new Map<string, ImportedFile>();
    const resolve = (target: string, wiki: boolean) => {
      if (wiki || /^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(target)) return null;
      const clean = target.trim().split(/[#?]/, 1)[0]!;
      const dir = path.posix.dirname(node.file.path);
      try {
        const decoded = path.posix.normalize(path.posix.join(dir, decodeURIComponent(clean)));
        if (nodes.has(decoded) || files.has(decoded) || globalFiles.has(decoded)) return decoded;
      } catch {
        // Older ZIPs used literal paths, including %.
      }
      return path.posix.normalize(path.posix.join(dir, target.trim()));
    };
    const links: MarkdownLinks = {
      page: (target, wiki) => {
        const name = resolve(target, wiki);
        const destination = name && nodes.get(name);
        if (!destination) return null;
        linkCount++;
        return { id: destination.id, title: destination.title || t("common.untitled") };
      },
      file: (target, wiki) => {
        const name = resolve(target, wiki);
        if (!name) return null;
        const imported = globalFiles.get(name) ?? legacy.get(name);
        if (imported) return imported;
        const file = files.get(name);
        if (!file || nodes.has(name) || !isWorkspaceAssetPath(name) || name.startsWith("nibloft-assets/")) return null;
        if (file.size > o.limits.maxFileBytes) {
          throw new HttpError(413, "too_large", t("fileImport.error.uploadTooLarge", { max: Math.round(o.limits.maxFileBytes / 1024 / 1024) }));
        }
        const filename = path.posix.basename(name).replace(/^(?:[0-9a-f-]{36}|[0-9a-f]{8})-/i, "");
        const attachment = stage({
          disk: file.disk,
          row: { id: randomUUID(), pageId: node.id, filename, mimeType: legacyMime(filename), size: file.size, createdBy: userId },
        });
        legacy.set(name, attachment);
        usedLegacyAssets.add(name);
        return attachment;
      },
    };
    const doc = markdown({ name: node.title, title: node.title }, textOf(node.file), links);
    removeForeignReferences(doc, urls);
    try {
      node.doc = checkContent(doc, userId, 100_000);
    } catch (error) {
      if (!(error instanceof ContentError)) throw error;
      throw unsupportedSurfaceLayout();
    }
  }
  for (const name of files.keys()) {
    if (nodes.has(name) || archive.assets.has(name) || usedLegacyAssets.has(name) || (name.endsWith(".json") && nodes.has(name.slice(0, -5) + ".csv")))
      continue;
    if (name.startsWith("nibloft-assets/") || !isWorkspaceAssetPath(name)) throw unsupportedSurfaceLayout();
    note("fileUnused", { where: name });
  }

  const drawingBytes = [...archive.surfaces.values()].reduce((total, surface) => total + surface.drawingBytes, 0);
  const drawingReservation = randomUUID();
  const store = o.store ?? fileStore(o.dataDir);
  const primaryIds = new Set<string>(archive.pdfs.map(({ attachment }) => attachment.id));
  const requested = staged.map(({ row: { id, size } }) => ({ id, bytes: size }));
  if (drawingBytes) requested.push({ id: drawingReservation, bytes: drawingBytes });
  Object.assign(job, { phase: "pages", total: nodes.size, done: 0 });

  const published = await holdFiles(
    staged.map(({ row }) => row.id),
    async () => {
      const reservation = requested.length ? beginStorageWrites(db, { workspaceId, accountId: userId }, requested) : undefined;
      const attempted: string[] = [];
      try {
        for (const { row, disk } of staged) {
          const tmp = store.tempPath();
          try {
            // A legacy archive member may be attached to more than one Document.
            try {
              await copyFile(disk, tmp);
              attempted.push(row.id);
              if ((await store.putFile(row.id, tmp, row.mimeType)) !== row.size || (await store.size(row.id)) !== row.size) throw invalidSurfaceArchive();
            } finally {
              await rm(tmp, { force: true });
            }
          } catch {
            throw new HttpError(500, "file_import_storage", t("fileImport.error.storage"));
          }
        }

        return recordChanges(
          db,
          o.change,
          () => {
            const tx = db;
            const kind = checkTarget(tx);
            const report = { pages: 0, rows: 0, databases: 0 };
            const targetColumns = portableFileCellTargets(kind === "row" ? listProperties(tx, parentId!) : []);
            const publish = (node: Node, parent: string | null, kind: "page" | "row") => {
              const pageType = node.surface?.pageType ?? (node.pdf ? "file" : null);
              const values =
                node.values ??
                (node.pdf && kind === "row" ? portableFileValues(tx, node.pdf.entry, targetColumns, (detail) => note("unmappedFileCell", detail)) : {});
              const props = kind === "row" ? values : null;
              tx.insert(pages)
                .values({
                  id: node.id,
                  kind: node.database ? "database" : kind,
                  workspaceId,
                  parentId: parent,
                  title: node.title.slice(0, kind === "row" ? 10_000 : 500),
                  icon: node.icon,
                  pageType,
                  props,
                  createdBy: userId,
                  position: nextPosition(tx, workspaceId, parent),
                })
                .run();
              if (node.database) {
                for (const column of node.database.columns)
                  tx.insert(databaseProperties)
                    .values({ ...column, databaseId: node.id })
                    .run();
                tx.insert(databaseViews)
                  .values({ id: randomUUID(), databaseId: node.id, name: t("view.defaultTable"), type: "table", position: 0 })
                  .run();
                report.databases++;
              } else report[kind === "row" ? "rows" : "pages"]++;
              if (node.surface) insertSurfaceArchive(tx, node.id, userId, node.surface);
              if (node.pdf) insertFilePageBody(tx, node.id, userId, node.pdf.attachment);
              for (const child of node.children) publish(child, node.id, node.database ? "row" : "page");
              if (node.database) settleKeys(tx, node.id);
            };
            for (const node of roots) publish(node, parentId, kind);
            if (kind === "row")
              settleKeys(
                tx,
                parentId!,
                roots.map(({ id }) => id),
              );
            for (const { row } of staged) {
              if (!primaryIds.has(row.id)) tx.insert(attachments).values(row).run();
              consumeStorage(tx, { id: row.id, workspaceId, bytes: row.size });
            }
            if (drawingBytes) consumeStorage(tx, { id: drawingReservation, workspaceId, bytes: drawingBytes });
            const bytes = requested.reduce((total, write) => total + write.bytes, 0);
            checkSurfaceStorageGrowth(tx, roots[0]!.id, userId, [{ accountId: userId, at: new Date(), bytes }]);
            for (const node of nodes.values()) if (node.doc) writeInitialContent(tx, node.id, node.doc);
            return report;
          },
          { immediate: true },
        );
      } catch (error) {
        await Promise.allSettled(attempted.map((id) => store.remove(id)));
        throw error;
      } finally {
        reservation?.close();
      }
    },
  );
  job.created.push(...roots.map(({ id }) => id));
  Object.assign(job.report, published, { files: staged.length, links: linkCount });
  job.done = nodes.size;
}
