import { createWriteStream } from "node:fs";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  FILE_INTERCHANGE_MANIFEST,
  FILE_INTERCHANGE_MAX_MANIFEST_BYTES,
  FILE_INTERCHANGE_VERSION,
  fileInterchangeManifest,
  t,
  valueSchema,
  type CellValue,
  type DatabaseRow,
  type FileInterchangeEntry,
  type PropertyType,
  type ProseMirrorNode,
} from "@nibloft/shared";
import { z } from "zod";
import yazl from "yazl";
import { listProperties, wholeOrNothing } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { filePageBodies, pages, surfaceItems } from "./db/schema.js";
import { csvField, exportJson, safeName } from "./export.js";
import { isAttachmentId } from "./files.js";
import { addKeys } from "./item-keys.js";
import { IMPORT_MAX_ROWS } from "./import.js";
import { frontMatter, toMarkdown } from "./markdown.js";
import { scopedDocument } from "./scoped-backup-document.js";
import { isPortableScopedArchive, scopedArchiveFormat, type ScopedArchiveFormat } from "./scoped-backup-format.js";
import { scopedAttachments, ScopedBackupError, type ScopedAttachment, type ScopedBackupLimitation } from "./scoped-backup-source.js";
import { SURFACE_ARCHIVE_SUFFIX, SURFACE_ARCHIVE_VERSION } from "./surface-export.js";
import { assertSurfaceArchiveSize, parseSurfaceArchive } from "./surface-import.js";
import { itemId, scopesInOrder, surfaceHead } from "./surface-store.js";
import {
  SURFACE_ASSET_FOLDER,
  SURFACE_ASSET_MANIFEST,
  SURFACE_ASSET_VERSION,
  surfaceAssetManifest,
  type SurfaceAssetEntry,
} from "./surface-workspace-assets.js";

export const maxScopedProjectionBytes = 128 * 1024 * 1024;
const projectionBytes = 5 * 1024 * 1024;
const unsupported = () => new ScopedBackupError("unsupported_content");
const invalidOwner = () => new ScopedBackupError("ownership_unverified");
const isSurface = (p: Page) => p.pageType === "notebook" || p.pageType === "whiteboard";
const isDocument = (p: Page) => p.pageType === null || p.pageType === "document";
const portableColumns = new Set<PropertyType>([
  "title",
  "text",
  "number",
  "currency",
  "percent",
  "date",
  "select",
  "multi_select",
  "status",
  "checkbox",
  "email",
  "phone",
]);
const uuid = z.uuid();
const relative = (from: string, to: string) => path.posix.relative(path.posix.dirname(from), to).split("/").map(encodeURIComponent).join("/");

type Page = Pick<
  typeof pages.$inferSelect,
  | "id"
  | "parentId"
  | "kind"
  | "pageType"
  | "title"
  | "icon"
  | "cover"
  | "createdAt"
  | "updatedAt"
  | "deletedAt"
  | "template"
  | "contentJson"
  | "props"
  | "position"
> & { hasState: boolean };
type ProjectedFile = ScopedAttachment & { member: string; owner: string; primary: boolean };
export interface WorkspaceArchivePlan {
  format: ScopedArchiveFormat;
  entries: Map<string, Buffer>;
  files: ProjectedFile[];
  pages: number;
}

