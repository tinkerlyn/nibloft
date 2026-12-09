import { A4_PORTRAIT, LETTER_PORTRAIT, PALETTE, resolveStrokeColor, type StrokeColor } from "@nibloft/surface";
import type { InkCamera } from "../ink/render";
import type { Bounds, Paper } from "../types";

/**
 * The paper of a sheet, drawn by code from its `paper` descriptor (docs/SURFACE_SYNC.md, "Scopes"): blank, ruled,
 * grid or dotted, with the contract's default spacings. Lines are calm, thin and the same on every device; an
 * unknown kind draws as blank and is kept.
 */

export const SHEET_WIDTH = 1000;
/** Heights from the contract's table (two decimals, as the server stores them). */
export const SHEET_SIZES = { a4: A4_PORTRAIT.height, letter: Math.round(LETTER_PORTRAIT.height * 100) / 100 } as const;
export const PAPER_KINDS = ["blank", "ruled", "grid", "dotted"] as const;
export type PaperKind = (typeof PAPER_KINDS)[number];

export const DEFAULT_SPACING: Record<Exclude<PaperKind, "blank">, number> = { ruled: 33.33, grid: 23.81, dotted: 23.81 };
export const DEFAULT_PAPER: Paper = { kind: "ruled", spacing: DEFAULT_SPACING.ruled };

export const paperKind = (paper: Paper | null | undefined): PaperKind =>
  PAPER_KINDS.includes(paper?.kind as PaperKind) ? (paper!.kind as PaperKind) : "blank";

/** A paper of a kind, with its default spacing. */
export const paperOf = (kind: PaperKind): Paper => (kind === "blank" ? { kind } : { kind, spacing: DEFAULT_SPACING[kind] });

export interface PaperGeometry {
  /** y of each horizontal line. */
  rows: number[];
  /** x of each vertical line. */
  columns: number[];
  /** Whether rows × columns are dots rather than lines. */
  dots: boolean;
  /** x of a ruled paper's margin line. */
  margin?: number;
}

/** Where the lines of a paper go on a sheet `width × height` (ink units). */
export function paperGeometry(paper: Paper | null | undefined, height: number, width = SHEET_WIDTH): PaperGeometry {
  const kind = paperKind(paper);
  if (kind === "blank") return { rows: [], columns: [], dots: false };
  const spacing = Math.min(500, Math.max(5, Number.isFinite(paper?.spacing) ? paper!.spacing! : DEFAULT_SPACING[kind]));
  if (kind === "ruled") {
    // A header of three lines' height, as a school notebook has, and no line closer than one spacing to the bottom.
    const rows: number[] = [];
    for (let y = spacing * 3; y <= height - spacing + 1e-6; y += spacing) rows.push(round(y));
    const margin = typeof paper?.margin === "number" && paper.margin > 0 && paper.margin < width ? paper.margin : undefined;
    return { rows, columns: [], dots: false, ...(margin !== undefined ? { margin } : {}) };
  }
  // Grid and dots are centred on the sheet, so that the margins left and right (and top and bottom) are equal.
  const along = (length: number) => {
    const out: number[] = [];
    const start = (length % spacing) / 2 || spacing;
    for (let v = start; v < length - 1e-6; v += spacing) if (v > 1e-6) out.push(round(v));
    return out;
  };
  return { rows: along(height), columns: along(width), dots: kind === "dotted" };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export interface PaperColors {
  background: string;
  line: string;
  dot: string;
  margin: string;
}

/** Paper stays light, as paper; a dark paper is offered only to those who ask for it with a dark theme. */
export function paperColors(dark: boolean, color?: string): PaperColors {
  const custom = color ? resolveStrokeColor(color.startsWith("#") || Object.hasOwn(PALETTE, color) ? (color as StrokeColor) : "default", dark) : null;
  return dark
    ? { background: "#1d1e20", line: custom ?? "rgba(150,170,200,0.24)", dot: custom ?? "rgba(170,180,200,0.42)", margin: "rgba(230,120,120,0.35)" }
    : { background: "#ffffff", line: custom ?? "rgba(96,130,180,0.30)", dot: custom ?? "rgba(90,100,120,0.45)", margin: "rgba(214,90,90,0.40)" };
}

/** Paints a sheet's paper in a region (ink units) under a camera: the background, then its lines or dots. */
export function drawPaper(ctx: CanvasRenderingContext2D, paper: Paper | null, height: number, region: Bounds, camera: InkCamera, dark: boolean) {
  const colors = paperColors(dark, typeof paper?.color === "string" ? paper.color : undefined);
  const { scale, originX, originY } = camera;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const px = (x: number) => (x - originX) * scale;
  const py = (y: number) => (y - originY) * scale;
  ctx.fillStyle = colors.background;
  ctx.fillRect(
    px(Math.max(0, region[0])),
    py(Math.max(0, region[1])),
    (Math.min(SHEET_WIDTH, region[2]) - Math.max(0, region[0])) * scale,
    (Math.min(height, region[3]) - Math.max(0, region[1])) * scale,
  );
  const geometry = paperGeometry(paper, height);
  // Hairlines of about an eighth of a millimetre, never thinner than one device pixel, aligned to the pixel grid.
  const line = Math.max(1, 0.6 * scale);
  const at = (v: number) => Math.round(v - line / 2);
  const [x0, y0, x1, y1] = [Math.max(0, region[0]), Math.max(0, region[1]), Math.min(SHEET_WIDTH, region[2]), Math.min(height, region[3])];
  if (geometry.dots) {
    ctx.fillStyle = colors.dot;
    const r = Math.max(0.9, 1.1 * scale);
    for (const y of geometry.rows) {
      if (y < y0 - 2 || y > y1 + 2) continue;
      for (const x of geometry.columns) {
        if (x < x0 - 2 || x > x1 + 2) continue;
        ctx.beginPath();
        ctx.arc(px(x), py(y), r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else {
    ctx.fillStyle = colors.line;
    for (const y of geometry.rows) if (y >= y0 - 1 && y <= y1 + 1) ctx.fillRect(px(x0), at(py(y)), (x1 - x0) * scale, line);
    for (const x of geometry.columns) if (x >= x0 - 1 && x <= x1 + 1) ctx.fillRect(at(px(x)), py(y0), line, (y1 - y0) * scale);
    if (geometry.margin !== undefined && geometry.margin >= x0 - 1 && geometry.margin <= x1 + 1) {
      ctx.fillStyle = colors.margin;
      ctx.fillRect(at(px(geometry.margin)), py(y0), line, (y1 - y0) * scale);
    }
  }
  ctx.restore();
}
