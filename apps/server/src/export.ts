import { createHash } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { rowKeyText } from "@nibloft/shared/row-keys";
import { inArray, sql } from "drizzle-orm";
import yazl from "yazl";
import {
  applyView,
  COMPUTED_TYPES,
  FILE_INTERCHANGE_MANIFEST,
  FILE_INTERCHANGE_MAX_MANIFEST_BYTES,
  isPortableArchiveSegment,
  FILE_INTERCHANGE_VERSION,
  t,
  cellText,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DateValue,
  type FileInterchangeEntry,
  type FileValue,
  type FormulaResult,
  type RollupValue,
  type ViewContext,
} from "@nibloft/shared";
import { HttpError, notFound } from "./http.js";
import { fileStore } from "./files.js";
import { getOriginalPdf, verifyOriginalPdf } from "./file-page-assets.js";
import type { ProseMirrorNode } from "./collab.js";
import { canReadAs, getRowPage, loadDatabase, type CanRead } from "./databases.js";
import { stageSurfaceArchive, SURFACE_ARCHIVE_SUFFIX } from "./surface-export.js";
import {
  SURFACE_ASSET_FOLDER,
  SURFACE_ASSET_MANIFEST,
  SURFACE_ASSET_VERSION,
  surfaceAssetManifest,
  type SurfaceAssetEntry,
} from "./surface-workspace-assets.js";
import { isTypedPage } from "./page-types.js";
import type { Db } from "./db/index.js";
import { attachments, pages } from "./db/schema.js";
import { frontMatter, toMarkdown } from "./markdown.js";
import { canReadSynced, inlineSyncedBlocks } from "./synced-blocks.js";
import { readRow } from "./narrowing.js";
import { listDescendants, type PageMeta } from "./pages.js";
import { checkDatabaseExport, type mobileExport } from "./mobile/parity/content-admin/interchange.js";
import { turnNow } from "./formula-turns.js";
import { documentLinks, type ShownLinks } from "./item-links.js";
import { pageReader, pageRolesForReaders } from "./permissions.js";
import { requireDatabase, requireRow } from "./row-creation.js";
import { zipSources } from "./zip-sources.js";

// --- Cell values ------------------------------------------------------------------------------

/** A cell as text, the way a spreadsheet shows it (CSV, front matter). */
export function exportText(prop: DatabaseProperty, value: CellValue, data: Parameters<typeof cellText>[2], key?: string): string {
  if (value === null || value === undefined) return prop.type === "checkbox" ? t("common.no") : "";
  switch (prop.type) {
    case "checkbox":
      return value === true ? t("common.yes") : t("common.no");
    case "date": {
      const d = value as DateValue;
      return d.end ? `${d.start} → ${d.end}` : d.start;
    }
    case "formula": {
      const f = value as FormulaResult;
      if (f.kind === "boolean") return f.value ? t("common.yes") : t("common.no");
      if (f.kind === "error") return `#${t("export.error")} ${f.value}`;
      return cellText(prop, value, data);
    }
    default:
      return cellText(prop, value, data, key);
  }
}

/** A cell as plain JSON: numbers stay numbers, options and people become names, relations become titles. */
export function exportJson(prop: DatabaseProperty, value: CellValue, data: DatabaseData, key?: string): unknown {
  if (value === null || value === undefined) {
    if (prop.type === "checkbox") return false;
    return ["multi_select", "person", "created_by", "last_edited_by", "relation", "file"].includes(prop.type) ? [] : null;
  }
  const names = (ids: string[], lookup: (id: string) => string | undefined) => ids.map((id) => lookup(id) ?? null).filter((x) => x !== null);
  switch (prop.type) {
    case "select":
    case "status":
      return prop.config.options?.find((o) => o.id === value)?.name ?? null;
    case "multi_select":
      return names(value as string[], (id) => prop.config.options?.find((o) => o.id === id)?.name);
    case "unique_id":
      return key || (prop.config.prefix && !prop.config.numberBy) ? rowKeyText(prop.config, value, key) : value;
    case "person":
    case "created_by":
    case "last_edited_by":
      return names(value as string[], (id) => data.people[id]);
    case "relation":
      return names(value as string[], (id) => data.related[id]?.title);
    case "file":
      return (value as FileValue[]).map((f) => f.name);
    case "date": {
      const d = value as DateValue;
      return { start: d.start, end: d.end ?? null };
    }
    case "rollup": {
      const r = value as RollupValue;
      if (r.kind !== "list") return r.value;
      const target = data.rollupTargets[prop.id];
      return target ? r.values.map((v) => exportJson(target, v, data)) : [];
    }
    case "formula": {
      const f = value as FormulaResult;
      return f.kind === "error" ? { error: f.value } : f.value;
    }
    default:
      return value;
  }
}

