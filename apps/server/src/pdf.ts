import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { HttpError } from "./http.js";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "./db/index.js";
import { attachments } from "./db/schema.js";
import type { AttachmentRow } from "./attachments.js";
import { fileStore, isFileId } from "./files.js";
import { inspectPdf, withDocumentTool } from "./document-tools.js";

/**
 * What the file reader needs to know about an attached file besides its bytes: its SHA-256 (annotations remember which
 * version of the file they were made on), the pages of a PDF, and small pictures of those pages. The pages are counted
 * and drawn by poppler (pdfinfo, pdftoppm), the tools that already read the text of PDFs for search; without them the
 * reader draws pages itself, so nothing here is needed.
 */

export const isPdf = (a: Pick<AttachmentRow, "mimeType" | "filename">) => a.mimeType === "application/pdf" || /\.pdf$/i.test(a.filename);

/** SHA-256 (hex) of a file on the disk. */
export async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const hashingByDatabase = new WeakMap<Db, Map<string, Promise<string | null>>>();

/**
 * The attachment's SHA-256, read from the file and kept the first time it is asked for (uploads have it already; files
 * brought by imports, copies or the desktop sync get it here). Null when the file is missing.
 */
export function attachmentSha256(db: Db, dataDir: string, a: Pick<AttachmentRow, "id" | "sha256">, expectedSize?: number): Promise<string | null> {
  if (a.sha256) return Promise.resolve(a.sha256);
  let hashing = hashingByDatabase.get(db);
  if (!hashing) {
    hashing = new Map();
    hashingByDatabase.set(db, hashing);
  }
  const jobs = hashing;
  let job = hashing.get(a.id);
  if (!job) {
    job = (async () => {
      const opened = await fileStore(dataDir).open(a.id);
      if (!opened) return null;
      if (expectedSize !== undefined && opened.size !== expectedSize) {
        opened.stream.destroy();
        return null;
      }
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of opened.stream as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (expectedSize !== undefined && size > expectedSize) return null;
        hash.update(chunk);
      }
      if (expectedSize !== undefined && size !== expectedSize) return null;
      const sha = hash.digest("hex");
      const saved = db
        .update(attachments)
        .set({ sha256: sha })
        .where(and(eq(attachments.id, a.id), isNull(attachments.sha256)))
        .returning()
        .get();
      return saved?.sha256 ?? db.select({ sha256: attachments.sha256 }).from(attachments).where(eq(attachments.id, a.id)).get()?.sha256 ?? null;
    })()
      .catch(() => null)
      .finally(() => jobs.delete(a.id));
    hashing.set(a.id, job);
  }
  return job;
}

type PageCount = number | null | "unavailable";
const counting = new Map<string, Promise<PageCount>>();
let pdfInfoMissing = false;
let pdfRendererMissing = false;

/** The pages of a PDF, counted with pdfinfo the first time and kept; null when it isn't a PDF or can't be counted. */
export async function pdfPageCount(db: Db, dataDir: string, a: AttachmentRow): Promise<number | null> {
  try {
    const count = await getPdfPageCount(db, dataDir, a);
    return typeof count === "number" ? count : null;
  } catch {
    return null;
  }
}

function getPdfPageCount(db: Db, dataDir: string, a: AttachmentRow): Promise<PageCount> {
  if (!isPdf(a) || !isFileId(a.id)) return Promise.resolve(null);
  if (a.pageCount !== null) return Promise.resolve(a.pageCount);
  if (pdfInfoMissing) return Promise.resolve("unavailable");
  const key = `${dataDir}\0${a.id}`;
  let job = counting.get(key);
  if (!job) {
    job = withDocumentTool((exec) =>
      fileStore(dataDir).withLocalFile(a.id, async (file) => {
        let count: number | null;
        try {
          ({ count } = await inspectPdf(exec, file));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
          pdfInfoMissing = true;
          return "unavailable";
        }
        if (count !== null) db.update(attachments).set({ pageCount: count }).where(eq(attachments.id, a.id)).run();
        return count;
      }),
    ).finally(() => counting.delete(key));
    counting.set(key, job);
  }
  return job;
}

/** Limits on the longest edge of a thumbnail; requests round up and cap at the largest size. */
const PAGE_IMAGE_WIDTHS = [160, 320, 640, 1280, 1920] as const;
type PageImageWidth = (typeof PAGE_IMAGE_WIDTHS)[number];

export function pageImageWidth(wanted: number): PageImageWidth {
  return PAGE_IMAGE_WIDTHS.find((w) => w >= wanted) ?? 1920;
}

/** Drawn pages are kept in `cache/pdf-pages` of the data folder: they can be deleted at any time (they are drawn again). */
export const pdfPageCacheDir = (dataDir: string) => path.join(dataDir, "cache", "pdf-pages");
// Older thumbnails may have an unbounded height and older negative cache entries may be outside the page range.
const CACHED = /^v2-([A-Za-z0-9-]{1,64})-(0|[1-9]\d*)-(\d+)\.png$/;

type PageImage = { file: string } | "unavailable" | null;
const drawing = new Map<string, Promise<PageImage>>();

/**
 * The path to a cached thumbnail, or an explanation of why it could not be drawn. Page indices are zero-based.
 */
