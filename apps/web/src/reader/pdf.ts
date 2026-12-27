import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

/** Where the build put PDF.js's extra files (vite.config.ts). */
declare const __PDFJS_ASSETS__: string;

GlobalWorkerOptions.workerSrc = workerUrl;
// The larger half of PDF.js, which otherwise is only asked for once the file's information is there. The browser keeps it.
void fetch(workerUrl).catch(() => {});

/** A page at 100% is as large as on paper: 96 CSS pixels for 72 PDF points. */
export const CSS_UNITS = 96 / 72;

/**
 * Opens a PDF of the server. PDF.js asks for the parts it needs (the server answers ranges), so a long file opens
 * without being downloaded whole first.
 */
export function openPdf(url: string) {
  return getDocument({
    url,
    withCredentials: true,
    cMapUrl: `${__PDFJS_ASSETS__}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${__PDFJS_ASSETS__}standard_fonts/`,
    wasmUrl: `${__PDFJS_ASSETS__}wasm/`,
    iccUrl: `${__PDFJS_ASSETS__}iccs/`,
    enableXfa: false,
  });
}

export type { PDFDocumentProxy };

/**
 * The first page of a PDF as an image (an object URL, revoked by the caller), `width` CSS pixels wide: the preview of
 * a PDF's card in a page when the server can't draw it.
 */
export async function firstPageImage(url: string, width: number): Promise<string> {
  const task = openPdf(url);
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: (width / base.width) * ratio });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, canvasContext: canvas.getContext("2d", { alpha: false })!, viewport }).promise;
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    canvas.width = canvas.height = 0;
    if (!blob) throw new Error("no image");
    return URL.createObjectURL(blob);
  } finally {
    void task.destroy();
  }
}
