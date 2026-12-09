import type { Bounds, SurfaceScope } from "../types";
import { SHEET_SIZES, SHEET_WIDTH } from "./paper";

/**
 * Where the sheets of a notebook sit in its scrolling column, and which of them are near enough to the viewport to
 * hold a canvas. Pure, tested in test/surface.test.ts.
 */

/** CSS pixels per ink unit at 100%: an A4 sheet at its size on paper (210 mm at 96 px per inch). */
export const REAL_SIZE = 793.7 / SHEET_WIDTH;
export const MIN_SCALE = REAL_SIZE * 0.25;
export const MAX_SCALE = REAL_SIZE * 6;
/** The zoom when the notebook opens: the column's width, but not larger than this on a wide screen. */
export const AUTO_MAX = REAL_SIZE * 1.4;
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4, 6].map((s) => s * REAL_SIZE);

/** Space above each sheet (its number and menu) and around the column, in CSS pixels. */
export const SHEET_HEADER = 32;
export const SHEET_GAP = 16;
export const COLUMN_PADDING = 16;

export type ZoomMode = "auto" | "fit-width" | "custom";

export const clampScale = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

/** The scale that makes a sheet as wide as the column. */
export const fitScale = (columnWidth: number) => clampScale((columnWidth - 2 * COLUMN_PADDING) / SHEET_WIDTH);

export function scaleFor(mode: ZoomMode, custom: number, columnWidth: number): number {
  if (mode === "fit-width") return fitScale(columnWidth);
  if (mode === "auto") return Math.min(fitScale(columnWidth), AUTO_MAX);
  return clampScale(custom);
}

/** The next zoom step in a direction, for the − and + buttons. */
export function zoomStep(scale: number, direction: 1 | -1): number {
  if (direction > 0) return STEPS.find((s) => s > scale * 1.01) ?? MAX_SCALE;
  return [...STEPS].reverse().find((s) => s < scale * 0.99) ?? MIN_SCALE;
}

export const sheetHeight = (scope: Pick<SurfaceScope, "height">) => (scope.height && scope.height > 0 ? scope.height : SHEET_SIZES.a4);

export interface SheetBox {
  /** CSS pixels from the top of the column to the sheet's paper (its header is above). */
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface ColumnLayout {
  boxes: SheetBox[];
  width: number;
  height: number;
}

/** The column: sheets one under the other, centred, each with its header above. */
export function columnLayout(sheets: readonly Pick<SurfaceScope, "height">[], scale: number, columnWidth: number): ColumnLayout {
  const width = Math.max(columnWidth, SHEET_WIDTH * scale + 2 * COLUMN_PADDING);
  const boxes: SheetBox[] = [];
  let y = COLUMN_PADDING;
  for (const sheet of sheets) {
    const w = SHEET_WIDTH * scale;
    const h = sheetHeight(sheet) * scale;
    boxes.push({ top: y + SHEET_HEADER, left: (width - w) / 2, width: w, height: h });
    y += SHEET_HEADER + h + SHEET_GAP;
  }
  return { boxes, width, height: y + COLUMN_PADDING };
}

/** The sheets that hold canvases: those within `margin` viewports above or below the visible part. */
export function nearSheets(boxes: readonly SheetBox[], scrollTop: number, viewportHeight: number, margin = 1): { first: number; last: number } {
  const top = scrollTop - viewportHeight * margin;
  const bottom = scrollTop + viewportHeight * (1 + margin);
  let first = -1;
  let last = -2;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (b.top + b.height < top || b.top - SHEET_HEADER > bottom) continue;
    if (first < 0) first = i;
    last = i;
  }
  return { first, last };
}

/** The sheet at the middle of the viewport (or the nearest one), as "the current sheet". */
export function currentSheet(boxes: readonly SheetBox[], scrollTop: number, viewportHeight: number): number {
  const middle = scrollTop + viewportHeight / 2;
  let best = 0;
  let distance = Infinity;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    const d = middle < b.top ? b.top - middle : middle > b.top + b.height ? middle - b.top - b.height : 0;
    if (d < distance) {
      distance = d;
      best = i;
    }
  }
  return best;
}

/** A 16 MB backing store. A sheet being written on can hold two of these. */
export const MAX_SHEET_PIXELS = 4_000_000;

/** If even the visible region is too large at the device's resolution, keep it all visible at a lower resolution. */
export function sheetBitmapScale(region: Bounds, pixelsPerUnit: number): number {
  const width = region[2] - region[0];
  const height = region[3] - region[1];
  return Math.min(pixelsPerUnit, 4096 / width, 4096 / height, 0.999 * Math.sqrt(MAX_SHEET_PIXELS / (width * height)));
}

/**
 * The part of a sheet (ink units) its canvas covers: the whole sheet when that fits the pixel budget at this scale,
 * otherwise the visible part with half a viewport around it, on a coarse grid so that small scrolls reuse it.
 */
export function sheetRegion(sheetHeightUnits: number, pixelsPerUnit: number, visible: Bounds | null): Bounds {
  const whole: Bounds = [0, 0, SHEET_WIDTH, sheetHeightUnits];
  if (SHEET_WIDTH * sheetHeightUnits * pixelsPerUnit * pixelsPerUnit <= MAX_SHEET_PIXELS || !visible) return whole;
  const w = visible[2] - visible[0];
  const h = visible[3] - visible[1];
  const grid = 50;
  const region: Bounds = [
    Math.max(0, Math.floor((visible[0] - w / 2) / grid) * grid),
    Math.max(0, Math.floor((visible[1] - h / 2) / grid) * grid),
    Math.min(SHEET_WIDTH, Math.ceil((visible[2] + w / 2) / grid) * grid),
    Math.min(sheetHeightUnits, Math.ceil((visible[3] + h / 2) / grid) * grid),
  ];
  // Still too large (a very wide window at a high zoom): the visible part alone.
  if ((region[2] - region[0]) * (region[3] - region[1]) * pixelsPerUnit * pixelsPerUnit > MAX_SHEET_PIXELS) {
    return [Math.max(0, visible[0]), Math.max(0, visible[1]), Math.min(SHEET_WIDTH, visible[2]), Math.min(sheetHeightUnits, visible[3])];
  }
  return region;
}

export const contains = (outer: Bounds, inner: Bounds) => outer[0] <= inner[0] && outer[1] <= inner[1] && outer[2] >= inner[2] && outer[3] >= inner[3];
