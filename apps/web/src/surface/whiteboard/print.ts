import type { Bounds, SurfaceItem } from "../types";
import { drawBoardItems } from "./draw";
import { BOARD_BACKGROUND } from "./style";

/**
 * Printing a board (and "Save as PDF"): everything on it, fitted to one page in the orientation that suits its shape,
 * on a light background whatever the theme, as one high-resolution image made when printing starts and removed after.
 * One page rather than a poster of many: a board is read as a whole, and a sheet of paper is what a student pins up;
 * a large board stays legible enough on A4 landscape at about 300 dpi, and a reader who needs a part zooms the PDF.
 */

/** Pixels along the image's longer side: about 300 dpi across A4 landscape. */
const PRINT_LONG_SIDE = 3400;
/** Ink units of margin around the content. */
const MARGIN = 24;

const STYLE = `
[data-whiteboard-print] { display: none; }
@media print {
  body > *:not([data-whiteboard-print]) { display: none !important; }
  [data-whiteboard-print] { display: flex !important; align-items: center; justify-content: center; width: 100vw; height: 100vh; }
  [data-whiteboard-print] img { display: block; max-width: 100%; max-height: 100%; object-fit: contain; }
}`;

/** The board's content as a PNG data URL, and whether it is wider than tall. */
export function boardImage(items: readonly SurfaceItem[], content: Bounds | null): { url: string; landscape: boolean } | null {
  if (!content || !items.length) return null;
  const box: Bounds = [content[0] - MARGIN, content[1] - MARGIN, content[2] + MARGIN, content[3] + MARGIN];
  const w = box[2] - box[0];
  const h = box[3] - box[1];
  // Never enlarged past 4 pixels per unit (a few notes print sharp, not blurry and huge), never past the canvas limit.
  const scale = Math.min(PRINT_LONG_SIDE / Math.max(w, h), 4, Math.sqrt(16_000_000 / (w * h)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return null;
  ctx.fillStyle = BOARD_BACKGROUND.light;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawBoardItems(ctx, items, { camera: { scale, originX: box[0], originY: box[1] }, region: box, dark: false });
  const url = canvas.toDataURL("image/png");
  canvas.width = canvas.height = 0;
  return { url, landscape: w > h };
}

/** Puts the board in the document for the printer; returns the function that takes it away. */
export function preparePrint(items: readonly SurfaceItem[], content: Bounds | null): () => void {
  const image = boardImage(items, content);
  const root = document.createElement("div");
  root.setAttribute("data-whiteboard-print", "");
  const style = document.createElement("style");
  style.textContent = `${STYLE}\n@media print { @page { size: ${image?.landscape === false ? "portrait" : "landscape"}; margin: 10mm; } }`;
  if (image) {
    const img = document.createElement("img");
    img.alt = "";
    img.src = image.url;
    root.append(img);
  }
  document.head.append(style);
  document.body.append(root);
  return () => {
    root.remove();
    style.remove();
  };
}