/** Validate with the normal importer while the selected SQLite view is pinned. */
function surfaceProjection(db: DbLike, page: Page, date: string) {
  const head = surfaceHead(db, page);
  if (head.schemaVersion !== SURFACE_ARCHIVE_VERSION || head.retainedBytes > maxScopedProjectionBytes) throw unsupported();
  const scopes = scopesInOrder(db, head.pk, true);
  const rows = db
    .select({
      id: surfaceItems.id,
      type: surfaceItems.type,
      order: surfaceItems.orderKey,
      payload: surfaceItems.payload,
      data: surfaceItems.data,
      createdAt: surfaceItems.createdAt,
    })
    .from(surfaceItems);
  const archive = {
    format: "nibloft-surface",
    version: SURFACE_ARCHIVE_VERSION,
    pageId: page.id,
    pageType: head.pageType,
    title: page.title,
    exportedAt: date,
    scopes: scopes.map(({ id, kind, orderKey, height, paper }) => ({ id, kind, order: orderKey, height, paper })),
    items: scopes.flatMap((scope) =>
      rows
        .where(and(eq(surfaceItems.head, head.pk), eq(surfaceItems.scope, scope.pk), isNull(surfaceItems.deletedAt)))
        .orderBy(asc(surfaceItems.orderKey), asc(surfaceItems.id))
        .all()
        .map(({ id, type, order, payload, data, createdAt }) => ({
          id: itemId(id),
          scopeId: scope.id,
          type,
          order,
          payload: data ? { ...payload, data: data.toString("base64") } : payload,
          createdAt: createdAt.toISOString(),
        })),
    ),
  };
  if (scopes.length !== head.liveScopes || archive.items.length !== head.liveItems) throw unsupported();
  const bytes = Buffer.from(JSON.stringify(archive));
  assertSurfaceArchiveSize(bytes.length);
  parseSurfaceArchive(archive);
  return bytes;
}

function databaseProjection(db: DbLike, page: Page, children: Page[]) {
  if (!uuid.safeParse(page.id).success || children.length > IMPORT_MAX_ROWS || children.some(({ id }) => !uuid.safeParse(id).success)) throw unsupported();
  const all = listProperties(db, page.id);
  const names = all.filter(({ type }) => portableColumns.has(type)).map(({ name }) => name);
  // An ID column goes as the texts it shows. One named like another column stays out: it must not make the backup fail.
  const ids = all.filter(({ type, name }, i) => type === "unique_id" && !names.includes(name) && all.findIndex((p) => p.type === type && p.name === name) === i);
  const properties = all.filter((p) => portableColumns.has(p.type) || ids.includes(p));
  const shown = children.map((row) => ({ id: row.id, values: (row.props ?? {}) as DatabaseRow["values"], keys: undefined as DatabaseRow["keys"] }));
  // The archive is its owner's: the space with every row of it.
  addKeys(
    db,
    ids,
    shown,
    wholeOrNothing(() => true),
  );
  if (properties.filter(({ type }) => type === "title").length !== 1 || new Set(properties.map(({ name }) => name)).size !== properties.length)
    throw unsupported();
  properties.sort((a, b) => Number(b.type === "title") - Number(a.type === "title"));
  // The formatter uses the option labels of this database. No names, relations, lookups or formulas are resolved.
  const lookup = { people: {}, related: {}, rollupTargets: {} } as Parameters<typeof exportJson>[2];
  const csv = [properties.map(({ name }) => name)];
  const rows = children.map((row, i) => {
    const values = properties.map((prop) => {
      let value: CellValue = row.title;
      if (prop.type === "unique_id") return exportJson(prop, shown[i]!.values[prop.id] ?? null, lookup, shown[i]!.keys?.[prop.id]);
      if (prop.type !== "title") {
        const parsed = valueSchema(prop.type).safeParse(row.props?.[prop.id] ?? null);
        if (!parsed.success) throw unsupported();
        value = parsed.data;
      }
      return exportJson(prop, value, lookup);
    });
    csv.push(
      values.map((value) => {
        if (value == null) return "";
        if (Array.isArray(value)) return value.join(", ");
        if (typeof value === "object" && "start" in value) return [value.start, "end" in value ? value.end : null].filter(Boolean).join(" → ");
        return String(value);
      }),
    );
    return { id: row.id, values: Object.fromEntries(properties.map(({ name }, index) => [name, values[index]])) };
  });
  return {
    csv: `\uFEFF${csv.map((cells) => cells.map((cell) => csvField(cell)).join(",")).join("\r\n")}\r\n`,
    json: JSON.stringify({ database: { id: page.id, title: page.title }, properties: properties.map(({ name, type }) => ({ name, type })), rows }),
  };
}

