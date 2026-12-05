import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import type { Db } from "./db/index.js";
import { attachments } from "./db/schema.js";
import type { AttachmentRow } from "./attachments.js";
import { fileStore } from "./files.js";

/**
 * What the file reader needs to know about an attached file besides its bytes: its SHA-256 (annotations remember which
 * version of the file they were made on), the pages of a PDF, and small pictures of those pages. The pages are counted
 * and drawn by poppler (pdfinfo, pdftoppm), the tools that already read the text of PDFs for search; without them the
 * reader draws pages itself, so nothing here is needed.
 */

const run = promisify(execFile);
const STEP_TIMEOUT = 60_000;

export const isPdf = (a: Pick<AttachmentRow, "mimeType" | "filename">) => a.mimeType === "application/pdf" || /\.pdf$/i.test(a.filename);

/** SHA-256 (hex) of a file on the disk. */
export async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const hashing = new Map<string, Promise<string | null>>();

/**
 * The attachment's SHA-256, read from the file and kept the first time it is asked for (uploads have it already; files
 * brought by imports, copies or the desktop sync get it here). Null when the file is missing.
 */
export function attachmentSha256(db: Db, dataDir: string, a: Pick<AttachmentRow, "id" | "sha256">): Promise<string | null> {
  if (a.sha256) return Promise.resolve(a.sha256);
  let job = hashing.get(a.id);
  if (!job) {
    job = (async () => {
      const opened = await fileStore(dataDir).open(a.id);
      if (!opened) return null;
      const hash = createHash("sha256");
      for await (const chunk of opened.stream) hash.update(chunk as Buffer);
      const sha = hash.digest("hex");
      db.update(attachments).set({ sha256: sha }).where(eq(attachments.id, a.id)).run();
      return sha;
    })()
      .catch(() => null)
      .finally(() => hashing.delete(a.id));
    hashing.set(a.id, job);
  }
  return job;
}

const tools = new Map<string, Promise<boolean>>();
/** Whether a poppler tool is installed (asked once). */
function hasTool(cmd: "pdfinfo" | "pdftoppm"): Promise<boolean> {
  let found = tools.get(cmd);
  if (!found) {
    found = run(cmd, ["-v"], { timeout: 10_000 }).then(
      () => true,
      () => false,
    );
    tools.set(cmd, found);
  }
  return found;
}

// PDFs whose pages couldn't be counted: not tried again until the server restarts.
const uncountable = new Set<string>();

/** The pages of a PDF, counted with pdfinfo the first time and kept; null when it isn't a PDF or can't be counted. */
export async function pdfPageCount(db: Db, dataDir: string, a: AttachmentRow): Promise<number | null> {
  if (a.pageCount !== null) return a.pageCount;
  if (!isPdf(a) || uncountable.has(a.id) || !(await hasTool("pdfinfo"))) return null;
  try {
    const count = await fileStore(dataDir).withLocalFile(a.id, async (file) => {
      const { stdout } = await run("pdfinfo", [file], { timeout: STEP_TIMEOUT });
      const m = /^Pages:\s+(\d+)/m.exec(String(stdout));
      return m ? Number(m[1]) : null;
    });
    if (count === null) {
      uncountable.add(a.id);
      return null;
    }
    db.update(attachments).set({ pageCount: count }).where(eq(attachments.id, a.id)).run();
    return count;
  } catch {
    uncountable.add(a.id);
    return null;
  }
}

/** Widths a page is drawn at; a request for another width gets the next one up. */
export const PAGE_IMAGE_WIDTHS = [160, 320, 640, 1280, 1920] as const;

export function pageImageWidth(query: string | undefined): number {
  const wanted = query && /^\d{1,5}$/.test(query) ? Number(query) : 320;
  return PAGE_IMAGE_WIDTHS.find((w) => w >= wanted) ?? PAGE_IMAGE_WIDTHS[PAGE_IMAGE_WIDTHS.length - 1]!;
}

/** Drawn pages are kept in `cache/pdf-pages` of the data folder: they can be deleted at any time (they are drawn again). */
export const pdfPageCacheDir = (dataDir: string) => path.join(dataDir, "cache", "pdf-pages");
const CACHED = /^([A-Za-z0-9-]{1,64})-(\d+)-(\d+)\.(png|none)$/;

const drawing = new Map<string, Promise<string | null | "unavailable">>();

/**
 * A page of a PDF as a PNG at a width: the path of the picture, null when there is no such page (or not a PDF), or
 * "unavailable" when the server has no pdftoppm.
 */
export async function pdfPageImage(dataDir: string, a: AttachmentRow, page: number, width: number): Promise<string | null | "unavailable"> {
  if (!isPdf(a)) return null;
  if (a.pageCount !== null && page >= a.pageCount) return null;
  const dir = pdfPageCacheDir(dataDir);
  const file = path.join(dir, `${a.id}-${page}-${width}.png`);
  const none = path.join(dir, `${a.id}-${page}-${width}.none`);
  if (fs.existsSync(file)) return file;
  if (fs.existsSync(none)) return null;
  if (!(await hasTool("pdftoppm"))) return "unavailable";
  const key = `${dataDir}\0${a.id}\0${page}\0${width}`;
  let job = drawing.get(key);
  if (!job) {
    job = drawPage(dataDir, a, page, width, file, none).finally(() => drawing.delete(key));
    drawing.set(key, job);
  }
  return job;
}

async function drawPage(dataDir: string, a: AttachmentRow, page: number, width: number, file: string, none: string): Promise<string | null> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const prefix = path.join(path.dirname(file), `${a.id}-${randomUUID()}.part`);
  const drawn = await fileStore(dataDir).withLocalFile(a.id, async (pdf) => {
    try {
      const n = String(page + 1);
      await run("pdftoppm", ["-f", n, "-l", n, "-singlefile", "-png", "-scale-to-x", String(width), "-scale-to-y", "-1", pdf, prefix], {
        timeout: STEP_TIMEOUT,
      });
      return fs.existsSync(`${prefix}.png`);
    } catch {
      // No such page, or a damaged file.
      return false;
    }
  });
  // The file is missing: nothing to remember.
  if (drawn === null) return null;
  if (!drawn) {
    await fs.promises.writeFile(none, "");
    return null;
  }
  await fs.promises.rename(`${prefix}.png`, file);
  return file;
}

/** Removes the drawn pages of files that are gone (and pictures left half written). */
export async function cleanPdfPageCache(dataDir: string, known: Set<string>): Promise<number> {
  const dir = pdfPageCacheDir(dataDir);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    const m = CACHED.exec(name);
    if (m && known.has(m[1]!)) continue;
    if (!m && name.includes(".part")) {
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs < 10 * 60_000) continue;
    }
    await fs.promises.rm(path.join(dir, name), { force: true });
    removed++;
  }
  return removed;
}
