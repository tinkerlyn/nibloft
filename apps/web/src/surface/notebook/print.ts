import { renderItems } from "../ink/render";
import type { SurfaceStore } from "../store";
import type { SurfaceScope } from "../types";
import { sheetBitmapScale, sheetHeight } from "./layout";
import { drawPaper, SHEET_SIZES, SHEET_WIDTH } from "./paper";

/**
 * Printing a notebook (and "Save as PDF"): each sheet becomes a high-resolution image on its own printed page, at the
 * sheet's aspect ratio, on light paper whatever the theme. The images are made when printing starts and removed after;
 * the rest of the app is hidden from the printer meanwhile.
 */

/** Pixels across a printed sheet: about 190 dpi on A4, sharp for handwriting and light enough for 50 sheets. */
const PRINT_WIDTH = 1560;

const STYLE = `
[data-notebook-print] { display: none; }
@media print {
  body > *:not([data-notebook-print]) { display: none !important; }
  [data-notebook-print] { display: block !important; }
  [data-notebook-print] img { display: block; width: 100vw; height: 100vh; object-fit: contain; break-after: page; page-break-after: always; }
  [data-notebook-print] img:last-child { break-after: auto; page-break-after: auto; }
}`;

function pageRule(sheets: readonly SurfaceScope[]) {
  const heights = new Set(sheets.map((s) => sheetHeight(s)));
  const only = heights.size === 1 ? [...heights][0]! : null;
  const size = only === SHEET_SIZES.a4 ? "A4 portrait" : only === SHEET_SIZES.letter ? "letter portrait" : "auto";
  return `@media print { @page { size: ${size}; margin: 0; } }`;
}

/** The sheet as an image (PNG data URL), drawn by the same engine at full quality. */
export function sheetImage(canvas: HTMLCanvasElement, sheet: SurfaceScope, store: SurfaceStore): string {
  const height = sheetHeight(sheet);
  const region: [number, number, number, number] = [0, 0, SHEET_WIDTH, height];
  const scale = sheetBitmapScale(region, PRINT_WIDTH / SHEET_WIDTH);
  canvas.width = Math.round(SHEET_WIDTH * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d")!;
  const camera = { scale, originX: 0, originY: 0 };
  drawPaper(ctx, sheet.paper, height, region, camera, false);
  renderItems(ctx, store.getItems(sheet.id), { camera, region, dark: false });
  return canvas.toDataURL("image/png");
}

/** Puts the sheets in the document for the printer; returns the function that takes them away. */
export function preparePrint(sheets: readonly SurfaceScope[], store: SurfaceStore): () => void {
  const root = document.createElement("div");
  root.setAttribute("data-notebook-print", "");
  const style = document.createElement("style");
  style.textContent = STYLE + pageRule(sheets);
  const canvas = document.createElement("canvas");
  for (const sheet of sheets) {
    const img = document.createElement("img");
    img.alt = "";
    img.src = sheetImage(canvas, sheet, store);
    root.append(img);
  }
  canvas.width = canvas.height = 0;
  document.head.append(style);
  document.body.append(root);
  return () => {
    root.remove();
    style.remove();
  };
}

/** Waits until the store has the items of these sheets (a store that reads them lazily), or gives up after a while. */
export function whenLoaded(store: SurfaceStore, ids: readonly string[], timeoutMs = 15_000): Promise<void> {
  for (const id of ids) store.loadScope(id);
  const missing = () => ids.some((id) => !store.isScopeLoaded(id));
  if (!missing()) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = window.setTimeout(done, timeoutMs);
    const unsubscribe = store.subscribe(() => !missing() && done());
    function done() {
      window.clearTimeout(timer);
      unsubscribe();
      resolve();
    }
  });
}

/** Puts a note in the document for the printer instead of the sheets (some are not read yet). */
export function preparePrintMessage(text: string): () => void {
  const root = document.createElement("div");
  root.setAttribute("data-notebook-print", "");
  const note = document.createElement("p");
  note.textContent = text;
  note.style.cssText = "font: 16px system-ui, sans-serif; margin: 2cm; color: #000;";
  root.append(note);
  const style = document.createElement("style");
  style.textContent = STYLE;
  document.head.append(style);
  document.body.append(root);
  return () => {
    root.remove();
    style.remove();
  };
}
