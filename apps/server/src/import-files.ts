import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { eq } from "drizzle-orm";
import yauzl from "yauzl";
import mammoth from "mammoth";
import { FILE_IMPORT_DETAILS_MAX, t, type CellValue, type FileImportJob, type NotionImportDetail, type PageTitleLookup } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import type { Db, DbLike } from "./db/index.js";
import { attachments, databaseProperties, databaseViews, pages } from "./db/schema.js";
import { fileStore, holdFiles, type FileStore } from "./files.js";
import { readContent, writeInitialContent, type Collab, type ProseMirrorNode } from "./collab.js";
import { assertMayHaveChildren } from "./page-types.js";
import { importFileInterchange } from "./import-file-pages.js";
import { isSurfaceArchiveName } from "./surface-export.js";
import { importSurfaceWorkspace } from "./import-surface-workspace.js";
import { assertSurfaceArchiveSize, importSingleSurface, readSurfaceArchive, surfaceImportTarget, unsupportedSurfaceLayout } from "./surface-import.js";
import { HttpError, notFound } from "./http.js";
import { requirePageRole } from "./permissions.js";
import { nextPosition } from "./pages.js";
import { IMPORT_MAX_COLUMNS, IMPORT_MAX_ROWS, parseCsv, planImport, preparePageInsert } from "./import.js";
import { passageOf, type Simplified } from "./import-fit.js";
import { settleKeys } from "./item-keys.js";
import { recordChanges } from "./row-changes.js";
import { toMarkdown } from "./markdown.js";
import { withPageLinks } from "./item-links.js";
import { checkContent, ContentError, parseMarkdown, splitFrontMatter, titleHeading, type ImportedFile, type MarkdownLinks } from "./markdown-in.js";
import { parseHtml } from "./html-in.js";
import { readHtml } from "./html-tree.js";
import { beginStorageWrites, consumeStorage } from "./storage-quota.js";

/** The job, with what only the server keeps: who started it and the pages it made at the top (for undoing it). */
export type FileImportServerJob = FileImportJob & { userId: string; parentId: string | null; created: string[] };

/** A file of the import, written to a temporary folder until the import is over. */
export interface SourceFile {
  /** Its path in the import ("Vault/Notes/Idea.md"), with "/" between folders. */
  path: string;
  size: number;
  /** Where its bytes are on disk. */
  disk: string;
}

export interface ImportLimits {
  /** Largest file taken from an archive (the limit of attached files). */
  maxFileBytes: number;
  /** All the files of the archives together, once uncompressed: stops archives that grow beyond reason. */
  maxTotalBytes: number;
  /** Files in the archives together. */
  maxEntries: number;
}

export interface FileImportOptions {
  db: Db;
  collab: Collab;
  dataDir: string;
  /** This server's address: links to its pages become links to pages again. Left out where the files are of another one. */
  appUrl?: string;
  /** Private store supplied by a caller that owns its storage, such as a scoped restore drill. */
  store?: FileStore;
  /** The files sent: each a page, a database (CSV), a file, or an archive (zip) of them. */
  uploads: { name: string; disk: string; size: number }[];
  /** Folder where archives are unpacked; removed by the caller. */
  workDir: string;
  limits: ImportLimits;
  workspaceId: string;
  parentId: string | null;
  userId: string;
  /** For the change record: one operation, whatever the files hold. */
  change: ChangeContext;
  job: FileImportServerJob;
  log?: (message: string, data?: Record<string, unknown>) => void;
  authorize?: (tx: DbLike) => void;
  authorizePortable?: (tx: DbLike) => void;
  /** Persist inside the publication transaction and optionally return a callback for the live room after commit. */
  writeDocument?: (id: string, doc: ProseMirrorNode, append: boolean, tx: DbLike) => (() => void) | void;
}

const PAGE_EXT = new Set([".md", ".markdown", ".txt", ".html", ".htm", ".docx"]);
const MAX_TEXT_BYTES = 5 * 1024 * 1024;
const MAX_WORD_BYTES = 100 * 1024 * 1024;
const MAX_NODES = 100_000;
/** Tags read of an HTML file: each takes about a thousand times its size in memory, and a page holds fewer blocks. */
const MAX_HTML_TAGS = 300_000;
/** Longest text kept of the blocks past the size of a page when the file itself is attached: a longer one is slow to open. */
const MAX_REST = 200_000;
/** Folders and files tools keep for themselves: their settings, the trash, the system's files. */
const SKIPPED = /(^|\/)(__MACOSX|\.obsidian|\.trash|\.git|\.vscode|\.idea|node_modules|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)|(^|\/)\._/i;

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".heic": "image/heic",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".excalidraw": "application/json",
  ".canvas": "application/json",
};
const mimeOf = (name: string) => MIME[path.extname(name).toLowerCase()] ?? "application/octet-stream";
const EXT_OF_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
};

