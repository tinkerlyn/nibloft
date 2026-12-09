import { PALETTE, type PaletteColor } from "@nibloft/surface";
import type { MessageKey } from "@nibloft/shared";
import { PEN_COLORS } from "../ink/tools";
import type { SurfaceColor } from "../types";

/**
 * Colours and sizes of a board's objects (text, sticky notes, shapes), and the style each object tool remembers on
 * this device. Colours are the format's: palette tokens that follow the theme, then literal `#rrggbbaa` values authored
 * for a light background (docs/INK_FORMAT.md, "Color codes").
 */

const HEX = /^#[0-9a-f]{6}([0-9a-f]{2})?$/;

/** A colour as `#rrggbbaa` for a theme. An unknown token draws as `default`; a malformed value too. */
export function resolveSurfaceColor(color: unknown, dark: boolean): string {
  if (typeof color === "string") {
    if (HEX.test(color)) return color.length === 7 ? `${color}ff` : color;
    if (Object.hasOwn(PALETTE, color)) return PALETTE[color as PaletteColor][dark ? 1 : 0];
  }
  return PALETTE.default[dark ? 1 : 0];
}

const channels = (hex: string) => [1, 3, 5, 7].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** CSS `rgba()` of a colour. */
export function cssColor(color: unknown, dark: boolean): string {
  const [r, g, b, a] = channels(resolveSurfaceColor(color, dark));
  return `rgba(${r},${g},${b},${Math.round((a! / 255) * 1000) / 1000})`;
}

/** The board's own background in each theme, under which a translucent note colour is laid (see `noteFill`). */
export const BOARD_BACKGROUND = { light: "#ffffff", dark: "#18181b" } as const;

const noteCache = new Map<string, string>();

/**
 * A sticky note is opaque: its colour, if translucent, is laid over the board's background (white, or the dark
 * board), so that what lies under a note never shows through it.
 */
export function noteFill(color: unknown, dark: boolean): string {
  const key = `${String(color)}|${dark ? 1 : 0}`;
  let found = noteCache.get(key);
  if (!found) {
    const [r, g, b, a] = channels(resolveSurfaceColor(color, dark));
    const [br, bg, bb] = channels(`${dark ? BOARD_BACKGROUND.dark : BOARD_BACKGROUND.light}ff`);
    const k = a! / 255;
    const mix = (c: number, base: number) => Math.round(c * k + base * (1 - k));
    found = `rgb(${mix(r!, br!)},${mix(g!, bg!)},${mix(b!, bb!)})`;
    noteCache.set(key, found);
  }
  return found;
}

export const TEXT_COLORS: readonly SurfaceColor[] = PEN_COLORS;
export const STICKY_COLORS: readonly SurfaceColor[] = ["yellow", "#4ade8066", "#f472b666", "#60a5fa66", "#c084fc66", "#fb923c66"];
export const SHAPE_COLORS: readonly SurfaceColor[] = PEN_COLORS;
/** Fills of closed shapes; null is no fill. */
export const FILL_COLORS: readonly (SurfaceColor | null)[] = [null, "yellow", "#4ade8066", "#f472b666", "#60a5fa66", "#a1a1aa4d"];

/** Font sizes offered, in ink units (a board's 100 % shows an ink unit as a CSS pixel). */
export const TEXT_SIZES = [16, 24, 36, 56] as const;
export const STICKY_SIZES = [14, 20, 28, 40] as const;
export const SHAPE_WIDTHS = [1.5, 3, 6, 10] as const;
/** The contract's default font size of a sticky note. */
export const STICKY_DEFAULT_SIZE = 20;
export const STICKY_DEFAULT_SIDE = 220;

const NAMES: Record<string, MessageKey> = {
  default: "ink.colorBlack",
  blue: "ink.colorBlue",
  red: "ink.colorRed",
  green: "ink.colorGreen",
  yellow: "ink.colorYellow",
  "#7c3aedff": "ink.colorPurple",
  "#c2410cff": "ink.colorOrange",
  "#4ade8066": "ink.colorGreen",
  "#f472b666": "ink.colorPink",
  "#60a5fa66": "ink.colorBlue",
  "#c084fc66": "ink.colorPurple",
  "#fb923c66": "ink.colorOrange",
  "#a1a1aa4d": "whiteboard.colorGrey",
};

export const colorKey = (color: SurfaceColor | null): MessageKey =>
  color === null ? "whiteboard.noFill" : Object.hasOwn(NAMES, color) ? NAMES[color]! : "ink.colorCustom";

/** A swatch as it looks on a light background, opaque enough to be seen. */
export function swatchColor(color: SurfaceColor): string {
  const hex = resolveSurfaceColor(color, false);
  return hex.slice(7) !== "ff" ? `${hex.slice(0, 7)}cc` : hex.slice(0, 7);
}

// ---- What each object tool remembers ----

export type ShapeKind = "rect" | "ellipse" | "line" | "arrow";
export const SHAPE_KINDS: readonly ShapeKind[] = ["rect", "ellipse", "line", "arrow"];

export interface ObjectStyles {
  text: { color: SurfaceColor; size: number };
  sticky: { color: SurfaceColor; size: number };
  shape: { kind: ShapeKind; color: SurfaceColor; width: number; fill: SurfaceColor | null };
}

export const DEFAULT_STYLES: ObjectStyles = {
  text: { color: "default", size: TEXT_SIZES[1] },
  sticky: { color: "yellow", size: STICKY_DEFAULT_SIZE },
  shape: { kind: "rect", color: "default", width: SHAPE_WIDTHS[1], fill: null },
};

const KEY = "nibloft-board-styles";
const oneOf = <T>(value: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(value as T) ? (value as T) : fallback);

export function readStyles(): ObjectStyles {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<ObjectStyles> | null;
    if (!s || typeof s !== "object") return DEFAULT_STYLES;
    const d = DEFAULT_STYLES;
    return {
      text: { color: oneOf(s.text?.color, TEXT_COLORS, d.text.color), size: oneOf(s.text?.size, TEXT_SIZES, d.text.size) },
      sticky: { color: oneOf(s.sticky?.color, STICKY_COLORS, d.sticky.color), size: oneOf(s.sticky?.size, STICKY_SIZES, d.sticky.size) },
      shape: {
        kind: oneOf(s.shape?.kind, SHAPE_KINDS, d.shape.kind),
        color: oneOf(s.shape?.color, SHAPE_COLORS, d.shape.color),
        width: oneOf(s.shape?.width, SHAPE_WIDTHS, d.shape.width),
        fill: oneOf(s.shape?.fill, FILL_COLORS, d.shape.fill),
      },
    };
  } catch {
    return DEFAULT_STYLES;
  }
}

export function saveStyles(styles: ObjectStyles) {
  try {
    localStorage.setItem(KEY, JSON.stringify(styles));
  } catch {
    // Kept for this visit.
  }
}