const cellOf = (prop: DatabaseProperty, row: DatabaseRow): CellValue => (prop.type === "title" ? row.title : (row.values[prop.id] ?? null));

/** Rows of a database, filtered and sorted like a view when one is given: as that reader sees it, on the page it lies on. */
export function exportRows(data: DatabaseData, viewId?: string, reader: Pick<ViewContext, "me" | "page" | "within" | "undecided"> = {}): DatabaseRow[] {
  const view = viewId ? data.views.find((v) => v.id === viewId) : undefined;
  return view ? applyView({ ...data, ...reader }, view.config, new Date(turnNow())) : data.rows;
}

/** Columns in the order of the view (or of the first view), hidden ones included unless a view is asked for. */
function exportColumns(data: DatabaseData, viewId?: string): DatabaseProperty[] {
  const view = data.views.find((v) => v.id === viewId) ?? data.views[0];
  const order = new Map((view?.config.columns ?? []).map((c, i) => [c.propertyId, { i, hidden: !!c.hidden }]));
  return [...data.properties]
    .filter((p) => p.type !== "button" && (!viewId || !order.get(p.id)?.hidden))
    .sort((a, b) => Number(b.type === "title") - Number(a.type === "title") || (order.get(a.id)?.i ?? 1e9) - (order.get(b.id)?.i ?? 1e9));
}