/** A file or folder's name as a title: without its extension, nor the id other tools add to it ("Page 0123…cdef"). */
export function cleanName(name: string, isFile: boolean): string {
  const base = isFile ? name.replace(/\.[^./]{1,10}$/, "") : name;
  return base
    .replace(/_all$/, "")
    .replace(/(?<!\s)\s+[0-9a-f]{32}$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A path inside an archive, made safe: "/" between folders, none going above the archive or to the root of a disk. */
export function safeEntryPath(raw: string): string | null {
  const p = raw.replace(/\\/g, "/");
  if (p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.includes("\0")) return null;
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length ? parts.join("/") : null;
}

const decodeName = (raw: Buffer, utf8: boolean) => {
  if (utf8) return raw.toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return raw.toString("latin1");
  }
};

type ArchiveState = { total: number; entries: number; nested: number };

function countArchiveEntries(state: ArchiveState, count: number, limits: ImportLimits) {
  state.entries += count;
  if (state.entries > limits.maxEntries) throw new ImportLimitError(t("fileImport.error.tooManyFiles", { max: limits.maxEntries }));
}

/**
 * Unpacks an archive into `workDir`, entry by entry, counting the bytes really written: an archive cannot claim
 * small sizes and grow beyond the limits. Entries are stored under numbered names, never under their own path.
 */
async function unzip(
  file: string,
  prefix: string,
  workDir: string,
  limits: ImportLimits,
  state: ArchiveState,
  note: (what: string, detail?: NotionImportDetail) => void,
): Promise<SourceFile[]> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(file, { lazyEntries: true, decodeStrings: false, autoClose: true, strictFileNames: false, validateEntrySizes: true }, (err, z) =>
      err || !z ? reject(err ?? new Error("zip")) : resolve(z),
    ),
  );
  const out: SourceFile[] = [];
  const nested: { disk: string; path: string }[] = [];
  let entryNumber = state.entries;
  await new Promise<void>((resolve, reject) => {
    zip.on("error", reject);
    zip.on("end", resolve);
    try {
      countArchiveEntries(state, zip.entryCount, limits);
    } catch (e) {
      reject(e);
      return;
    }
    zip.on("entry", (entry: yauzl.Entry) => {
      const raw = decodeName(entry.fileName as unknown as Buffer, (entry.generalPurposeBitFlag & 0x800) !== 0);
      const name = raw.endsWith("/") ? null : safeEntryPath(raw);
      if (!name) {
        if (!raw.endsWith("/")) note("unsafePath", { where: raw.slice(0, 300) });
        zip.readEntry();
        return;
      }
      const full = prefix ? `${prefix}/${name}` : name;
      if (isSurfaceArchiveName(full)) {
        reject(unsupportedSurfaceLayout());
        return;
      }
      if (SKIPPED.test(full)) {
        zip.readEntry();
        return;
      }
      if (entry.uncompressedSize > limits.maxFileBytes) {
        note("fileTooLarge", { where: full });
        zip.readEntry();
        return;
      }
      zip.openReadStream(entry, (err, stream) => {
        if (err || !stream) {
          note("unreadable", { where: full });
          zip.readEntry();
          return;
        }
        const disk = path.join(workDir, `e${entryNumber++}`);
        const sink = fs.createWriteStream(disk);
        let size = 0;
        let failed: Error | null = null;
        stream.on("data", (chunk: Buffer) => {
          size += chunk.length;
          state.total += chunk.length;
          if (state.total > limits.maxTotalBytes) {
            failed = new ImportLimitError(t("fileImport.error.tooLarge", { max: Math.round(limits.maxTotalBytes / 1024 / 1024) }));
            stream.destroy();
            sink.destroy();
          }
        });
        stream.on("error", (e) => {
          failed ??= e;
          sink.destroy();
        });
        sink.on("error", (e) => {
          failed ??= e;
          stream.destroy();
        });
        stream.pipe(sink);
        const done = () => {
          if (failed instanceof ImportLimitError) return reject(failed);
          if (failed) {
            note("unreadable", { where: full });
            fs.rmSync(disk, { force: true });
          } else if (/\.zip$/i.test(full) && state.nested < 20) {
            // Exports split in parts are archives inside the archive: their files go in the same folder.
            state.nested++;
            nested.push({ disk, path: full.split("/").slice(0, -1).join("/") });
          } else out.push({ path: full, size, disk });
          zip.readEntry();
        };
        sink.on("close", done);
      });
    });
    zip.readEntry();
  }).finally(() => zip.close());
  for (const n of nested) {
    try {
      out.push(...(await unzip(n.disk, n.path, workDir, limits, state, note)));
    } catch (e) {
      if (e instanceof ImportLimitError || e instanceof HttpError) throw e;
      note("unreadable", { where: n.path || path.basename(n.disk) });
    }
  }
  return out;
}

export class ImportLimitError extends Error {}

/** Checks the central directory before any Word document is converted or any page is created. */
async function wordEntries(file: SourceFile, limits: ImportLimits, state: ArchiveState): Promise<Map<string, yauzl.Entry>> {
  const zip = await yauzl.openPromise(file.disk, { lazyEntries: true, autoClose: false, validateEntrySizes: true });
  try {
    countArchiveEntries(state, zip.entryCount, limits);
    const entries = new Map<string, yauzl.Entry>();
    let total = 0;
    const tooLarge = () => new ImportLimitError(t("fileImport.error.wordTooLarge", { name: file.path }));
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      total += entry.uncompressedSize;
      state.total += entry.uncompressedSize;
      if (entry.uncompressedSize > limits.maxFileBytes || total > MAX_WORD_BYTES || state.total > limits.maxTotalBytes) throw tooLarge();
      if ((/\.(xml|rels)$/i.test(name) || name === "mammoth/style-map") && entry.uncompressedSize > MAX_TEXT_BYTES) throw tooLarge();
      if (!name.endsWith("/")) entries.set(name, entry);
    }
    return entries;
  } finally {
    zip.close();
  }
}

async function convertWord(file: SourceFile, entries: Map<string, yauzl.Entry>, options: Parameters<typeof mammoth.convertToHtml>[1]) {
  const zip = await yauzl.openPromise(file.disk, { lazyEntries: true, autoClose: false, validateEntrySizes: true });
  try {
    let remaining = MAX_WORD_BYTES;
    // Mammoth accepts a custom ZIP reader at runtime. Use the same entries and size checks for every read.
    const input = {
      file: {
        exists: (name: string) => entries.has(name),
        async read(name: string, encoding?: string) {
          const entry = entries.get(name);
          if (!entry) throw new Error("Missing Word archive entry");
          // A document can refer to the same image many times.
          if (entry.uncompressedSize > remaining || (encoding && entry.uncompressedSize > MAX_TEXT_BYTES))
            throw new ImportLimitError(t("fileImport.error.wordTooLarge", { name: file.path }));
          remaining -= entry.uncompressedSize;
          const chunks: Buffer[] = [];
          for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
          const data = Buffer.concat(chunks, entry.uncompressedSize);
          return encoding ? new TextDecoder(encoding).decode(data) : data;
        },
      },
    };
    return await mammoth.convertToHtml(input as unknown as Parameters<typeof mammoth.convertToHtml>[0], options);
  } finally {
    zip.close();
  }
}

