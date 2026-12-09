import { SURFACE_LIMITS } from "@nibloft/surface";
import type { Bounds, Rect, StickyPayload, TextPayload } from "../types";
import { STICKY_DEFAULT_SIZE } from "./style";

/**
 * How the text of a text box and of a sticky note is laid out, the rules the contract leaves to clients (proposed for
 * docs/SURFACE_SYNC.md, so that the iPad sets text the same way):
 *
 * - Font: the platform's sans-serif interface font (system-ui), regular weight, at `size` ink units.
 * - Lines are `1.2 × size` apart; glyphs sit in their line as CSS places them (half the leading above and below).
 * - A LF starts a new line; a TAB is as wide as four spaces.
 * - Text box: (`x`, `y`) is the top-left corner of the first line, with no padding. Without `width`, lines never wrap
 *   and the box is as wide as its longest line; with `width`, lines wrap at that width. `align` places each line in
 *   that width (in the longest line's width when there is none).
 * - Wrapping is greedy at ASCII spaces: a line takes words while they fit; spaces at the end hang outside it;
 *   a word longer than a line breaks between extended grapheme clusters.
 * - Sticky note: the text is inset by `0.6 × size` on every side, wraps at the note's width less the insets, is
 *   aligned left and top, and what doesn't fit is clipped to the inner rectangle (the note never grows by itself
 *   on another client; this one makes a note taller when its own user types past the bottom).
 * - Text colour of a note: `default` (dark on light, light on dark).
 *
 * Pure, with the measuring function injected: tested in test/whiteboard.test.ts with a fixed-width measure.
 */

export const FONT_FAMILY = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
export const LINE_HEIGHT = 1.2;
export const STICKY_PADDING = 0.6;
const TAB = "    ";

/** The advance width of a run of text (no LF) at a font size, in ink units. */
export type Measure = (text: string, size: number) => number;

export interface TextLine {
  text: string;
  /** Advance width without the spaces hanging at the end. */
  width: number;
}

export interface TextLayout {
  lines: TextLine[];
  /** The box: the wrapping width, or the longest line's when there is none. */
  width: number;
  height: number;
  size: number;
}

const WORD = /[^ ]+ *| +/g;
const trailingSpaces = (text: string) => text.replace(/ +$/, "");
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function breakWord(word: string, size: number, width: number, measure: Measure): string[] {
  const out: string[] = [];
  let line = "";
  for (const { segment: ch } of graphemes.segment(word)) {
    if (line && measure(line + ch, size) > width) {
      out.push(line);
      line = "";
    }
    line += ch;
  }
  if (line) out.push(line);
  return out;
}

/** Lines of a paragraph (no LF) wrapped greedily at `width`. */
function wrap(paragraph: string, size: number, width: number, measure: Measure): string[] {
  const words = paragraph.match(WORD) ?? [""];
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const visible = trailingSpaces(word);
    if (line && measure(line + visible, size) > width) {
      lines.push(line);
      line = "";
    }
    if (!line && measure(visible, size) > width) {
      // A word wider than the line alone: broken between characters, the last piece starting the next line.
      const pieces = breakWord(visible, size, width, measure);
      lines.push(...pieces.slice(0, -1));
      line = pieces[pieces.length - 1]! + word.slice(visible.length);
      continue;
    }
    line += word;
  }
  lines.push(line);
  return lines;
}

export function layoutText(text: string, size: number, width: number | undefined, measure: Measure): TextLayout {
  const lines: TextLine[] = [];
  for (const raw of text.split("\n")) {
    const paragraph = raw.replace(/\t/g, TAB);
    const parts = width !== undefined && width > 0 ? wrap(paragraph, size, width, measure) : [paragraph];
    for (const part of parts) lines.push({ text: part, width: measure(trailingSpaces(part), size) });
  }
  const longest = lines.reduce((m, l) => Math.max(m, l.width), 0);
  return { lines, width: width ?? longest, height: lines.length * size * LINE_HEIGHT, size };
}

/** Where a line starts in its box for an alignment. */
export function lineOffset(line: TextLine, boxWidth: number, align: TextPayload["align"]): number {
  if (align === "center") return (boxWidth - line.width) / 2;
  if (align === "right") return boxWidth - line.width;
  return 0;
}

export const stickySize = (p: Pick<StickyPayload, "size">) => (typeof p.size === "number" && p.size > 0 ? p.size : STICKY_DEFAULT_SIZE);
export const stickyPadding = (size: number) => size * STICKY_PADDING;

/** The text area of a note: its rectangle less the insets (never negative). */
export function stickyInner(rect: Rect, size: number): Rect {
  const pad = stickyPadding(size);
  return [rect[0] + pad, rect[1] + pad, Math.max(0, rect[2] - 2 * pad), Math.max(0, rect[3] - 2 * pad)];
}

export function layoutSticky(p: Pick<StickyPayload, "rect" | "text" | "size">, measure: Measure): TextLayout {
  const size = stickySize(p);
  const inner = stickyInner(p.rect, size);
  return layoutText(typeof p.text === "string" ? p.text : "", size, Math.max(1, inner[2]), measure);
}

/** The height a note needs for its text to fit (at least its current height). */
export function stickyFitHeight(p: Pick<StickyPayload, "rect" | "text" | "size">, measure: Measure): number {
  const size = stickySize(p);
  return Math.min(100_000, Math.max(p.rect[3], layoutSticky(p, measure).height + 2 * stickyPadding(size)));
}

