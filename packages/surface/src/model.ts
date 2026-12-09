export const INKS = Object.freeze(["pen", "monoline", "fountain", "pencil", "marker", "highlighter"] as const);
export type KnownInk = (typeof INKS)[number];

export const PALETTE = {
  default: ["#202124ff", "#eceef2ff"],
  red: ["#b42318ff", "#ff8a80ff"],
  blue: ["#175cd3ff", "#84adffff"],
  green: ["#067647ff", "#75e0a7ff"],
  yellow: ["#facc1566", "#facc1566"],
} as const;
export type PaletteColor = keyof typeof PALETTE;
export type StrokeColor = PaletteColor | `#${string}`;

export type Position = { x: number; y: number };
export type Circle = Position & { radius: number };
export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

export type InkPoint = Position & {
  w: number;
  dt: number;
  force?: number;
  altitude?: number;
  azimuth?: number;
};

export type Stroke = {
  ink: string;
  color: StrokeColor;
  width: number;
  blend: "normal" | "multiply";
  group?: number;
  t0: number;
  seed?: number;
  points: readonly InkPoint[];
};

export const STROKE_LIMITS = Object.freeze({
  points: 20_000,
  bytes: 384_000,
  inkBytes: 64,
  coordinate: 1_000_000,
  width: 4_000,
  uint32: 0xffff_ffff,
  timestamp: Number.MAX_SAFE_INTEGER,
} as const);

export const A4_PORTRAIT = { width: 1000, height: 1414.2 } as const;
export const LETTER_PORTRAIT = { width: 1000, height: (1000 * 11) / 8.5 } as const;

const knownInks: ReadonlySet<string> = new Set(INKS);

export function inkForRendering(ink: string): KnownInk {
  return knownInks.has(ink) ? (ink as KnownInk) : "pen";
}

export function resolveStrokeColor(color: StrokeColor, dark: boolean): `#${string}` {
  if (color.startsWith("#")) return color as `#${string}`;
  return PALETTE[color as PaletteColor][dark ? 1 : 0];
}

// Nearest integer with exact halves rounded away from zero. This avoids Math.round, whose handling of
// values just below one half and of huge values has differed between JavaScript engines.
export function roundMagnitude(value: number): number {
  const magnitude = Math.abs(value);
  const floor = Math.floor(magnitude);
  const rounded = magnitude - floor >= 0.5 ? floor + 1 : floor;
  return value < 0 ? -rounded : rounded;
}