export function csvField(s: string, separator = ","): string {
  return s.includes(separator) || /["\n\r]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV with a byte order mark, so spreadsheet software reads accents correctly. */
export function databaseCsv(data: DatabaseData, viewId?: string, separator = ",", rows = exportRows(data, viewId)): string {
  const columns = exportColumns(data, viewId);
  // Spreadsheets set to French read "12,5" as a number, not "12.5".
  const excel = (t: string) => (separator === ";" && /^-?\d+\.\d+$/.test(t) ? t.replace(".", ",") : t);
  const lines = [columns.map((p) => csvField(p.name, separator)).join(separator)];
  for (const row of rows) lines.push(columns.map((p) => csvField(excel(exportText(p, cellOf(p, row), data, row.keys?.[p.id])), separator)).join(separator));
  return `﻿${lines.join("\r\n")}\r\n`;
}

export function databaseJson(data: DatabaseData, viewId?: string, rows = exportRows(data, viewId)) {
  const columns = exportColumns(data, viewId);
  return {
    database: { id: data.id, title: data.title },
    properties: columns.map((p) => ({ id: p.id, name: p.name, type: p.type })),
    rows: rows.map((row) => ({
      id: row.id,
      pageType: row.pageType,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      values: Object.fromEntries(columns.map((p) => [p.name, exportJson(p, cellOf(p, row), data, row.keys?.[p.id])])),
    })),
  };
}

// --- Markdown export of pages -----------------------------------------------------------------

/** A file or folder name that works on Windows, macOS and Linux. */
export function safeName(title: string, fallback = t("common.untitled")): string {
  const clean = (value: string) =>
    Array.from(
      value
        .normalize("NFC")
        .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
      .slice(0, 80)
      .join("")
      .replace(/[. ]+$/, "");
  const name = clean(title) || clean(fallback) || "page";
  return isPortableArchiveSegment(name) ? name : `_${name}`;
}

/** Option labels travel across databases. Cells tied to non-portable identities are reported by the importer. */
function portableCell(prop: DatabaseProperty, value: CellValue): unknown {
  const label = (id: string) => prop.config.options?.find((option) => option.id === id)?.name;
  switch (prop.type) {
    case "select":
    case "status":
      return label(value as string);
    case "multi_select": {
      const labels = (value as string[]).map(label);
      return labels.includes(undefined) ? undefined : labels;
    }
    case "person":
    case "relation":
    case "file":
    case "plugin":
      return undefined;
    default:
      return value;
  }
}

/**
 * Zip of pages in Markdown: each page is "Titre.md" with its subpages in a "Titre/" folder,
 * databases are "Titre.csv" (+ .json) with their rows as pages, attached files go in "fichiers/".
 * Only pages the user can read are included.
 */
export async function exportPagesZip(
  db: Db,
  { dataDir, appUrl }: { dataDir: string; appUrl: string },
  userId: string,
  roots: PageMeta[],
  /** Runs a read that computes formulas, once whoever exports has been checked anew (database-reads.ts). */
  inTurn: <T>(read: () => T) => Promise<T>,
  mobile?: ReturnType<typeof mobileExport>,
  scope: "page" | "workspace" = "page",
) {
  /** The pages read for it besides those in it: the content of synced blocks. */
  const blocks = new Set<string>();
  /** The related databases, with what gave access to them (`CanRead.grants`). */
  const databasesRead = new Map<string, boolean | string>();
  const checkReferences = () => {
    if (mobile && blocks.size + databasesRead.size > mobile.pages) mobile.tooLarge();
  };
  const all = new Map<string, PageMeta>();
  for (const root of roots) {
    all.set(root.id, root);
    const scan = mobile && scope === "page" ? { scanLimit: mobile.pages - all.size, onLimit: mobile.tooLarge } : undefined;
    for (const p of listDescendants(db, root.id, scan)) all.set(p.id, p);
  }
  // A page shared alone can sit under a page the user can't open: its subtree is cut there.
  // The content of synced blocks is written in the pages that show them, not as pages of its own.
  const role = pageRolesForReaders(db, [userId], all.keys());
  const readable = new Map([...all].filter(([id, p]) => p.kind !== "block" && role(userId, id)));
  const children = new Map<string | null, PageMeta[]>();
  const rootIds = new Set(roots.map((r) => r.id));
  for (const p of readable.values()) {
    const parent = rootIds.has(p.id) || !p.parentId || !readable.has(p.parentId) ? null : p.parentId;
    if (parent === null && !rootIds.has(p.id)) continue;
    children.set(parent, [...(children.get(parent) ?? []), p]);
  }

  // Paths, without clashes between siblings with the same title.
  const paths = new Map<string, string>();
  const pathKey = (name: string) => name.normalize("NFC").toLowerCase();
  const primaryFolder = "nibloft-files";
  const isSurface = (p: PageMeta) => p.pageType === "notebook" || p.pageType === "whiteboard";
  const connected = [...(children.get(null) ?? [])];
  for (const page of connected) for (const child of children.get(page.id) ?? []) connected.push(child);
  const containsSurfaces = connected.some(isSurface);
  const containsFilePages = connected.some((p) => p.pageType === "file");
  const mixedWorkspace = scope === "workspace" && !containsSurfaces && containsFilePages && connected.some((p) => p.pageType !== "file");
  const portable = containsSurfaces || mixedWorkspace;
  const attachmentFolder = portable ? SURFACE_ASSET_FOLDER : t("export.filesFolder");
  const place = (parentDir: string, list: PageMeta[]) => {
    const reserved = parentDir
      ? []
      : [
          ...(containsFilePages || portable ? [FILE_INTERCHANGE_MANIFEST, primaryFolder, pathKey(attachmentFolder)] : []),
          ...(portable ? [SURFACE_ASSET_MANIFEST] : []),
        ];
    const used = new Set(reserved);
    for (const p of list) {
      if (mixedWorkspace && p.template) continue;
      const base = safeName(p.title);
      const names = (name: string) =>
        p.kind === "database" ? [name, `${name}.csv`, `${name}.json`] : [name, `${name}.md`, ...(isSurface(p) ? [name + SURFACE_ARCHIVE_SUFFIX] : [])];
      let name = base;
      for (let i = 2; names(name).some((entry) => used.has(pathKey(entry))); i++) name = `${base} (${i})`;
      for (const entry of names(name)) used.add(pathKey(entry));
      const dir = parentDir ? `${parentDir}/${name}` : name;
      // Count only entries connected to a readable root, before loading their contents.
      if (mobile && paths.size >= mobile.pages) mobile.tooLarge();
      paths.set(p.id, dir);
      place(dir, children.get(p.id) ?? []);
    }
  };
  place("", children.get(null) ?? []);

  const ids = [...paths.keys()];
  if (mobile && ids.length) {
    const size = db.get<{ bytes: number }>(sql`
      SELECT coalesce(sum(coalesce(length(cast(content_json AS blob)), 0) + coalesce(length(cast(props AS blob)), 0)), 0) AS bytes
      FROM pages WHERE ${inArray(pages.id, ids)}
    `)!;
    if (size.bytes > 32 * 1024 * 1024) mobile.tooLarge();
  }
  const filePageIds = ids.filter((id) => !isTypedPage(readable.get(id)!));
  const fileQuery = db.select().from(attachments).where(inArray(attachments.pageId, filePageIds));
  const files = !filePageIds.length ? [] : mobile ? fileQuery.limit(mobile.attachments + 1).all() : fileQuery.all();
  if (mobile && files.length > mobile.attachments) mobile.tooLarge();
  for (const f of files) mobile?.countBytes(f.size);
  const filePaths = new Map(
    files.map((f) => [f.id, `${attachmentFolder}/${containsFilePages || portable ? f.id : f.id.slice(0, 8)}-${safeName(f.filename, t("export.file"))}`]),
  );
  const content = new Map(
    (ids.length ? db.select({ id: pages.id, json: pages.contentJson, props: pages.props }).from(pages).where(inArray(pages.id, ids)).all() : []).map((r) => [
      r.id,
      r,
    ]),
  );

  const zip = new yazl.ZipFile();
  const stream = zip.outputStream as Readable;
  const sources = zipSources(zip);
  const addText = (content: string, name: string) => {
    const bytes = Buffer.from(content);
    mobile?.countBytes(bytes.length, true);
    zip.addBuffer(bytes, name);
  };
  /** Anew for each read: between them the export waits, and access may end. */
  const canReadDatabases = (): CanRead => {
    const { row, grants, part, page, knows } = canReadAs(db, userId);
    const opens = (id: string) => {
      const given = grants(id);
      if (!given) return false;
      databasesRead.set(id, given);
      checkReferences();
      return true;
    };
    return Object.assign(opens, { row, grants, part, page, knows });
  };
  const readsBlock = canReadSynced(db, userId);
  const canReadBlock = (id: string) => {
    if (!readsBlock(id)) return false;
    blocks.add(id);
    checkReferences();
    return true;
  };
  const documents = new Map<string, ProseMirrorNode>();
  for (const [id, row] of content) {
    if (row.json && !isTypedPage(readable.get(id)!)) documents.set(id, inlineSyncedBlocks(db, row.json as ProseMirrorNode, canReadBlock));
  }
  const entries: ((shown: ShownLinks) => void)[] = [];
  const primaryPdfs = new Map(
    ids
      .filter((id) => readable.get(id)!.pageType === "file")
      .map((id) => {
        const original = getOriginalPdf(db, id);
        const name = `${primaryFolder}/${original.id}-${safeName(path.win32.basename(original.filename).replace(/\.pdf$/i, ""), "original")}.pdf`;
        if (portable) filePaths.set(original.id, name);
        return [id, { original, name }];
      }),
  );
  const originals: { entry: FileInterchangeEntry; original: ReturnType<typeof getOriginalPdf> }[] = [];
  const fileOf = (p: PageMeta) => `${paths.get(p.id)}.${p.kind === "database" ? "csv" : "md"}`;
  const relative = (from: string, to: string) => {
    const target = path.posix.relative(path.posix.dirname(from), to);
    return portable ? target.split("/").map(encodeURIComponent).join("/") : target;
  };
  const databases = new Map<string, DatabaseData>();
  const databaseOf = (id: string) => {
    let data = databases.get(id);
    if (!data) {
      const page = readable.get(id)!;
      if (mobile) checkDatabaseExport(db, id);
      databases.set(id, (data = loadDatabase(db, page, role(userId, id)!, canReadDatabases())));
    }
    return data;
  };

  // Computed first, one at a time: the formulas of a large one take turns with other requests.
  for (const p of readable.values()) {
    const id = p.kind === "database" ? p.id : p.kind === "row" ? p.parentId : null;
    if (!paths.has(p.id) || !id || !readable.has(id) || databases.has(id)) continue;
    await inTurn(() => {
      requireDatabase(db, userId, id, "viewer");
      return databaseOf(id);
    });
  }
  for (const p of readable.values()) {
    if (!paths.has(p.id)) continue;
    const file = fileOf(p);
    if (p.kind === "database") {
      const source = databaseOf(p.id);
      const data = mixedWorkspace ? { ...source, rows: source.rows.filter((row) => paths.has(row.id)) } : source;
      const csv = databaseCsv(data);
      const json = JSON.stringify(databaseJson(data), null, 2);
      entries.push(() => {
        addText(csv, file);
        addText(json, `${paths.get(p.id)}.json`);
      });
      continue;
    }
    const links = {
      file: (id: string) => (filePaths.has(id) ? relative(file, filePaths.get(id)!) : null),
      page: (id: string) => (paths.has(id) ? relative(file, fileOf(readable.get(id)!)) : null),
    };
    const meta: Record<string, unknown> = Object.assign(Object.create(null), {
      title: p.title || t("common.untitled"),
      icon: p.icon,
      created: p.createdAt.toISOString(),
      updated: p.updatedAt.toISOString(),
      nibloft_id: p.id,
    });
    const typed = isTypedPage(p);
    if (typed) meta.pageType = p.pageType;
    const overlapping: Record<string, string> = Object.create(null);
    const props: FileInterchangeEntry["props"] = [];
    const rowMeta = (row: DatabaseRow, data: Pick<DatabaseData, "properties" | "related" | "rollupTargets" | "people">) => {
      for (const prop of data.properties) {
        if (prop.type === "title") continue;
        const value = cellOf(prop, row);
        const text = exportText(prop, value, data, row.keys?.[prop.id]);
        if ((typed || portable) && (Object.hasOwn(meta, prop.name) || prop.name === "rowProperties" || prop.name === "pageType")) overlapping[prop.name] = text;
        else meta[prop.name] = text;
        if (p.pageType !== "file" || value == null || COMPUTED_TYPES.includes(prop.type)) continue;
        props.push({ name: prop.name, type: prop.type, value: portableCell(prop, value) });
      }
    };
    if (p.kind === "row" && p.parentId && readable.has(p.parentId)) {
      const data = databaseOf(p.parentId);
      const row = data.rows.find((r) => r.id === p.id);
      if (row) rowMeta(row, data);
    } else if (typed && p.kind === "row" && p.parentId) {
      // A row exported on its own can show the same cells as its directly shared page.
      const databaseId = p.parentId;
      const found = await inTurn(() => {
        const { role } = requireRow(db, userId, databaseId, p.id, "viewer");
        return getRowPage(db, databaseId, p.id) && readRow(db, userId, databaseId, p.id, role, canReadDatabases());
      });
      if (found) rowMeta(found.row, found);
    }
    let originalPath: string | undefined;
    if (p.pageType === "file") {
      const { original, name } = primaryPdfs.get(p.id)!;
      mobile?.countBytes(original.size);
      originalPath = name;
      originals.push({
        original,
        entry: {
          page: file,
          title: p.title,
          filename: original.filename,
          path: originalPath,
          sha256: original.sha256,
          size: original.size,
          ...(props.length ? { props } : {}),
        },
      });
    }
    if (Object.keys(overlapping).length) meta.rowProperties = overlapping;
    entries.push(({ label, items }) => {
      let body = typed
        ? t("export.typedPageStub")
        : toMarkdown(documents.get(p.id), {
            ...links,
            pageTitle: label,
            // An item that isn't in the export stays a link, by its address.
            address: (id) => (items[id] ? `${appUrl}/page/${id}` : null),
          });
      if (originalPath) {
        const url = portable ? relative(file, originalPath) : relative(file, originalPath).split("/").map(encodeURIComponent).join("/");
        body = `[${t("export.fileOriginal")}](<${url}>)`;
      }
      addText(`${frontMatter(meta)}\n# ${p.title || t("common.untitled")}\n\n${body}\n`, file);
    });
  }
  // Read one after the other while the zip is written, from the data folder or the bucket. A file gone missing is
  // left empty.
  const store = fileStore(dataDir);
  for (const f of portable ? [] : files) {
    entries.push(() => sources.addStream(filePaths.get(f.id)!, async () => (await store.open(f.id))?.stream ?? null));
  }
  // Snapshot required originals before sending headers. A missing or corrupt object fails the whole request even
  // if it occurs deep in a database. Staging also keeps a concurrent purge from cutting off the response.
  let staging: string | undefined;
  const cleanup = () => {
    if (staging) void fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  };
  const surfaces = ids.filter((id) => isSurface(readable.get(id)!));
  try {
    if (originals.length || portable) {
      const manifest = Buffer.from(JSON.stringify({ version: FILE_INTERCHANGE_VERSION, files: originals.map(({ entry }) => entry) }));
      if (manifest.length > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) {
        throw new HttpError(413, "file_manifest_too_large", t("fileImport.error.manifestTooLarge"));
      }
      const tmp = path.join(dataDir, "tmp");
      await fs.mkdir(tmp, { recursive: true });
      staging = await fs.mkdtemp(path.join(tmp, "export-"));
      for (const { original } of originals) await verifyOriginalPdf(store, original, path.join(staging, original.id));
      for (const [index, id] of surfaces.entries()) {
        const staged = path.join(staging, "surface-" + index + ".json");
        stageSurfaceArchive(db, userId, id, staged, mobile?.countBytes);
        entries.push(() => sources.addFile(staged, paths.get(id)! + SURFACE_ARCHIVE_SUFFIX));
      }
      // The root asset manifest also identifies a mixed workspace ZIP with no ordinary attachments or surface entries.
      if (mixedWorkspace || (containsSurfaces && files.length)) {
        const assets: SurfaceAssetEntry[] = [];
        for (const [index, attachment] of files.entries()) {
          const unavailable = () => new HttpError(409, "attachment_unavailable", t("error.fileBodyUnavailable"));
          const opened = await store.open(attachment.id);
          if (!opened || opened.size !== attachment.size) {
            opened?.stream.destroy();
            throw unavailable();
          }
          const staged = path.join(staging, "attachment-" + index);
          const hash = createHash("sha256");
          let size = 0;
          await pipeline(
            opened.stream,
            async function* (stream: AsyncIterable<Buffer>) {
              for await (const chunk of stream) {
                size += chunk.length;
                if (size > attachment.size) throw unavailable();
                hash.update(chunk);
                yield chunk;
              }
            },
            createWriteStream(staged, { flags: "wx", mode: 0o600 }),
          );
          const sha256 = hash.digest("hex");
          if (size !== attachment.size || (attachment.sha256 && attachment.sha256 !== sha256)) throw unavailable();
          const name = filePaths.get(attachment.id)!;
          assets.push({
            page: fileOf(readable.get(attachment.pageId)!),
            path: name,
            filename: attachment.filename.replace(/[\u0000-\u001f\u007f]/g, "_") || t("export.file"),
            mimeType: attachment.mimeType,
            size,
            sha256,
          });
          entries.push(() => sources.addFile(staged, name, { compress: false }));
        }
        const assetManifest = surfaceAssetManifest.parse({ version: SURFACE_ASSET_VERSION, assets });
        const bytes = Buffer.from(JSON.stringify(assetManifest));
        if (bytes.length > FILE_INTERCHANGE_MAX_MANIFEST_BYTES) {
          throw new HttpError(413, "file_manifest_too_large", t("fileImport.error.manifestTooLarge"));
        }
        mobile?.countBytes(bytes.length, true);
        entries.push(() => zip.addBuffer(bytes, SURFACE_ASSET_MANIFEST));
      }
      for (const { entry, original } of originals) {
        const staged = path.join(staging, original.id);
        entries.push(() => sources.addFile(staged, entry.path, { compress: false }));
      }
      if (originals.length) {
        mobile?.countBytes(manifest.length, true);
        entries.push(() => zip.addBuffer(manifest, FILE_INTERCHANGE_MANIFEST));
      }
    }
    // A revoked archive member, synced block or relation invalidates the prepared export.
    mobile?.authorize();
    const archiveIds = [...new Set([...ids, ...blocks])];
    const canStillRead = pageReader(db, userId, archiveIds);
    const { grants } = canReadAs(db, userId);
    if (archiveIds.some((id) => !canStillRead(id)) || [...databasesRead].some(([id, given]) => grants(id) !== given)) throw notFound();
    // A label is optional. Render it against current grants after staging, without adding it to the archive's page cap.
    const shown = documentLinks(db, userId, documents.values());
    for (const addEntry of entries) addEntry(shown);
  } catch (error) {
    cleanup();
    throw error;
  }
  stream.once("close", cleanup).once("end", cleanup);
  zip.end();
  return { stream, hasFileManifest: originals.length > 0 };
}