/** The box a text item covers once laid out (never empty, so that an empty box can still be hit). */
export function textBox(p: Pick<TextPayload, "x" | "y" | "text" | "size" | "width">, measure: Measure): Bounds {
  const layout = layoutText(typeof p.text === "string" ? p.text : "", p.size, typeof p.width === "number" ? p.width : undefined, measure);
  const width = Math.max(layout.width, p.size * 0.5);
  return [p.x, p.y, p.x + width, p.y + Math.max(layout.height, p.size * LINE_HEIGHT)];
}

/** The contract's longest text, in Unicode scalar values. */
export const MAX_TEXT = SURFACE_LIMITS.textChars;

/**
 * Text as the contract accepts it: LF line ends, TAB kept, other control characters dropped, unpaired surrogates
 * replaced, at most 10,000 scalar values.
 */
export function cleanText(text: string): string {
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
  const scalars = Array.from(cleaned);
  return scalars.length > MAX_TEXT ? scalars.slice(0, MAX_TEXT).join("") : cleaned;
}

const utf8 = new TextEncoder();

/** Fit a draft into the complete payload, including JSON escaping and any fields added by a newer client. */
export function fitPayloadText<T extends { text: string }>(payload: T, text: string): T {
  const candidate = { ...payload, text: cleanText(text) };
  const fits = () => utf8.encode(JSON.stringify(candidate)).length <= SURFACE_LIMITS.payloadJsonBytes;
  if (fits()) return candidate;
  const scalars = Array.from(candidate.text);
  let low = 0;
  let high = scalars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    candidate.text = scalars.slice(0, mid).join("");
    if (fits()) low = mid;
    else high = mid - 1;
  }
  candidate.text = scalars.slice(0, low).join("");
  return candidate;
}

// ---- Measuring in a browser ----

/**
 * Text widths from the canvas at the item's own font size, each string measured once per size. Widths are not
 * proportional to the size: the system font changes its optical size (macOS draws 24 px text about 3 % wider than a
 * 100 px font scaled down), so the boards measure and draw at the size in ink units and only scale the result.
 */
let context: CanvasRenderingContext2D | null = null;
let contextSize = 0;
const metrics = new Map<string, TextMetrics>();
const baselines = new Map<number, number>();

export const fontAt = (size: number) => `${size}px ${FONT_FAMILY}`;

function measureRun(text: string, size: number): TextMetrics | undefined {
  const key = `${size}\u0000${text}`;
  let measured = metrics.get(key);
  if (!measured) {
    if (!context) context = document.createElement("canvas").getContext("2d");
    if (!context) return;
    if (contextSize !== size) context.font = fontAt((contextSize = size));
    measured = context.measureText(text);
    // Wrapping a very long word measures successive prefixes. Avoid retaining all of those strings.
    if (text.length <= 256) {
      if (metrics.size > 50_000) metrics.clear();
      metrics.set(key, measured);
    }
  }
  return measured;
}

export const canvasMeasure: Measure = (text, size) => (text ? (measureRun(text, size)?.width ?? text.length * size * 0.55) : 0);

/** Where the baseline of a line sits below its top: CSS puts half the leading above and half below the font's box. */
export function baselineOffset(size: number): number {
  let offset = baselines.get(size);
  if (offset === undefined) {
    const m = measureRun("Hg", size);
    offset = (LINE_HEIGHT * size + (m?.fontBoundingBoxAscent ?? size * 0.95) - (m?.fontBoundingBoxDescent ?? size * 0.25)) / 2;
    if (baselines.size > 1024) baselines.clear();
    baselines.set(size, offset);
  }
  return offset;
}

const layouts = new Map<string, TextLayout>();

export function resetTextMeasurements() {
  metrics.clear();
  layouts.clear();
  baselines.clear();
}

/** `layoutText` with the canvas's measure, remembered per text, size and width. */
export function cachedLayout(text: string, size: number, width: number | undefined): TextLayout {
  const key = `${size}|${width ?? ""}|${text}`;
  let found = layouts.get(key);
  if (!found) {
    found = layoutText(text, size, width, canvasMeasure);
    if (layouts.size > 30_000) layouts.clear();
    layouts.set(key, found);
  }
  return found;
}

/** Canvas glyphs may extend outside their alignment box, especially italics, combining marks, and oversized clusters. */
export function textPaintBox(p: TextPayload): Bounds {
  const layout = cachedLayout(p.text, p.size, p.width);
  const bounds: Bounds = [p.x, p.y, p.x + Math.max(layout.width, p.size * 0.5), p.y + layout.height];
  const baseline = baselineOffset(p.size);
  layout.lines.forEach(({ text, width }, i) => {
    if (!text || !width) return;
    const m = measureRun(trailingSpaces(text), p.size);
    if (!m) return;
    const x = p.x + lineOffset({ text, width }, layout.width, p.align);
    const y = p.y + baseline + i * p.size * LINE_HEIGHT;
    bounds[0] = Math.min(bounds[0], x - (m.actualBoundingBoxLeft ?? 0));
    bounds[1] = Math.min(bounds[1], y - (m.actualBoundingBoxAscent ?? 0));
    bounds[2] = Math.max(bounds[2], x + Math.max(width, m.actualBoundingBoxRight ?? 0));
    bounds[3] = Math.max(bounds[3], y + (m.actualBoundingBoxDescent ?? 0));
  });
  return bounds;
}