export function planWorkspaceArchives(
  db: DbLike,
  workspaceId: string,
  date: string,
  limit: (code: ScopedBackupLimitation) => void,
  charge: (bytes: number) => void,
): WorkspaceArchivePlan[] {
  const size = db.get<{ bytes: number }>(sql`
    SELECT coalesce(sum(coalesce(length(cast(content_json AS blob)), 0) + coalesce(length(cast(props AS blob)), 0)), 0) AS bytes
    FROM pages WHERE workspace_id = ${workspaceId}
  `);
  if (!size || size.bytes > maxScopedProjectionBytes) throw unsupported();
  const rows = db
    .select({
      id: pages.id,
      parentId: pages.parentId,
      kind: pages.kind,
      pageType: pages.pageType,
      title: pages.title,
      icon: pages.icon,
      cover: pages.cover,
      createdAt: pages.createdAt,
      updatedAt: pages.updatedAt,
      deletedAt: pages.deletedAt,
      template: pages.template,
      contentJson: pages.contentJson,
      props: pages.props,
      position: pages.position,
      hasState: sql<boolean>`(${pages.contentState} IS NOT NULL)`.mapWith(Boolean),
    })
    .from(pages)
    .where(eq(pages.workspaceId, workspaceId))
    .orderBy(asc(pages.position), asc(pages.createdAt), asc(pages.id))
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const children = new Map<string | null, Page[]>();
  for (const row of rows) {
    const parent = row.parentId && byId.get(row.parentId);
    if (row.parentId && !parent) throw invalidOwner();
    if (
      (row.kind === "row" && (!parent || parent.kind !== "database")) ||
      (parent && (parent.kind === "database" ? row.kind !== "row" : !isDocument(parent))) ||
      (row.kind === "block" && !parent) ||
      (parent && parent.kind === "block" && row.kind !== "block")
    )
      throw invalidOwner();
    const list = children.get(row.parentId) ?? [];
    list.push(row);
    children.set(row.parentId, list);
  }
  const live = new Map<string, Page>();
  let visited = 0;
  function walk(id: string | null, excluded: boolean, depth: number) {
    if (depth > 126) throw unsupported();
    for (const row of children.get(id) ?? []) {
      visited++;
      const skip = excluded || !!row.deletedAt || row.template;
      if (skip) limit("trash_and_templates");
      else {
        if (
          (!isDocument(row) && !isSurface(row) && row.pageType !== "file") ||
          (row.kind !== "page" && row.kind !== "row" && row.kind !== "block" && row.kind !== "database") ||
          ((row.kind === "database" || row.kind === "block") && !isDocument(row))
        )
          throw unsupported();
        if (row.hasState && (!isDocument(row) || !row.contentJson)) throw unsupported();
        live.set(row.id, row);
      }
      walk(row.id, skip, depth + 1);
    }
  }
  walk(null, false, 0);
  if (visited !== rows.length) throw invalidOwner();
  if (!live.size) return [];
  const included = [...live.values()].filter(({ kind }) => kind !== "block");
  const format = scopedArchiveFormat(
    included.some(isSurface),
    included.some(({ pageType }) => pageType === "file"),
    included.some(isDocument),
  );
  const portable = isPortableScopedArchive(format);
  const files = scopedAttachments(db, workspaceId);
  for (const { pageId, bodyPageId } of files) {
    if (live.has(pageId) && bodyPageId !== null && (bodyPageId !== pageId || live.get(pageId)?.pageType !== "file")) throw invalidOwner();
  }
  const placedBlocks = new Set<string>();
  const assetById = new Map(files.map((file) => [file.id, file]));
  if (format === "markdown") limit("legacy_markdown_import");
  const paths = new Map<string, string>();
  const stems = new Map<string, string>();
  const names = new Map<string, Set<string>>();
  const entries = new Map<string, Buffer>();
  const projectedFiles = new Map<string, ProjectedFile>();
  const primaryPdfs: FileInterchangeEntry[] = [];
  const pdfs = new Map<string, FileInterchangeEntry>();
  const add = (name: string, source: string | Buffer) => {
    const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source);
    if ((!name.endsWith(SURFACE_ARCHIVE_SUFFIX) && bytes.length > projectionBytes) || Buffer.byteLength(name) > 65534 || entries.has(name)) throw unsupported();
    charge(bytes.length);
    entries.set(name, bytes);
  };
  for (const page of included) {
    const dir = (page.parentId && stems.get(page.parentId)) || "";
    const used = names.get(dir) ?? new Set<string>(dir ? [] : ["nibloft-assets", "nibloft-assets.json", "nibloft-files", FILE_INTERCHANGE_MANIFEST]);
    names.set(dir, used);
    const extension = page.kind === "database" ? ".csv" : ".md";
    const clean = safeName(page.title);
    const base = /^(?:__macosx|\.obsidian|\.trash|\.git|\.vscode|\.idea|node_modules|\.ds_store|thumbs\.db|desktop\.ini)$|^\._|_all$/i.test(clean)
      ? `Page ${clean} (${paths.size + 1})`
      : clean;
    let name = base;
    const taken = (value: string) => [value, value + extension, value + ".json", value + SURFACE_ARCHIVE_SUFFIX].some((entry) => used.has(entry.toLowerCase()));
    for (let sequence = 2; taken(name); sequence++) name = `${base} (${sequence})`;
    for (const entry of [name, name + extension, name + ".json", name + SURFACE_ARCHIVE_SUFFIX]) used.add(entry.toLowerCase());
    const stem = dir ? `${dir}/${name}` : name;
    stems.set(page.id, stem);
    paths.set(page.id, stem + extension);
    if (page.cover || (page.icon && !/^\p{Extended_Pictographic}/u.test(page.icon))) limit("page_settings");
    if (page.pageType !== "file") continue;
    const body = db.select().from(filePageBodies).where(eq(filePageBodies.pageId, page.id)).get();
    const file = body && assetById.get(body.attachmentId);
    if (!file || file.pageId !== page.id || file.mimeType !== "application/pdf" || !file.sha256) throw invalidOwner();
    const member = `nibloft-files/${file.id}.pdf`;
    const entry = { page: stem + ".md", title: page.title, filename: file.filename, path: member, sha256: file.sha256, size: file.size };
    primaryPdfs.push(entry);
    pdfs.set(page.id, entry);
    projectedFiles.set(file.id, { ...file, member, owner: entry.page, primary: true });
  }
  if (format !== "file")
    for (const file of files) {
      let owner = live.get(file.pageId);
      while (owner?.kind === "block") owner = owner.parentId ? live.get(owner.parentId) : undefined;
      const ownerPath = owner && paths.get(owner.id);
      if (!owner || !ownerPath || projectedFiles.has(file.id)) continue;
      if (!isDocument(owner)) {
        limit("typed_page_extra_attachment");
        continue;
      }
      const folder = portable ? SURFACE_ASSET_FOLDER : stems.get(owner.id)!;
      const filename = safeName(file.filename, "file");
      const importableAsset = format === "markdown" ? filename.replace(/\.(?:zip|md|markdown|txt|html?|docx|csv)$/i, "$&.download") : filename;
      const member = `${folder}/${file.id}-${importableAsset}`;
      projectedFiles.set(file.id, { ...file, member, owner: ownerPath, primary: false });
    }
  if (format === "file" && files.some(({ id, pageId }) => paths.has(pageId) && !projectedFiles.has(id))) limit("typed_page_extra_attachment");
  for (const file of projectedFiles.values()) {
    if (!isAttachmentId(file.id) || !Number.isSafeInteger(file.size) || file.size < 0 || (file.sha256 !== null && !/^[0-9a-f]{64}$/.test(file.sha256)))
      throw unsupported();
  }
  for (const page of included) {
    const target = paths.get(page.id)!;
    const stem = stems.get(page.id)!;
    if (page.kind === "database") {
      limit("database_projection");
      const { csv, json } = databaseProjection(
        db,
        page,
        (children.get(page.id) ?? []).filter(({ id }) => live.has(id) && paths.has(id)),
      );
      add(target, csv);
      if (portable) add(stem + ".json", json);
      continue;
    }
    const pdf = pdfs.get(page.id);
    let body = pdf ? `[PDF](<${relative(target, pdf.path)}>)` : "";
    if (isSurface(page)) add(stem + SURFACE_ARCHIVE_SUFFIX, surfaceProjection(db, page, date));
    if (isDocument(page) && page.contentJson) {
      limit("document_formatting");
      const file = (id: string) => {
        const item = projectedFiles.get(id);
        return item ? relative(target, item.member) : null;
      };
      const pageTitle = (id: string) => (paths.has(id) ? live.get(id)?.title : undefined);
      const pagePath = (id: string) => (paths.has(id) ? relative(target, paths.get(id)!) : null);
      const doc = scopedDocument(page.contentJson as ProseMirrorNode, {
        pageTitle,
        syncedBlock: (id) => {
          const source = live.get(id);
          if (source?.kind !== "block") return undefined;
          placedBlocks.add(id);
          return (source.contentJson ?? { type: "doc", content: [] }) as ProseMirrorNode;
        },
        attachment: (id) => projectedFiles.get(id)?.filename,
        limit,
      });
      // The text links that are left lead to pages of the archive.
      body = toMarkdown(doc, { file, page: pagePath, pageTitle, href: (address) => pagePath(address.slice("/page/".length)) });
    }
    add(
      target,
      `${frontMatter({
        title: page.title,
        nibloft_id: page.id,
        pageType: isDocument(page) ? undefined : page.pageType,
        icon: page.icon && /^\p{Extended_Pictographic}/u.test(page.icon) ? page.icon : undefined,
        created: page.createdAt.toISOString(),
        updated: page.updatedAt.toISOString(),
      })}\n\n${body || (!isDocument(page) ? t("export.typedPageStub") : "")}\n`,
    );
  }
  if (primaryPdfs.length) {
    const value = fileInterchangeManifest.parse({ version: FILE_INTERCHANGE_VERSION, files: primaryPdfs });
    add(FILE_INTERCHANGE_MANIFEST, JSON.stringify(value));
  }
  if ([...live.values()].some(({ id, kind }) => kind === "block" && !placedBlocks.has(id))) limit("unreferenced_synced_block");
  return [{ format, entries, files: [...projectedFiles.values()], pages: included.length }];
}

export async function writeWorkspaceArchive(plan: WorkspaceArchivePlan, staged: ReadonlyMap<string, { path: string; sha256: string }>, destination: string) {
  const zip = new yazl.ZipFile();
  for (const [member, value] of plan.entries) zip.addBuffer(value, member);
  const assets: SurfaceAssetEntry[] = [];
  for (const file of plan.files) {
    const source = staged.get(file.id)!;
    zip.addFile(source.path, file.member, { compress: false });
    if (isPortableScopedArchive(plan.format) && !file.primary)
      assets.push({ page: file.owner, path: file.member, filename: file.filename, mimeType: file.mimeType, size: file.size, sha256: source.sha256 });
  }
  if (plan.format === "mixed" || assets.length) {
    const bytes = Buffer.from(JSON.stringify(surfaceAssetManifest.parse({ version: SURFACE_ASSET_VERSION, assets })));
    if (bytes.length > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) throw unsupported();
    zip.addBuffer(bytes, SURFACE_ASSET_MANIFEST);
  }
  const stream = zip.outputStream as Readable;
  zip.on("error", (error) => stream.destroy(error));
  const finished = pipeline(stream, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
  zip.end();
  await finished;
}
