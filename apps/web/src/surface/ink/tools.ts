import type { StrokeColor } from "@nibloft/surface";
import type { FingerDrawing } from "./policy";

/**
 * The tools of an ink surface and what each remembers (its last colour and width), kept per browser so that each
 * device has its own pens, as the reader's are.
 */

export type ToolId = "pen" | "highlighter" | "eraser";
export type EraserMode = "stroke" | "precise";

/** Pen widths in ink units (1000 = the sheet's width, so 2 is about 0.4 mm on A4). */
export const PEN_WIDTHS = [1.2, 2, 3.2, 5] as const;
export const HIGHLIGHTER_WIDTHS = [10, 16, 24] as const;
/** Eraser radii in ink units. */
export const ERASER_SIZES = [5, 12, 26] as const;

/**
 * Colours: the palette's tokens first (they follow the theme where the paper is dark, and the iPad maps them to its
 * own), then a few literal ones. Highlighters keep the palette's translucent yellow and translucent literals.
 */
export const PEN_COLORS: readonly StrokeColor[] = ["default", "blue", "red", "green", "#7c3aedff", "#c2410cff"];
export const HIGHLIGHTER_COLORS: readonly StrokeColor[] = ["yellow", "#4ade8066", "#f472b666", "#60a5fa66"];

export interface ToolSettings {
  tool: ToolId;
  pen: { color: StrokeColor; width: number };
  highlighter: { color: StrokeColor; width: number };
  eraser: { mode: EraserMode; size: number };
  fingerDrawing: FingerDrawing;
  /** Whether a pen was ever used here (fingers then scroll from the first moment). */
  penSeen: boolean;
}

export const DEFAULT_TOOLS: ToolSettings = {
  tool: "pen",
  pen: { color: "default", width: PEN_WIDTHS[1] },
  highlighter: { color: "yellow", width: HIGHLIGHTER_WIDTHS[1] },
  eraser: { mode: "stroke", size: ERASER_SIZES[1] },
  fingerDrawing: "auto",
  penSeen: false,
};

const KEY = "nibloft-ink-tools";

const oneOf = <T>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);

export function readTools(): ToolSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<ToolSettings> | null;
    if (!saved || typeof saved !== "object") return DEFAULT_TOOLS;
    return {
      tool: oneOf(saved.tool, ["pen", "highlighter", "eraser"] as const, DEFAULT_TOOLS.tool),
      pen: { color: oneOf(saved.pen?.color, PEN_COLORS, DEFAULT_TOOLS.pen.color), width: oneOf(saved.pen?.width, PEN_WIDTHS, DEFAULT_TOOLS.pen.width) },
      highlighter: {
        color: oneOf(saved.highlighter?.color, HIGHLIGHTER_COLORS, DEFAULT_TOOLS.highlighter.color),
        width: oneOf(saved.highlighter?.width, HIGHLIGHTER_WIDTHS, DEFAULT_TOOLS.highlighter.width),
      },
      eraser: {
        mode: oneOf(saved.eraser?.mode, ["stroke", "precise"] as const, DEFAULT_TOOLS.eraser.mode),
        size: oneOf(saved.eraser?.size, ERASER_SIZES, DEFAULT_TOOLS.eraser.size),
      },
      fingerDrawing: oneOf(saved.fingerDrawing, ["auto", "on", "off"] as const, "auto"),
      penSeen: saved.penSeen === true,
    };
  } catch {
    return DEFAULT_TOOLS;
  }
}

export function saveTools(settings: ToolSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // Storage blocked: the choice lasts for this visit.
  }
}

/** The widths offered for a tool (the eraser's sizes for the eraser). */
export const widthsOf = (tool: ToolId): readonly number[] => (tool === "pen" ? PEN_WIDTHS : tool === "highlighter" ? HIGHLIGHTER_WIDTHS : ERASER_SIZES);