export async function pdfPageImage(db: Db, dataDir: string, a: AttachmentRow, page: number, width: number): Promise<PageImage | "out_of_range"> {
  if (!Number.isSafeInteger(page) || page < 0) return "out_of_range";
  const count = await getPdfPageCount(db, dataDir, a);
  if (count === null || count === "unavailable") return count;
  if (page >= count) return "out_of_range";
  const dir = pdfPageCacheDir(dataDir);
  const size = pageImageWidth(width);
  const file = path.join(dir, `v2-${a.id}-${page}-${size}.png`);
  if (fs.existsSync(file)) return { file };
  if (pdfRendererMissing) return "unavailable";
  let job = drawing.get(file);
  if (!job) {
    job = drawPage(db, dataDir, a.id, page, size, file).finally(() => drawing.delete(file));
    drawing.set(file, job);
  }
  return job;
}

function drawPage(db: Db, dataDir: string, id: string, page: number, size: PageImageWidth, file: string): Promise<PageImage> {
  return withDocumentTool(async (exec) => {
    const png = await fileStore(dataDir).withLocalFile(id, async (pdf) => {
      try {
        const n = String(page + 1);
        const { stdout } = await exec("pdftoppm", ["-f", n, "-l", n, "-singlefile", "-png", "-scale-to", String(size), pdf], 30_000, 16 * 1024 * 1024);
        return stdout.length ? stdout : null;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
        pdfRendererMissing = true;
        return "unavailable";
      }
    });
    if (png === null || png === "unavailable") return png;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.part`;
    try {
      await fs.promises.writeFile(tmp, png);
      // Publish atomically while the attachment still exists, so a deletion sweep cannot miss a late thumbnail.
      if (!db.select({ id: attachments.id }).from(attachments).where(eq(attachments.id, id)).get()) return null;
      fs.renameSync(tmp, file);
      return { file };
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
  });
}

/** Removes orphaned thumbnails, legacy cache entries and pictures left half written. */
export async function cleanPdfPageCache(db: Db, dataDir: string): Promise<number> {
  const dir = pdfPageCacheDir(dataDir);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  const counts = new Map(
    db
      .select({ id: attachments.id, count: attachments.pageCount })
      .from(attachments)
      .all()
      .map(({ id, count }) => [id, count]),
  );
  let removed = 0;
  for (const name of names) {
    const m = CACHED.exec(name);
    if (m && Number(m[2]) < (counts.get(m[1]!) ?? 0) && PAGE_IMAGE_WIDTHS.some((w) => String(w) === m[3])) continue;
    if (!m && name.includes(".part")) {
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs < 10 * 60_000) continue;
    }
    await fs.promises.rm(path.join(dir, name), { force: true });
    removed++;
  }
  return removed;
}

/** Bytes of a file's start that are looked at for the PDF header: readers accept it after a short preamble. */
export const PDF_HEADER_WINDOW = 1024;
export const hasPdfHeader = (start: Uint8Array) =>
  /(?:^|[\r\n])%PDF-(?:1\.\d|2\.0)(?=[\r\n]|$)/.test(Buffer.from(start.subarray(0, PDF_HEADER_WINDOW)).toString("latin1"));

const invalidPdf = () => new HttpError(422, "invalid_pdf", t("error.filePageUnparseable"));
const passwordPdf = () => new HttpError(422, "invalid_pdf", t("error.filePageEncrypted"));

export class PdfValidationUnavailable extends HttpError {
  readonly retryAfter = 5;

  constructor() {
    super(503, "pdf_validation_unavailable", t("error.filePageParserUnavailable"));
  }
}

export async function validateFilePagePdf(file: string, size: number) {
  const handle = await fs.promises.open(file, "r");
  try {
    const head = await handle.read(Buffer.alloc(Math.min(size, PDF_HEADER_WINDOW)), 0, Math.min(size, PDF_HEADER_WINDOW), 0);
    if (!hasPdfHeader(head.buffer.subarray(0, head.bytesRead))) throw new HttpError(415, "unsupported_file_type", t("error.filePageOnlyPdf"));
    const tailSize = Math.min(size, 4096);
    const tail = await handle.read(Buffer.alloc(tailSize), 0, tailSize, size - tailSize);
    const text = tail.buffer.subarray(0, tail.bytesRead).toString("latin1");
    if (!/%%EOF[\x00\t\n\f\r ]*$/.test(text)) throw new HttpError(422, "invalid_pdf", t("error.filePageTruncated"));
    const xref = /startxref[\x00\t\n\f\r ]+(\d+)[\x00\t\n\f\r ]+%%EOF[\x00\t\n\f\r ]*$/.exec(text);
    if (!xref || Number(xref[1]) >= size) throw invalidPdf();
  } finally {
    await handle.close();
  }
  try {
    // An owner password only restricts printing or copying: such a PDF opens without one, and pdfinfo reads it. One that
    // needs a password to open makes pdfinfo fail with "Incorrect password" (below).
    const { count } = await withDocumentTool((exec) => inspectPdf(exec, file));
    if (count === null) throw new PdfValidationUnavailable();
    return count;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const failure = err as { code?: string | number; signal?: string | null; killed?: boolean; stderr?: Buffer };
    // A killed process may have printed diagnostics before it stopped. Only a completed parser verdict is final.
    if (typeof failure.code === "number" && !failure.signal && !failure.killed) {
      const stderr = String(failure.stderr ?? "");
      if (/incorrect password/i.test(stderr)) throw passwordPdf();
      if (/^Syntax Error:/m.test(stderr)) throw invalidPdf();
    }
    throw new PdfValidationUnavailable();
  }
}