/** A page, database or folder of the import, as the tree of pages it becomes. */
interface ImportNode {
  name: string;
  kind: "page" | "database" | "folder";
  /** The page's own file (Markdown, HTML, Word, text). */
  file?: SourceFile;
  /** The database's rows. */
  csv?: SourceFile;
  /** Other paths that stand for this node (the short CSV beside the full "_all" one). */
  aliases?: string[];
  children: ImportNode[];
  /** Files of the folder this node stands for that are neither pages nor databases. */
  assets: SourceFile[];
  /** The folder it stands for, if any ("Vault/Notes"). */
  dir?: string;
  isRow?: boolean;
  // Filled when the page is made.
  pageId?: string;
  title?: string;
  rowValues?: { title: string; values: Record<string, CellValue> };
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The files as a tree: folders become pages; "Page.md" beside a "Page/" folder is that folder's page, "Table.csv" beside "Table/" a database with its rows. */
export function buildTree(files: SourceFile[]): ImportNode[] {
  const dirs = new Map<string, { files: SourceFile[]; subdirs: Set<string> }>();
  const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  const ensure = (d: string) => {
    let x = dirs.get(d);
    if (!x) {
      dirs.set(d, (x = { files: [], subdirs: new Set() }));
      if (d) ensure(dirOf(d)).subdirs.add(d);
    }
    return x;
  };
  ensure("");
  for (const f of files) ensure(dirOf(f.path)).files.push(f);

  const build = (dir: string): { nodes: ImportNode[]; assets: SourceFile[] } => {
    const entry = dirs.get(dir)!;
    const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
    const stem = (p: string) => base(p).replace(/\.[^.]+$/, "");
    const pageFiles = new Map<string, SourceFile>();
    const csvs = new Map<string, SourceFile>();
    const others: SourceFile[] = [];
    for (const f of entry.files) {
      const ext = path.extname(f.path).toLowerCase();
      if (PAGE_EXT.has(ext)) {
        const key = stem(f.path).toLowerCase();
        // Two files for one page (Page.md and Page.html): the first one read.
        if (!pageFiles.has(key)) pageFiles.set(key, f);
        else others.push(f);
      } else if (ext === ".csv") csvs.set(stem(f.path).toLowerCase(), f);
      else others.push(f);
    }
    // Exports with "Table.csv" and "Table_all.csv": the full one, links to either leading to it.
    const csvAliases = new Map<string, string[]>();
    for (const [key, f] of [...csvs]) {
      if (key.endsWith("_all")) {
        const short = key.slice(0, -4);
        const other = csvs.get(short);
        if (other) csvAliases.set(short, [other.path]);
        csvs.delete(key);
        csvs.set(short, f);
      }
    }
    // The JSON a CSV comes with (Nibloft's exports): the CSV is enough.
    const assets = others.filter((f) => !(path.extname(f.path).toLowerCase() === ".json" && csvs.has(stem(f.path).toLowerCase())));
    const nodes: ImportNode[] = [];
    const usedPages = new Set<string>();
    const usedCsvs = new Set<string>();
    for (const sub of entry.subdirs) {
      const key = base(sub).toLowerCase();
      const inner = build(sub);
      const csv = csvs.get(key);
      const own = pageFiles.get(key);
      if (csv && !usedCsvs.has(key)) {
        usedCsvs.add(key);
        nodes.push({
          name: cleanName(base(sub), false),
          kind: "database",
          csv,
          aliases: csvAliases.get(key),
          children: inner.nodes,
          assets: inner.assets,
          dir: sub,
        });
      } else if (own && !usedPages.has(key)) {
        usedPages.add(key);
        nodes.push({ name: cleanName(base(sub), false), kind: "page", file: own, children: inner.nodes, assets: inner.assets, dir: sub });
      } else {
        // A folder note: "Folder/Folder.md" is the folder's page.
        const noteAt = inner.nodes.findIndex((n) => n.kind === "page" && n.file && !n.dir && stem(n.file.path).toLowerCase() === key);
        const folderNote = noteAt >= 0 ? inner.nodes.splice(noteAt, 1)[0]! : null;
        nodes.push({
          name: cleanName(base(sub), false),
          kind: folderNote ? "page" : "folder",
          ...(folderNote ? { file: folderNote.file } : {}),
          children: inner.nodes,
          assets: inner.assets,
          dir: sub,
        });
      }
    }
    for (const [key, f] of pageFiles)
      if (!usedPages.has(key)) nodes.push({ name: cleanName(base(f.path), true), kind: "page", file: f, children: [], assets: [] });
    for (const [key, f] of csvs)
      if (!usedCsvs.has(key))
        nodes.push({
          name: cleanName(base(f.path), true).replace(/_all$/, ""),
          kind: "database",
          csv: f,
          aliases: csvAliases.get(key),
          children: [],
          assets: [],
        });
    nodes.sort((a, b) => collator.compare(a.name, b.name));
    // A folder holding nothing to import stays out.
    return { nodes: nodes.filter((n) => n.kind !== "folder" || n.children.length || n.assets.length), assets };
  };
  const top = build("");
  // Files at the top with no page of their own: in a page named after nothing would be odd, they are kept apart.
  return top.assets.length ? [...top.nodes, { name: "", kind: "folder", children: [], assets: top.assets, dir: "" }] : top.nodes;
}

/** Reads the files sent (unpacking archives) as the files of the import. */
async function readUploads(o: FileImportOptions, note: (what: string, detail?: NotionImportDetail) => void) {
  const state = { total: 0, entries: 0, nested: 0 };
  const roots: { name: string; files: SourceFile[]; archive: boolean }[] = [];
  const word = new Map<SourceFile, Map<string, yauzl.Entry>>();
  for (const up of o.uploads) {
    const name = up.name.replace(/[\\/]/g, "_");
    let files: SourceFile[];
    const archive = /\.zip$/i.test(name);
    if (archive) {
      try {
        files = await unzip(up.disk, "", o.workDir, o.limits, state, note);
      } catch (e) {
        if (e instanceof ImportLimitError || e instanceof HttpError) throw e;
        note("unreadable", { where: name });
        files = [];
      }
    } else files = [{ path: name, size: up.size, disk: up.disk }];
    for (const file of files) {
      if (path.extname(file.path).toLowerCase() !== ".docx") continue;
      try {
        word.set(file, await wordEntries(file, o.limits, state));
      } catch (e) {
        if (e instanceof ImportLimitError) throw e;
        note("unreadable", { where: file.path });
      }
    }
    roots.push({ name: archive ? cleanName(name, true) : name, files, archive });
    o.job.done++;
  }
  return { roots, word };
}

const readText = (f: SourceFile) => {
  const buf = fs.readFileSync(f.disk);
  return (buf.length > MAX_TEXT_BYTES ? buf.subarray(0, MAX_TEXT_BYTES) : buf).toString("utf8").replace(/^﻿/, "");
};

/** The text of an HTML file, up to the last tag that is read. */
const readHtmlText = (f: SourceFile) => {
  const html = readText(f);
  let at = -1;
  for (let tags = 0; tags <= MAX_HTML_TAGS; tags++) if ((at = html.indexOf("<", at + 1)) < 0) return { html, cut: false };
  return { html: html.slice(0, at), cut: true };
};

const EMOJI = /^\p{Extended_Pictographic}/u;

/** Imports files (pages in Markdown, HTML, Word or text, databases in CSV, archives of them) into a space, in the background. */
export async function runFileImport(o: FileImportOptions): Promise<void> {
  const { db, job } = o;
  const report = job.report;
  const log = o.log ?? (() => {});
  const noted = new Set<string>();
  const note = (what: string, detail?: NotionImportDetail) => {
    if (detail) {
      const key = JSON.stringify([what, detail.where, detail.item ?? "", detail.info ?? ""]);
      if (noted.has(key)) return;
      noted.add(key);
      const list = (report.details[what] ??= []);
      if (list.length < FILE_IMPORT_DETAILS_MAX) list.push(detail);
    }
    report.notes[what] = (report.notes[what] ?? 0) + 1;
  };
  const step = (phase: string, total: number) => {
    log(`File import: ${phase}`, { total });
    Object.assign(job, { phase, done: 0, total });
  };

  // --- 1. The files, archives unpacked ----------------------------------------------------------
  step("read", o.uploads.length);
  if (o.uploads.some(({ name }) => isSurfaceArchiveName(name))) {
    if (o.uploads.length !== 1) throw unsupportedSurfaceLayout();
    const target = { userId: o.userId, workspaceId: o.workspaceId, parentId: o.parentId };
    surfaceImportTarget(db, target);
    const upload = o.uploads[0]!;
    assertSurfaceArchiveSize(upload.size);
    const archive = readSurfaceArchive(fs.readFileSync(upload.disk));
    const page = recordChanges(
      db,
      o.change,
      () => {
        (o.authorizePortable ?? o.authorize)?.(db);
        return importSingleSurface(db, target, archive);
      },
      { immediate: true },
    );
    job.created.push(page.id);
    report[page.kind === "row" ? "rows" : "pages"]++;
    Object.assign(job, { phase: "pages", total: 1, done: 1 });
    return;
  }
  const interchange = await importFileInterchange(o, note);
  if (interchange === true) return;
  if (interchange) return importSurfaceWorkspace(o, interchange, markdownDoc, note);
  if (o.parentId && requirePageRole(db, o.userId, o.parentId, "editor").page.kind !== "page") throw notFound();
  const { roots, word } = await readUploads(o, note);
  const top: ImportNode[] = [];
  for (const root of roots) {
    const nodes = buildTree(root.files);
    // An archive holding one page (with its subpages) is that page; otherwise a page named after the archive holds them.
    if (!root.archive || nodes.length === 1) top.push(...nodes);
    else if (nodes.length) top.push({ name: root.name, kind: "folder", children: nodes, assets: [] });
  }
  // Loose files at the top of an archive or sent alone: under a page of their own.
  for (const n of top) if (n.kind === "folder" && !n.name) n.name = t("fileImport.filesPage");

  const allFiles = roots.flatMap((r) => r.files);
  // Where each file is linked from: paths as written in the archive (or the file's name when sent alone).
  const byPath = new Map<string, { node?: ImportNode; file?: SourceFile }>();
  // Of the pages that texts link to: a link holds only the id of its page.
  const titles = new Map<string, string>();
  const byName = new Map<string, { node?: ImportNode; file?: SourceFile }[]>();
  const key = (p: string) => p.normalize("NFC").toLowerCase();
  const addName = (name: string, target: { node?: ImportNode; file?: SourceFile }) => {
    const k = key(name);
    const list = byName.get(k) ?? [];
    list.push(target);
    byName.set(k, list);
  };
  const visit = (n: ImportNode, rows = false) => {
    if (rows) n.isRow = true;
    if (n.file) byPath.set(key(n.file.path), { node: n });
    if (n.csv) byPath.set(key(n.csv.path), { node: n });
    for (const a of n.aliases ?? []) byPath.set(key(a), { node: n });
    if (n.dir) byPath.set(key(n.dir), { node: n });
    if (n.kind !== "folder" || n.dir) {
      addName(n.name, { node: n });
      if (n.file) addName(path.basename(n.file.path).replace(/\.[^.]+$/, ""), { node: n });
    }
    n.children.forEach((c) => visit(c, n.kind === "database"));
  };
  top.forEach((n) => visit(n));
  for (const f of allFiles) {
    if (byPath.has(key(f.path))) continue;
    byPath.set(key(f.path), { file: f });
    addName(path.basename(f.path), { file: f });
  }

  // --- 2. Pages, databases and rows, so links can point to them -------------------------------------------
  const count = (nodes: ImportNode[]): number => nodes.reduce((s, n) => s + 1 + count(n.children), 0);
  step("pages", count(top));

  const titleOf = (n: ImportNode): { title: string; icon: string | null } => {
    if (!n.file) return { title: n.name, icon: null };
    const ext = path.extname(n.file.path).toLowerCase();
    try {
      if (ext === ".md" || ext === ".markdown") {
        const { data, body } = splitFrontMatter(readText(n.file));
        const fmTitle = typeof data.title === "string" ? data.title.trim() : "";
        const first = body.split("\n").find((l) => l.trim()) ?? "";
        // Files of old Macs separate their lines with "\r" only.
        const h1 = first.split("\r").map(titleHeading).find(Boolean);
        const icon = typeof data.icon === "string" && EMOJI.test(data.icon.trim()) ? data.icon.trim().slice(0, 16) : null;
        // The title written in the file, else its name.
        return { title: fmTitle || h1 || n.name, icon };
      }
      if (ext === ".html" || ext === ".htm") {
        const dom = readHtml(readHtmlText(n.file).html);
        const iconText = dom.querySelector(".page-header-icon .icon")?.text.trim() ?? "";
        // As parseHtml finds it: the exported title, the <title>, or the first heading.
        const title = dom.querySelector(".page-title")?.text.trim() || dom.querySelector("title")?.text.trim() || dom.querySelector("h1")?.text.trim();
        return { title: title || n.name, icon: EMOJI.test(iconText) ? iconText.slice(0, 16) : null };
      }
    } catch {
      // Read again with its content, where a failure is noted.
    }
    return { title: n.name, icon: null };
  };

  const inserts: Partial<Record<"page" | "row", ReturnType<typeof preparePageInsert>>> = {};
  const insertPage = (tx: DbLike, n: ImportNode, parentId: string | null, kind: "page" | "row", position: number, props?: Record<string, CellValue>) => {
    const { title, icon } = titleOf(n);
    const id = randomUUID();
    n.pageId = id;
    n.title = (n.rowValues?.title ?? title).slice(0, 500);
    const insert = (inserts[kind] ??= preparePageInsert(tx, kind, o.workspaceId, o.userId));
    insert({ id, parentId, title: n.title, icon, position, ...(kind === "row" ? { props: props ?? {} } : {}) });
    if (!parentId || parentId === o.parentId) job.created.push(id);
    return id;
  };

  const createDatabase = (tx: DbLike, n: ImportNode, parentId: string | null) => {
    const id = randomUUID();
    tx.insert(pages)
      .values({
        id,
        kind: "database",
        workspaceId: o.workspaceId,
        parentId,
        title: n.name.slice(0, 500),
        position: nextPosition(tx, o.workspaceId, parentId),
        createdBy: o.userId,
      })
      .run();
    tx.insert(databaseViews)
      .values({ id: randomUUID(), databaseId: id, name: t("view.defaultTable"), type: "table", position: 0 })
      .run();
    n.pageId = id;
    n.title = n.name;
    if (!parentId || parentId === o.parentId) job.created.push(id);
    report.databases++;
    const csv = parseCsv(readText(n.csv!));
    if (n.csv!.size > MAX_TEXT_BYTES) note("truncated", { where: n.csv!.path });
    const header = csv[0] ?? [];
    const titleProp = {
      id: randomUUID(),
      name: (header[0]?.trim() || t("database.defaultTitle")).slice(0, 100),
      type: "title" as const,
      config: {},
      position: 0,
    };
    tx.insert(databaseProperties).values({ id: titleProp.id, databaseId: id, name: titleProp.name, type: "title", config: {}, position: 0 }).run();
    if (csv.length - 1 > IMPORT_MAX_ROWS) note("tooManyRows", { where: n.csv!.path, info: String(csv.length - 1) });
    const plan = planImport(tx, [titleProp], csv.length ? csv : [[titleProp.name]], { createColumns: true, canLink: () => false });
    const newIds = new Map<string, string>();
    plan.newColumns.forEach((c, i) => {
      const colId = randomUUID();
      newIds.set(`new:${c.index}`, colId);
      tx.insert(databaseProperties)
        .values({ id: colId, databaseId: id, name: c.name, type: c.type, config: c.config, position: i + 1 })
        .run();
    });
    for (const name of plan.ignored) note("columnIgnored", { where: n.csv!.path, item: name });
    const together = plan.newColumns[IMPORT_MAX_COLUMNS];
    if (together) note("truncated", { where: n.csv!.path, item: together.name, info: t("codeBlock.plainText") });
    for (const { row, column } of plan.cut) note("truncated", { where: n.csv!.path, item: `${plan.rows[row]!.title.slice(0, 80)} › ${column}` });
    // Rows, with the page of each one when the export has it (in the folder beside the CSV).
    const rowPages = new Map<string, ImportNode>();
    for (const c of n.children) if (c.kind === "page") rowPages.set(c.name.trim().toLowerCase(), c);
    const extra = [...n.children];
    plan.rows.forEach((row, position) => {
      const values = Object.fromEntries(Object.entries(row.values).map(([k, v]) => [newIds.get(k) ?? k, v]));
      const page = rowPages.get(row.title.trim().toLowerCase());
      if (page) {
        rowPages.delete(row.title.trim().toLowerCase());
        extra.splice(extra.indexOf(page), 1);
        page.rowValues = { title: row.title, values };
        insertPage(tx, page, id, "row", position, values);
      } else {
        const rowNode: ImportNode = { name: row.title, kind: "page", children: [], assets: [], isRow: true, rowValues: { title: row.title, values } };
        insertPage(tx, rowNode, id, "row", position, values);
      }
      report.rows++;
      job.done++;
    });
    // Pages of the folder that no row names: rows too, after the others.
    let position = plan.rows.length;
    for (const c of extra) {
      if (c.kind === "database") {
        // A database can't hold another one: it goes beside it.
        createDatabase(tx, c, parentId);
        continue;
      }
      insertPage(tx, c, id, "row", position++, {});
      report.rows++;
      job.done++;
      createChildren(tx, c);
    }
    for (const c of n.children) if (c.pageId && c.isRow && c.kind !== "database" && !extra.includes(c)) createChildren(tx, c);
    settleKeys(tx, id);
  };

  const createChildren = (tx: DbLike, n: ImportNode) => {
    for (const c of n.children) create(tx, c, n.pageId!);
  };

  const create = (tx: DbLike, n: ImportNode, parentId: string | null) => {
    if (n.kind === "database") {
      createDatabase(tx, n, parentId);
      job.done++;
      return;
    }
    insertPage(tx, n, parentId, "page", nextPosition(tx, o.workspaceId, parentId));
    report.pages++;
    job.done++;
    createChildren(tx, n);
  };
  recordChanges(
    db,
    o.change,
    () => {
      o.authorize?.(db);
      if (o.parentId) {
        const { page } = requirePageRole(db, o.userId, o.parentId, "editor");
        if (page.workspaceId !== o.workspaceId || page.kind !== "page") throw notFound();
        assertMayHaveChildren(page);
      }
      for (const n of top) create(db, n, o.parentId);
    },
    { immediate: true },
  );

  // --- 3. Contents, with the links between files resolved -------------------------------------------------
  const withContent: ImportNode[] = [];
  const collect = (n: ImportNode) => {
    if (n.pageId && (n.file || n.assets.length)) withContent.push(n);
    n.children.forEach(collect);
  };
  top.forEach(collect);
  step("content", withContent.length);

  // Each file is copied once per page that shows it (a file belongs to one page, for its permissions).
  const copies = new Map<string, ImportedFile>();
  // Conversion assigns URLs synchronously. Each batch reserves and stores its files before publishing their rows.
  const store = o.store ?? fileStore(o.dataDir);
  let toStore: { row: typeof attachments.$inferInsert; data: Buffer | null; disk?: string }[] = [];
  const rootsCreated = new Set(job.created);
  const checkPage = (tx: DbLike, pageId: string) => {
    o.authorize?.(tx);
    const { chain } = requirePageRole(tx, o.userId, pageId, "editor");
    // An editable page can still have moved outside the destination accepted for this import.
    for (const entry of chain) {
      if (entry.workspaceId !== o.workspaceId) break;
      if (entry.parentId === o.parentId && rootsCreated.has(entry.id)) return;
    }
    throw notFound();
  };
  const publishDocument = async (pageId: string, doc: ProseMirrorNode, append: boolean) => {
    const batch = toStore;
    toStore = [];
    copies.clear();
    const publish = () =>
      db.transaction(
        (tx) => {
          checkPage(tx, pageId);
          for (const { row } of batch) {
            consumeStorage(tx, { id: row.id, workspaceId: o.workspaceId, bytes: row.size });
            tx.insert(attachments).values(row).run();
          }
          if (o.writeDocument) return o.writeDocument(pageId, doc, append, tx);
          const current = append ? readContent(null, tx, pageId) : null;
          const content = current ? { ...current, content: [...(current.content ?? []), ...(doc.content ?? [])] } : doc;
          const json = writeInitialContent(tx, pageId, content);
          return () => o.collab.storeHooks.onStored?.(pageId, json);
        },
        { behavior: "immediate" },
      );
    if (!batch.length) {
      publish()?.();
      return;
    }
    const updateRoom = await holdFiles(
      batch.map(({ row }) => row.id),
      async () => {
        checkPage(db, pageId);
        const reservation = beginStorageWrites(
          db,
          { workspaceId: o.workspaceId, accountId: o.userId },
          batch.map(({ row }) => ({ id: row.id, bytes: row.size })),
        );
        const attempted: string[] = [];
        try {
          for (const { row, disk, data } of batch) {
            attempted.push(row.id);
            if (disk) {
              const tmp = store.tempPath();
              try {
                await fs.promises.copyFile(disk, tmp);
                if ((await store.putFile(row.id, tmp, row.mimeType)) !== row.size) throw new Error("Imported attachment size changed");
              } finally {
                await fs.promises.rm(tmp, { force: true });
              }
            } else await store.putBuffer(row.id, data!, row.mimeType);
          }
          return publish();
        } catch (error) {
          await Promise.allSettled(attempted.map((id) => store.remove(id)));
          throw error;
        } finally {
          reservation.close();
        }
      },
    );
    report.files += batch.length;
    updateRoom?.();
  };
  const saveFile = (pageId: string, name: string, mimeType: string, data: Buffer | null, disk?: string, cacheKey?: string): ImportedFile | null => {
    const ck = cacheKey ? `${pageId}\n${cacheKey}` : null;
    if (ck && copies.has(ck)) return copies.get(ck)!;
    const id = randomUUID();
    const size = disk ? fs.statSync(disk).size : data!.length;
    const filename = name.replace(/[\\/\r\n]/g, "_").slice(0, 255) || "file";
    toStore.push({ row: { id, pageId, filename, mimeType, size, createdBy: o.userId }, data, disk });
    const file = { url: `/api/attachments/${id}`, name: filename, size, mimeType };
    if (ck) copies.set(ck, file);
    return file;
  };
  const used = new Set<string>();

  const linksFor = (n: ImportNode): MarkdownLinks => {
    const from = n.file!.path;
    const resolve = (target: string, wiki: boolean): { node?: ImportNode; file?: SourceFile } | null => {
      let t = target.trim();
      if (!wiki) {
        // "C#.md" is that file when there is one, not a place in the file "C".
        if (!byPath.has(key(path.posix.normalize(path.posix.join(path.posix.dirname(from), t))))) t = t.split(/[?#]/, 1)[0]!;
        try {
          t = decodeURIComponent(t);
        } catch {
          // Kept as written.
        }
      }
      t = t.replace(/\\/g, "/").replace(/^\.\//, "");
      if (!t) return null;
      if (!wiki) {
        const joined = path.posix.normalize(path.posix.join(path.posix.dirname(from), t)).replace(/^\.\//, "");
        for (const candidate of [joined, `${joined}.md`, t, `${t}.md`]) {
          const hit = byPath.get(key(candidate));
          if (hit) return hit;
        }
      }
      // [[Name]], or a link by name only: the page or file with that name (the closest one when several have it).
      const name = t.split("/").pop()!;
      const hits = byName.get(key(name)) ?? byName.get(key(name.replace(/\.md$/i, ""))) ?? [];
      if (!hits.length) return null;
      if (hits.length === 1 || !t.includes("/")) return closest(hits);
      return hits.find((h) => key(h.node?.file?.path ?? h.file?.path ?? "").endsWith(key(t))) ?? closest(hits);
    };
    // Among pages or files with the same name: the one in the linking file's folder (or below it), then the shortest path.
    const closest = (hits: { node?: ImportNode; file?: SourceFile }[]) => {
      const dir = path.posix.dirname(from);
      const p = (h: { node?: ImportNode; file?: SourceFile }) => h.node?.file?.path ?? h.node?.dir ?? h.file?.path ?? "";
      const near = (h: { node?: ImportNode; file?: SourceFile }) => (dir === "." || p(h).startsWith(`${dir}/`) ? 0 : 1);
      return [...hits].sort((a, b) => near(a) - near(b) || p(a).length - p(b).length)[0]!;
    };
    return {
      page: (target, wiki) => {
        const hit = resolve(target, wiki);
        if (!hit?.node?.pageId) return null;
        report.links++;
        const title = hit.node.title || t("common.untitled");
        titles.set(hit.node.pageId, title);
        return { id: hit.node.pageId, title };
      },
      file: (target, wiki) => {
        const hit = resolve(target, wiki);
        if (hit?.file) {
          used.add(hit.file.path);
          if (hit.file.size > o.limits.maxFileBytes) {
            note("fileTooLarge", { where: from, item: hit.file.path });
            return null;
          }
          return saveFile(n.pageId!, path.basename(hit.file.path), mimeOf(hit.file.path), null, hit.file.disk, hit.file.path);
        }
        // A link to a page of the import is the caller's; anything else is a link to a file that isn't there.
        if (!hit?.node && (wiki || /\.\w{1,6}$/.test(target.split(/[?#]/, 1)[0]!))) note("linkMissing", { where: from, item: target.slice(0, 300) });
        return null;
      },
    };
  };

  for (const n of withContent) {
    const simplified: Simplified = (item) => note("truncated", { where: n.file!.path, item, info: t("codeBlock.plainText") });
    /** The file itself, at the end of its page: what couldn't be read of it is not lost. */
    const original = (): ProseMirrorNode[] => {
      if (n.file!.size > o.limits.maxFileBytes) return [];
      const { url, name, size, mimeType } = saveFile(n.pageId!, path.basename(n.file!.path), mimeOf(n.file!.path), null, n.file!.disk, n.file!.path)!;
      return [{ type: "fileAttachment", attrs: { url, name, size, mimeType } }];
    };
    try {
      let doc: ProseMirrorNode = { type: "doc", content: [] };
      /** Whether the page has only a part of the file: the file goes with it. */
      let cut = false;
      if (n.file) {
        const ext = path.extname(n.file.path).toLowerCase();
        const wordArchive = word.get(n.file);
        const links = linksFor(n);
        const htmlOptions = {
          links,
          simplified,
          dataFile: (mimeType: string, data: Buffer) => {
            const name = `image${EXT_OF_MIME[mimeType] ?? ""}`;
            if (data.length <= o.limits.maxFileBytes) return saveFile(n.pageId!, name, mimeType, data);
            note("fileTooLarge", { where: n.file!.path, item: name });
            return null;
          },
          note: (what: string, info?: string) => note(what, { where: n.file!.path, ...(info ? { info: info.slice(0, 300) } : {}) }),
        };
        if (ext === ".md" || ext === ".markdown") {
          doc = markdownDoc(n, readText(n.file), links, simplified);
          if (o.appUrl) doc = withPageLinks(db, o.userId, o.appUrl, doc);
        } else if (ext === ".txt") doc = textDoc(readText(n.file));
        else if (ext === ".html" || ext === ".htm") {
          const read = readHtmlText(n.file);
          cut = read.cut;
          doc = parseHtml(read.html, htmlOptions).doc;
        } else if (wordArchive) {
          const result = await convertWord(n.file, wordArchive, {
            convertImage: mammoth.images.imgElement(async (image) => {
              const data = await image.readAsBuffer();
              const file = htmlOptions.dataFile(image.contentType, data);
              return { src: file?.url ?? "" };
            }),
          });
          for (const m of result.messages) note(m.type === "warning" ? "wordFormatting" : "unreadable", { where: n.file.path, info: m.message.slice(0, 200) });
          doc = parseHtml(result.value, { ...htmlOptions, title: n.title ?? n.name }).doc;
        }
        const safe = safeDoc(doc, o.userId, simplified, n.file.size <= o.limits.maxFileBytes ? MAX_REST : Infinity, (id) => titles.get(id));
        cut ||= safe.cut || (n.file.size > MAX_TEXT_BYTES && ext !== ".docx");
        if (cut) note("truncated", { where: n.file.path });
        const content = cut || (ext === ".docx" && !wordArchive) ? [...safe.content, ...original()] : safe.content;
        await publishDocument(n.pageId!, { type: "doc", ...(content.length ? { content } : {}) }, false);
      }
    } catch (e) {
      toStore = [];
      copies.clear();
      if (e instanceof HttpError && e.code === "storage_limit") throw e;
      checkPage(db, n.pageId!);
      log("File import: a file couldn't be read", { file: n.file?.path, error: e instanceof Error ? e.message : String(e) });
      note("unreadable", { where: n.file?.path ?? n.name, info: e instanceof Error ? e.message.slice(0, 200) : undefined });
      const kept = n.file ? original() : [];
      if (kept.length) {
        await publishDocument(n.pageId!, { type: "doc", content: kept }, false).catch(() => {
          toStore = [];
          copies.clear();
        });
      }
    }
    job.done++;
    // Others are answered between two files: an import may hold thousands.
    await nextTurn();
  }
  // Files of a folder that no page shows: at the end of the folder's page, once every page has taken its own.
  for (const n of withContent) {
    if (!n.assets.length) continue;
    const leftover = n.assets.filter((f) => !used.has(f.path));
    const blocks: ProseMirrorNode[] = [];
    for (const f of leftover) {
      if (f.size > o.limits.maxFileBytes) {
        note("fileTooLarge", { where: f.path });
        continue;
      }
      used.add(f.path);
      const file = saveFile(n.pageId!, path.basename(f.path), mimeOf(f.path), null, f.disk, f.path)!;
      blocks.push(
        /^image\/(png|jpeg|gif|webp|avif)$/.test(file.mimeType)
          ? { type: "image", attrs: { src: file.url, alt: file.name } }
          : /^video\/(mp4|webm)$/.test(file.mimeType)
            ? { type: "video", attrs: { src: file.url } }
            : { type: "fileAttachment", attrs: { url: file.url, name: file.name, size: file.size, mimeType: file.mimeType } },
      );
    }
    if (blocks.length) {
      await publishDocument(n.pageId!, { type: "doc", content: blocks }, true);
    }
  }
  for (const f of allFiles) if (!used.has(f.path) && !byPath.get(key(f.path))?.node) note("fileUnused", { where: f.path });
}

/** A Markdown file as the editor's JSON: its front matter's tags as a line on top, its first heading left out when it is the title. */
function markdownDoc(n: Pick<ImportNode, "title" | "name">, src: string, links: MarkdownLinks, simplified?: Simplified): ProseMirrorNode {
  const { data, body } = splitFrontMatter(src);
  const lines = body.split("\n");
  const firstAt = lines.findIndex((l) => l.trim());
  const h1 = firstAt >= 0 ? titleHeading(lines[firstAt]!) : null;
  if (h1 && (!n.title || h1 === n.title.trim() || h1 === n.name.trim())) lines.splice(firstAt, 1);
  const doc = parseMarkdown(lines.join("\n"), { links, simplified });
  const tags = [data.tags, data.tag].flatMap((v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : [])).filter(Boolean);
  if (tags.length) {
    const line = tags.map((tag) => `#${tag.replace(/^#/, "")}`).join(" ");
    doc.content = [{ type: "paragraph", content: [{ type: "text", text: line }] }, ...(doc.content ?? [])];
  }
  return doc;
}

/** Plain text: a paragraph per block of lines, lines kept. */
function textDoc(src: string): ProseMirrorNode {
  const content = src
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .filter((p) => p.trim())
    .map((p) => ({
      type: "paragraph",
      content: p.split("\n").flatMap((line, i): ProseMirrorNode[] => [...(i ? [{ type: "hardBreak" }] : []), ...(line ? [{ type: "text", text: line }] : [])]),
    }));
  return { type: "doc", content };
}

const nodesIn = (node: ProseMirrorNode): number => (node.content ?? []).reduce((n, child) => n + nodesIn(child), 1);

/**
 * The content as the editor takes it: known blocks, safe addresses. Blocks past what a page holds are kept as plain text,
 * in Markdown, of at most `maxRest` characters; `cut` tells whether there was more.
 */
function safeDoc(doc: ProseMirrorNode, userId: string, simplified: Simplified, maxRest: number, pageTitle: PageTitleLookup) {
  let cut = false;
  const content: ProseMirrorNode[] = [];
  let left = MAX_NODES;
  let rest: ProseMirrorNode[] = [];
  const keepRest = () => {
    if (!rest.length) return;
    let text = toMarkdown({ type: "doc", content: rest }, { file: () => null, page: (id) => `/page/${id}`, pageTitle });
    rest = [];
    if (!text) return;
    if (text.length > maxRest) {
      cut = true;
      const line = text.lastIndexOf("\n", maxRest);
      text = text.slice(0, line > 0 ? line : maxRest).trimEnd();
    }
    content.push({ type: "codeBlock", attrs: { language: "plaintext" }, content: [{ type: "text", text }] });
    left -= 2;
    simplified(passageOf(text));
  };
  for (const block of doc.content ?? []) {
    const nodes = nodesIn(block);
    // Room is left for the text of the blocks after it.
    if (nodes + 5 <= left) {
      try {
        const checked = checkContent({ type: "doc", content: [block] }, userId, MAX_NODES).content!;
        keepRest();
        content.push(...checked);
        left -= nodes;
        continue;
      } catch (error) {
        if (!(error instanceof ContentError)) throw error;
      }
    }
    rest.push(block);
    // Each takes at least a character and an empty line: the ones after this would not be kept.
    if (rest.length * 3 > maxRest) {
      cut = true;
      break;
    }
  }
  // A page of many more blocks than are kept is not held in memory while it is stored.
  doc.content = [];
  keepRest();
  return { content, cut };
}

/** Moves what an import made to the trash. Pages moved elsewhere or already deleted since are left as they are. */
export function undoFileImport(db: DbLike, job: FileImportServerJob, userId: string, requireEdit = false): string[] {
  const trashed: string[] = [];
  const now = new Date();
  for (const id of job.created) {
    const page = db
      .select({ id: pages.id, deletedAt: pages.deletedAt, workspaceId: pages.workspaceId, parentId: pages.parentId })
      .from(pages)
      .where(eq(pages.id, id))
      .get();
    if (!page || page.deletedAt || page.workspaceId !== job.workspaceId || page.parentId !== job.parentId) continue;
    if (requireEdit) requirePageRole(db, userId, id, "editor");
    db.update(pages).set({ deletedAt: now, deletedBy: userId }).where(eq(pages.id, id)).run();
    trashed.push(id);
  }
  return trashed;
}
