import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db } from "./db/index.js";
import { attachments } from "./db/schema.js";
import { fileStore } from "./files.js";
import { DocumentQueueFull, inspectPdf, withDocumentTool } from "./document-tools.js";

/** Text kept per file, enough for search. */
const MAX_TEXT = 200_000;
/** Pages of a scanned PDF that go through OCR. */
const MAX_OCR_PAGES = 20;
const OCR_DPI = 200;
const MAX_OCR_EDGE = 2400;
const STEP_TIMEOUT = 120_000;

const TEXT_TYPES = /^(text\/|application\/(json|xml|csv))/;
const TEXT_NAMES = /\.(txt|md|markdown|csv|tsv|json|xml|html?|log)$/i;
const IMAGE_TYPES = /^image\/(png|jpe?g|tiff|bmp|gif|webp)$/;

export interface ExtractTools {
  pdftotext: boolean;
  pdftoppm: boolean;
  /** OCR languages available, as tesseract takes them ("fra+eng"), or null without tesseract. */
  ocr: string | null;
}

/** Which tools this server has. Without them, files keep waiting and are read once the tools are installed. */
export async function detectTools(wanted = process.env.OCR_LANGS ?? "fra+eng"): Promise<ExtractTools> {
  return withDocumentTool(async (exec) => {
    const probe = (cmd: Parameters<typeof exec>[0], args: string[]) =>
      exec(cmd, args, 10_000).then(
        ({ stdout }) => stdout.toString(),
        () => null,
      );
    const pdftotext = await probe("pdftotext", ["-v"]);
    const pdfinfo = await probe("pdfinfo", ["-v"]);
    const pdftoppm = await probe("pdftoppm", ["-v"]);
    const langs = await probe("tesseract", ["--list-langs"]);
    const installed = new Set((langs ?? "").split(/\s+/));
    const usable = wanted.split("+").filter((l) => installed.has(l));
    return { pdftotext: pdftotext !== null, pdftoppm: pdfinfo !== null && pdftoppm !== null, ocr: langs === null ? null : usable.join("+") || "eng" };
  });
}

const clean = (text: string) =>
  text
    .replace(/\f/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_TEXT);

async function ocr(file: string, langs: string) {
  const { stdout } = await withDocumentTool((exec) => exec("tesseract", [file, "-", "-l", langs], STEP_TIMEOUT, 20 * 1024 * 1024));
  return stdout.toString();
}

/**
 * Text of a file: read as is for text files, from the PDF's text layer (or by OCR for scans), by OCR for images.
 * Null when the type isn't supported, or the tools it needs are missing (`missing` is then set).
 */
export async function extractText(file: string, mimeType: string, filename: string, tools: ExtractTools): Promise<{ text: string | null; missing?: boolean }> {
  if (TEXT_TYPES.test(mimeType) || TEXT_NAMES.test(filename)) {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, MAX_TEXT * 2));
      fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.toString("utf8");
      // A text name on a binary file: not text after all.
      return { text: text.includes("\u0000") ? null : clean(text) };
    } finally {
      fs.closeSync(fd);
    }
  }
  if (mimeType === "application/pdf" || /\.pdf$/i.test(filename)) {
    if (!tools.pdftotext) return { text: null, missing: true };
    const { stdout } = await withDocumentTool((exec) => exec("pdftotext", ["-enc", "UTF-8", "-l", "500", file, "-"], STEP_TIMEOUT, 50 * 1024 * 1024));
    const text = clean(stdout.toString());
    // Little text for its pages: a scan. Its first pages go through OCR.
    if (text.length >= 40 || !tools.ocr || !tools.pdftoppm) return { text };
    const { count, longestEdges } = await withDocumentTool((exec) => inspectPdf(exec, file, MAX_OCR_PAGES));
    if (count === null) return { text };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-ocr-"));
    try {
      const img = path.join(dir, "page.png");
      let extracted = text;
      // Capture one bounded image at a time instead of letting Poppler write a batch of files to disk.
      for (let page = 1; page <= Math.min(count, MAX_OCR_PAGES); page++) {
        const n = String(page);
        const edgeAtOcrDpi = ((longestEdges.get(page) ?? Infinity) * OCR_DPI) / 72;
        const resolution = edgeAtOcrDpi <= MAX_OCR_EDGE ? ["-r", String(OCR_DPI)] : ["-scale-to", String(MAX_OCR_EDGE)];
        const { stdout } = await withDocumentTool((exec) =>
          exec("pdftoppm", ["-f", n, "-l", n, "-singlefile", "-gray", "-png", ...resolution, file], STEP_TIMEOUT, 8 * 1024 * 1024),
        );
        await fs.promises.writeFile(img, stdout);
        extracted = clean(`${extracted}\n${await ocr(img, tools.ocr)}`);
        if (extracted.length >= MAX_TEXT) break;
      }
      return { text: extracted };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  if (IMAGE_TYPES.test(mimeType)) {
    if (!tools.ocr) return { text: null, missing: true };
    return { text: clean(await ocr(file, tools.ocr)) };
  }
  return { text: null };
}

/**
 * Background job that reads the text of attached files, one at a time, oldest first: new uploads, files brought by
 * imports and copies, and files that were waiting for tools to be installed.
 */
export function createExtractor(db: Db, dataDir: string, log: { warn: (o: unknown, msg: string) => void }) {
  let tools: Promise<ExtractTools> | null = null;
  let running = false;
  let again = false;
  let stopped = false;
  // Waiting for a missing tool: skipped until the next start of the server.
  const skipped = new Set<string>();

  async function work() {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      tools ??= detectTools();
      const available = await tools;
      for (;;) {
        if (stopped) return;
        const next = db
          .select()
          .from(attachments)
          .where(and(eq(attachments.textStatus, "pending"), sql`${attachments.id} NOT IN (SELECT value FROM json_each(${JSON.stringify([...skipped])}))`))
          .orderBy(asc(attachments.createdAt))
          .limit(1)
          .get();
        if (!next) break;
        let status: "done" | "unsupported" | "failed" = "failed";
        let text: string | null = null;
        try {
          // From a bucket, the file is brought to the disk for the time of the reading.
          const result = await fileStore(dataDir).withLocalFile(next.id, (file) => extractText(file, next.mimeType, next.filename, available));
          if (result?.missing) {
            skipped.add(next.id);
            continue;
          }
          if (result) {
            text = result.text;
            status = text === null ? "unsupported" : "done";
          }
        } catch (err) {
          // A full queue is temporary. Keep the attachment pending for the next wake-up.
          if (err instanceof DocumentQueueFull) return;
          log.warn({ err, attachment: next.id }, "Couldn't read the text of a file");
        }
        if (stopped) return;
        db.update(attachments).set({ text, textStatus: status }).where(eq(attachments.id, next.id)).run();
      }
    } catch (err) {
      if (!(err instanceof DocumentQueueFull)) throw err;
      tools = null;
    } finally {
      running = false;
      if (again && !stopped) {
        again = false;
        void work();
      }
    }
  }

  const timer = setInterval(() => void work(), 60_000);
  timer.unref();
  return {
    /** Looks for files to read now (after an upload). */
    wake: () => void work(),
    /** Resolves once every waiting file has been read (tests). */
    async drain() {
      do {
        await work();
        await new Promise((r) => setTimeout(r, 10));
      } while (running);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

export type Extractor = ReturnType<typeof createExtractor>;
