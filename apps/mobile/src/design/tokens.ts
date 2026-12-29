/**
 * Nibloft for iPad: design tokens.
 *
 * One set of values for every screen of the iPad app, so that it reads as one product and as the same product as the
 * web app. The layout that uses them is specified in `apps/mobile/docs/design/shell.md`, the components in
 * `apps/mobile/docs/design/components.md`.
 *
 * Rules for this file:
 * - Plain TypeScript with no imports: it compiles on its own (`tsc --strict --noEmit`), before the app scaffold exists.
 * - Every value taken from the web app names its source (file, and the class or variable) in a comment. A value that
 *   has no web source says "iPad" and why. When the web changes one of these, change it here in the same PR.
 * - Colours are sRGB strings React Native and UIColor both accept (`#rrggbb` or `rgba(r, g, b, a)`).
 *   The web uses Tailwind CSS v4 (apps/web/package.json), whose default palette is defined in OKLCH; the hex values in
 *   `tw` below are that palette's sRGB equivalents (the same values as Tailwind v3, which v4 was tuned to match).
 * - Sizes are iOS points. Text sizes are given at the default Dynamic Type size (Large) with the text style they scale
 *   with; see `typography`.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

export type Scheme = "light" | "dark";

/** A value for each appearance. */
export interface Themed<T = string> {
  readonly light: T;
  readonly dark: T;
}

/** The value for the current appearance. */
export function themed<T>(value: Themed<T>, scheme: Scheme): T {
  return scheme === "dark" ? value.dark : value.light;
}

/** `#rrggbb` at an opacity, as `rgba()`. Only for the hex constants of this file. */
export function withAlpha(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Tailwind palette (the web's colour vocabulary). Only the steps the web app uses are listed.
// Source: Tailwind CSS v4 default theme, as used by apps/web (apps/web/src/index.css `@import "tailwindcss"`).
// ---------------------------------------------------------------------------------------------------------------------

export const tw = {
  white: "#ffffff",
  neutral50: "#fafafa",
  neutral100: "#f5f5f5",
  neutral200: "#e5e5e5",
  neutral300: "#d4d4d4",
  neutral400: "#a3a3a3",
  neutral500: "#737373",
  neutral600: "#525252",
  neutral700: "#404040",
  neutral800: "#262626",
  neutral900: "#171717",
  neutral950: "#0a0a0a",
  stone100: "#f5f5f4",
  zinc900: "#18181b",
  blue100: "#dbeafe",
  blue200: "#bfdbfe",
  blue300: "#93c5fd",
  blue400: "#60a5fa",
  blue500: "#3b82f6",
  blue600: "#2563eb",
  blue900: "#1e3a8a",
  blue950: "#172554",
  red50: "#fef2f2",
  red100: "#fee2e2",
  red200: "#fecaca",
  red300: "#fca5a5",
  red400: "#f87171",
  red600: "#dc2626",
  red700: "#b91c1c",
  red900: "#7f1d1d",
  red950: "#450a0a",
  amber50: "#fffbeb",
  amber100: "#fef3c7",
  amber200: "#fde68a",
  amber300: "#fcd34d",
  amber500: "#f59e0b",
  amber600: "#d97706",
  amber800: "#92400e",
  amber900: "#78350f",
  amber950: "#451a03",
  orange100: "#ffedd5",
  orange200: "#fed7aa",
  orange900: "#7c2d12",
  yellow100: "#fef9c3",
  yellow200: "#fef08a",
  yellow800: "#854d0e",
  yellow900: "#713f12",
  green100: "#dcfce7",
  green200: "#bbf7d0",
  green900: "#14532d",
  purple100: "#f3e8ff",
  purple200: "#e9d5ff",
  purple900: "#581c87",
  pink100: "#fce7f3",
  pink200: "#fbcfe8",
  pink600: "#db2777",
  pink900: "#831843",
  rose400: "#fb7185",
  rose600: "#e11d48",
} as const;

// ---------------------------------------------------------------------------------------------------------------------
// Colour roles
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Semantic colours of the interface. Feature code uses these roles, never `tw` directly, so that light and dark and
 * any later retuning stay in one place.
 */
export const colors = {
  /** Page and content background. Web: apps/web/src/index.css `body { bg-white dark:bg-neutral-900 }`. */
  background: { light: tw.white, dark: tw.neutral900 },
  /**
   * Sidebar column, when it is not glass (Reduce Transparency, or the opaque fallback).
   * Web: apps/web/src/components/SidebarLayout.tsx `bg-neutral-50 dark:bg-neutral-950`.
   */
  sidebarBackground: { light: tw.neutral50, dark: tw.neutral950 },
  /**
   * Inspector column, opaque fallback. iPad: the web has no inspector; it uses the sidebar's tint so both side columns
   * read as one material.
   */
  inspectorBackground: { light: tw.neutral50, dark: tw.neutral950 },
  /**
   * Quiet fills: callouts, code, inputs at rest, segmented control track.
   * Web: apps/web/src/index.css `.nibloft-content pre { bg-neutral-100 dark:bg-neutral-800 }`.
   */
  fillSecondary: { light: tw.neutral100, dark: tw.neutral800 },
  /** Pointer hover on rows and ghost buttons. Web: apps/web/src/components/AppShell.tsx `hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60`. */
  fillHover: { light: withAlpha(tw.neutral200, 0.5), dark: withAlpha(tw.neutral800, 0.6) },
  /** Selected sidebar row. Web: apps/web/src/components/PageTree.tsx `bg-neutral-200/80 dark:bg-neutral-800`. */
  fillSelected: { light: withAlpha(tw.neutral200, 0.8), dark: tw.neutral800 },
  /** Pressed state of rows (iPad: touch has no hover, so the press shows one step stronger than the selection). */
  fillPressed: { light: tw.neutral200, dark: tw.neutral700 },

  /** Main text. Web: apps/web/src/index.css `body { text-neutral-900 dark:text-neutral-100 }`. */
  labelPrimary: { light: tw.neutral900, dark: tw.neutral100 },
  /** Secondary text, sidebar destinations at rest. Web: apps/web/src/components/AppShell.tsx `text-neutral-600 dark:text-neutral-400`. */
  labelSecondary: { light: tw.neutral600, dark: tw.neutral400 },
  /** Section headers, metadata, captions. Web: apps/web/src/components/AppShell.tsx SectionHeader `text-neutral-500`. */
  labelTertiary: { light: tw.neutral500, dark: tw.neutral500 },
  /**
   * Placeholders, disclosure chevrons, disabled text.
   * Web: apps/web/src/components/PageTree.tsx chevron `text-neutral-400`; apps/web/src/pages/PagePage.tsx title
   * `placeholder:text-neutral-300 dark:placeholder:text-neutral-600`.
   */
  labelQuaternary: { light: tw.neutral400, dark: tw.neutral600 },
  /** Checked to-do text. Web: apps/web/src/index.css taskList `[data-checked] text-neutral-400 dark:text-neutral-500`. */
  labelDone: { light: tw.neutral400, dark: tw.neutral500 },

  /** Hairlines between regions and rows. Web: apps/web/src/components/SidebarLayout.tsx `border-neutral-200 dark:border-neutral-800`. */
  separator: { light: tw.neutral200, dark: tw.neutral800 },
  /** Input borders and stronger lines. Web: apps/web/src/components/ui.tsx Field `border-neutral-300 dark:border-neutral-700`. */
  separatorStrong: { light: tw.neutral300, dark: tw.neutral700 },
  /** Quote bar. Web: apps/web/src/index.css `.nibloft-content blockquote { border-neutral-300 dark:border-neutral-600 }`. */
  quoteBar: { light: tw.neutral300, dark: tw.neutral600 },

  /**
   * App tint: links, selection in system controls, focus, prominent toolbar buttons, the focused pane line.
   * Web: apps/web/src/index.css `.nibloft-content a { text-blue-600 dark:text-blue-400 }`.
   */
  tint: { light: tw.blue600, dark: tw.blue400 },
  /** Text and icons on a `tint` fill. iPad: white on blue-600 is 5.2:1; neutral-950 on blue-400 is 7.9:1. */
  onTint: { light: tw.white, dark: tw.neutral950 },
  /** Link underline. Web: apps/web/src/index.css `.nibloft-content a { decoration-blue-300 }`. */
  linkUnderline: { light: tw.blue300, dark: withAlpha(tw.blue400, 0.5) },
  /** Keyboard focus ring (UIFocusEffect tint for custom views). Web: apps/web/src/index.css checkbox `outline-blue-500`. */
  focusRing: { light: tw.blue500, dark: tw.blue400 },
  /** Checked to-do box. Web: apps/web/src/index.css taskList checkbox `:checked border-[#2383e2] bg-[#2383e2]`. */
  checkbox: { light: "#2383e2", dark: "#2383e2" },
  /**
   * Neutral primary button of forms and dialogs, as the web draws it. Used only where `shell.md` says so (see the open
   * question on primary buttons); prominent system buttons use `tint`.
   * Web: apps/web/src/components/ui.tsx Button primary `bg-neutral-900 text-white dark:bg-white dark:text-neutral-900`.
   */
  buttonNeutralFill: { light: tw.neutral900, dark: tw.white },
  buttonNeutralLabel: { light: tw.white, dark: tw.neutral900 },

  /** Destructive actions and errors. Web: apps/web/src/index.css `.mermaid-error { text-red-600 dark:text-red-400 }`. */
  danger: { light: tw.red600, dark: tw.red400 },
  /** Count badge on Reminders. Web: apps/web/src/components/AppShell.tsx `bg-red-600 text-white`. */
  badge: { light: tw.red600, dark: tw.red600 },
  onBadge: { light: tw.white, dark: tw.white },
  /** Warning glyph (update available, sync error in the sidebar). Web: apps/web/src/components/AppShell.tsx `text-amber-500`. */
  warning: { light: tw.amber500, dark: tw.amber500 },

  /** Drop indicator line (before/after a row). Web: apps/web/src/components/PageTree.tsx `shadow-[inset_0_2px_0_#3b82f6]`. */
  dropLine: { light: tw.blue500, dark: tw.blue500 },
  /** Drop "inside" a row. Web: apps/web/src/components/PageTree.tsx `bg-blue-100 dark:bg-blue-950`. */
  dropInside: { light: tw.blue100, dark: tw.blue950 },
  /** Selected block or equation. Web: apps/web/src/index.css `.math-selected { bg-blue-100 dark:bg-blue-900/40 }`. */
  selectionFill: { light: tw.blue100, dark: withAlpha(tw.blue900, 0.4) },

  /** Inline code. Web: apps/web/src/index.css `.nibloft-content code { text-rose-600 dark:text-rose-400 }`. */
  inlineCode: { light: tw.rose600, dark: tw.rose400 },

  /** Passage with a comment. Web: apps/web/src/index.css `.comment-highlight { bg-amber-100/60 border-amber-300; dark: bg-amber-900/30 border-amber-600 }`. */
  commentHighlightFill: { light: withAlpha(tw.amber100, 0.6), dark: withAlpha(tw.amber900, 0.3) },
  commentHighlightLine: { light: tw.amber300, dark: tw.amber600 },
  /** The comment being read. Web: apps/web/src/index.css `.comment-highlight-active { bg-amber-200/80 dark:bg-amber-800/50 }`. */
  commentHighlightActive: { light: withAlpha(tw.amber200, 0.8), dark: withAlpha(tw.amber800, 0.5) },

  /** Loading placeholder bars. Web: apps/web/src/index.css `.nt-skeleton-bar { bg-neutral-200/70 dark:bg-neutral-800 }`. */
  skeleton: { light: withAlpha(tw.neutral200, 0.7), dark: tw.neutral800 },

  /** The mark of a row that waits for another one. Web: apps/web/src/database/blocked.tsx `text-amber-600 dark:text-amber-400`. */
  blocked: { light: tw.amber600, dark: tw.amber300 },

  /** Dimming behind a sheet or an overlaid sidebar. iPad: the system dimming view; listed for custom overlays only. */
  scrim: { light: "rgba(0, 0, 0, 0.18)", dark: "rgba(0, 0, 0, 0.45)" },
} as const satisfies Record<string, Themed>;

/**
 * The sync status pill: failed, offline, sending. Nothing shows while everything is saved.
 * Web: apps/web/src/components/SyncStatus.tsx (the three `pill` variants).
 */
export const syncStatus = {
  failed: { background: { light: tw.red50, dark: tw.red950 }, label: { light: tw.red700, dark: tw.red300 } },
  offline: { background: { light: tw.amber50, dark: tw.amber950 }, label: { light: tw.amber800, dark: tw.amber300 } },
  syncing: { background: { light: tw.neutral100, dark: tw.neutral800 }, label: { light: tw.neutral600, dark: tw.neutral300 } },
} as const satisfies Record<string, { background: Themed; label: Themed }>;

/** "Waiting on 2 rows": apps/web/src/database/RowLinks.tsx `bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200`. */
export const waitingNotice = {
  background: { light: tw.amber50, dark: withAlpha(tw.amber950, 0.6) },
  label: { light: tw.amber800, dark: tw.amber200 },
} as const satisfies { background: Themed; label: Themed };

/** The lock badge. Web: apps/web/src/page-types/SurfaceFrame.tsx `bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300`. */
export const lockBadge = {
  background: { light: tw.amber50, dark: withAlpha(tw.amber950, 0.6) },
  label: { light: tw.amber800, dark: tw.amber300 },
} as const satisfies { background: Themed; label: Themed };

// ---------------------------------------------------------------------------------------------------------------------
// Surfaces under content that is not the interface (paper, the PDF desk, the board)
// ---------------------------------------------------------------------------------------------------------------------

export const surfaces = {
  /** Around PDF pages. Web: apps/web/src/index.css `.nt-reader-scroller { background: #f5f5f4 } .dark … { #0a0a0a }`. */
  readerDesk: { light: tw.stone100, dark: tw.neutral950 },
  /** A PDF page in dark mode is dimmed, never inverted. Web: apps/web/src/index.css `.dark .nt-reader[data-dim] .nt-reader-page { background: #d4d4d4 }`. */
  readerPageDimmed: "#d4d4d4",
  /** Brightness applied to a dimmed page and its marks. Web: apps/web/src/index.css `filter: brightness(0.8) contrast(1.05)`. */
  readerDimFilter: { brightness: 0.8, contrast: 1.05 },
  /** Whiteboard canvas. Web: apps/web/src/surface/whiteboard/WhiteboardSurface.tsx `background: dark ? "#18181b" : "#ffffff"`. */
  whiteboard: { light: tw.white, dark: tw.zinc900 },
  /**
   * Notebook paper. Paper stays light in dark mode unless the person asks for dark paper.
   * Web: apps/web/src/surface/notebook/paper.ts `paperColors()`.
   */
  paper: {
    light: { background: "#ffffff", line: "rgba(96, 130, 180, 0.30)", dot: "rgba(90, 100, 120, 0.45)", margin: "rgba(214, 90, 90, 0.40)" },
    dark: { background: "#1d1e20", line: "rgba(150, 170, 200, 0.24)", dot: "rgba(170, 180, 200, 0.42)", margin: "rgba(230, 120, 120, 0.35)" },
  },
  /** Cover placeholder. Web: apps/web/src/components/PageCover.tsx BANNER `bg-neutral-100 dark:bg-neutral-800`. */
  coverPlaceholder: { light: tw.neutral100, dark: tw.neutral800 },
} as const;

// ---------------------------------------------------------------------------------------------------------------------
// Option chips (select, multi-select and status cells), block text colours
// ---------------------------------------------------------------------------------------------------------------------

/** The nine option colours. Web: packages/shared/src/databases.ts `OPTION_COLORS`. */
export type OptionColor = "gray" | "brown" | "orange" | "yellow" | "green" | "blue" | "purple" | "pink" | "red";

/**
 * Chip fill and label for each option colour.
 * Web: apps/web/src/database/format.ts `OPTION_CLASSES` (e.g. gray `bg-neutral-200 text-neutral-800
 * dark:bg-neutral-700 dark:text-neutral-100`; the others `bg-{c}-200 text-{c}-900 dark:bg-{c}-900/60 dark:text-{c}-100`,
 * brown being amber at 70%).
 */
export const optionChip: Record<OptionColor, { fill: Themed; label: Themed }> = {
  gray: { fill: { light: tw.neutral200, dark: tw.neutral700 }, label: { light: tw.neutral800, dark: tw.neutral100 } },
  brown: { fill: { light: withAlpha(tw.amber200, 0.7), dark: withAlpha(tw.amber900, 0.6) }, label: { light: tw.amber900, dark: tw.amber100 } },
  orange: { fill: { light: tw.orange200, dark: withAlpha(tw.orange900, 0.6) }, label: { light: tw.orange900, dark: tw.orange100 } },
  yellow: { fill: { light: tw.yellow200, dark: withAlpha(tw.yellow800, 0.6) }, label: { light: tw.yellow900, dark: tw.yellow100 } },
  green: { fill: { light: tw.green200, dark: withAlpha(tw.green900, 0.6) }, label: { light: tw.green900, dark: tw.green100 } },
  blue: { fill: { light: tw.blue200, dark: withAlpha(tw.blue900, 0.6) }, label: { light: tw.blue900, dark: tw.blue100 } },
  purple: { fill: { light: tw.purple200, dark: withAlpha(tw.purple900, 0.6) }, label: { light: tw.purple900, dark: tw.purple100 } },
  pink: { fill: { light: tw.pink200, dark: withAlpha(tw.pink900, 0.6) }, label: { light: tw.pink900, dark: tw.pink100 } },
  red: { fill: { light: tw.red200, dark: withAlpha(tw.red900, 0.6) }, label: { light: tw.red900, dark: tw.red100 } },
};

/**
 * Text and background colours a block or a passage can have (the block menu's "Color").
 * Web: apps/web/src/index.css `--nt-{color}` and `--nt-{color}-bg` (`:root` and `.dark`).
 */
export const blockColor: Record<OptionColor, { text: Themed; background: Themed }> = {
  gray: { text: { light: "#787774", dark: "#9b9b9b" }, background: { light: "#f1f1ef", dark: "#2f2f2f" } },
  brown: { text: { light: "#9f6b53", dark: "#ba856f" }, background: { light: "#f4eeee", dark: "#4a3228" } },
  orange: { text: { light: "#d9730d", dark: "#c77d48" }, background: { light: "#fbecdd", dark: "#5c3b23" } },
  yellow: { text: { light: "#cb912f", dark: "#ca9849" }, background: { light: "#fbf3db", dark: "#564328" } },
  green: { text: { light: "#448361", dark: "#529e72" }, background: { light: "#edf3ec", dark: "#243d30" } },
  blue: { text: { light: "#337ea9", dark: "#5e87c9" }, background: { light: "#e7f3f8", dark: "#143a4e" } },
  purple: { text: { light: "#9065b0", dark: "#9d68d3" }, background: { light: "#f6f3f9", dark: "#3c2d49" } },
  pink: { text: { light: "#c14c8a", dark: "#d15796" }, background: { light: "#faf1f5", dark: "#4e2c3c" } },
  red: { text: { light: "#d44c47", dark: "#df5452" }, background: { light: "#fdebec", dark: "#522e2a" } },
};

// ---------------------------------------------------------------------------------------------------------------------
// Reader annotations and the four study colours
// ---------------------------------------------------------------------------------------------------------------------

/** Annotation colours. Web: packages/shared/src/annotations.ts `ANNOTATION_COLORS`. */
export type AnnotationColor = "yellow" | "green" | "blue" | "pink" | "purple" | "orange" | "red" | "gray";

/**
 * Solid colour of each annotation colour: the mark on the page, dots, bars and swatches.
 * Web: apps/web/src/lib/reader.ts `ANNOTATION_HEX` (kept in step with apps/web/src/index.css `--nt-mark-*`).
 */
export const annotationColor: Record<AnnotationColor, string> = {
  yellow: "#facc15",
  green: "#4ade80",
  blue: "#60a5fa",
  pink: "#f472b6",
  purple: "#c084fc",
  orange: "#fb923c",
  red: "#f87171",
  gray: "#a3a3a3",
};

/** How marks are drawn over a PDF page. Web: apps/web/src/reader/Marks.tsx `TextMarks` and apps/web/src/index.css `.nt-reader-marks`. */
export const annotationMark = {
  /** Highlight fill opacity at rest and when active or flashing. Web: Marks.tsx `fillOpacity={on ? 0.6 : 0.42}`. */
  highlightOpacity: 0.42,
  highlightOpacityActive: 0.6,
  /** Highlights multiply with the page, like a marker on paper. Web: index.css `.nt-reader-marks { mix-blend-mode: multiply }`. */
  highlightBlend: "multiply",
  /** Underline and strike line width, in points regardless of zoom. Web: Marks.tsx `strokeWidth={2}` with non-scaling stroke. */
  lineWidth: 2,
  /** Area (region) fill and outline. Web: Marks.tsx `fillOpacity={on ? 0.16 : 0.08}`, `strokeWidth={on ? 2.5 : 1.5}`. */
  regionFillOpacity: 0.08,
  regionFillOpacityActive: 0.16,
  regionLineWidth: 1.5,
  regionLineWidthActive: 2.5,
} as const;

/** The four study colours, in the order the palette shows them. */
export type StudyColor = "yellow" | "green" | "blue" | "pink";
export const STUDY_COLORS: readonly StudyColor[] = ["yellow", "green", "blue", "pink"];

/**
 * The reader's four study colours. Their meaning is each person's label (ReaderSettings.colorLabels); these are the
 * default labels, shown in the person's language. Always show the label with the colour (palette, annotation list,
 * VoiceOver), never the colour alone.
 *
 * - `label`: default meaning. Web: docs/READER.md, settings table, `colorLabels` (yellow "Key term", green "Example",
 *   blue "Definition", pink "Likely on the exam").
 * - `mark`: the solid colour, see `annotationColor`.
 * - `highlight`: the mark at the highlight opacity, for previews where blending is not available.
 * - `pen`: the matching pen ink. Web: apps/web/src/reader/interactions.tsx `PEN_COLORS` (blue #2563eb, green #16a34a);
 *   yellow takes the web's "orange" pen (#ca8a04), which is the yellow the pen offers. Pink has no pen on the web:
 *   iPad uses Tailwind pink-600 so every study colour can also be written in.
 * - `chip`: the option chip of the same colour (labels such as "Likely on the exam" under a quote), see `optionChip`.
 */
export const studyColor: Record<StudyColor, { label: string; mark: string; highlight: string; pen: string; chip: OptionColor }> = {
  yellow: { label: "Key term", mark: annotationColor.yellow, highlight: withAlpha(annotationColor.yellow, 0.42), pen: "#ca8a04", chip: "yellow" },
  green: { label: "Example", mark: annotationColor.green, highlight: withAlpha(annotationColor.green, 0.42), pen: "#16a34a", chip: "green" },
  blue: { label: "Definition", mark: annotationColor.blue, highlight: withAlpha(annotationColor.blue, 0.42), pen: "#2563eb", chip: "blue" },
  pink: { label: "Likely on the exam", mark: annotationColor.pink, highlight: withAlpha(annotationColor.pink, 0.42), pen: tw.pink600, chip: "pink" },
};

/** The colour new highlights take. Web: docs/READER.md settings table, `defaultColor` `yellow`. */
export const defaultStudyColor: StudyColor = "yellow";

/**
 * Pen colours of the PDF reader, each listed with the annotation colour it files under.
 * Web: apps/web/src/reader/interactions.tsx `PEN_COLORS` (and apps/web/src/reader/ink.ts `INK_COLORS`).
 */
export const readerPenColors: readonly { color: string; annotation: AnnotationColor }[] = [
  { color: "#1f2937", annotation: "gray" },
  { color: "#2563eb", annotation: "blue" },
  { color: "#dc2626", annotation: "red" },
  { color: "#16a34a", annotation: "green" },
  { color: "#ca8a04", annotation: "orange" },
];

/** Highlighter colours of the reader (the four study colours first). Web: apps/web/src/reader/interactions.tsx `HIGHLIGHTER_COLORS`. */
export const readerHighlighterColors: readonly AnnotationColor[] = ["yellow", "green", "blue", "pink", "orange"];

/** Pen and highlighter widths of the reader, in points of a page at 100%. Web: apps/web/src/reader/ink.ts `INK_WIDTHS`. */
export const readerInkWidths = { pen: [1.5, 2.5, 4.5], highlighter: [10, 16, 24] } as const;

/**
 * Ink colours of Notebook and Whiteboard strokes, as stored (`#rrggbbaa`), for light and dark.
 * Web: packages/surface/src/model.ts `PALETTE` ([light, dark]). Strokes keep the palette name, so a stroke changes
 * colour with the appearance; a custom `#rrggbb` stroke does not.
 */
export const canvasInk = {
  default: { light: "#202124ff", dark: "#eceef2ff" },
  red: { light: "#b42318ff", dark: "#ff8a80ff" },
  blue: { light: "#175cd3ff", dark: "#84adffff" },
  green: { light: "#067647ff", dark: "#75e0a7ff" },
  yellow: { light: "#facc1566", dark: "#facc1566" },
} as const satisfies Record<string, Themed>;

// ---------------------------------------------------------------------------------------------------------------------
// Page types
// ---------------------------------------------------------------------------------------------------------------------

export type PageType = "document" | "file" | "notebook" | "whiteboard";

/**
 * Glyph of each page type. `lucide` is the web's icon (same shape on iPad, exported as a template image);
 * `sfSymbol` is a fallback for system menus that only take symbols. The glyph is tinted `labelTertiary` like the web's,
 * not a colour per type (see the open questions in shell.md).
 * Web: apps/web/src/page-types/PageTypeIcon.tsx; apps/web/src/lib/icons.tsx `TypeGlyph` (`text-neutral-500 dark:text-neutral-400`).
 */
export const pageTypeGlyph: Record<PageType | "unknown" | "database", { lucide: string; sfSymbol: string }> = {
  document: { lucide: "file-text", sfSymbol: "doc.text" },
  file: { lucide: "file-type", sfSymbol: "doc.richtext" },
  notebook: { lucide: "notebook-pen", sfSymbol: "book.closed" },
  whiteboard: { lucide: "presentation", sfSymbol: "rectangle.on.rectangle" },
  unknown: { lucide: "file-question-mark", sfSymbol: "questionmark.text.page" },
  /** Web: apps/web/src/lib/icons.tsx `PageGlyph` uses `Rows3` for rows; databases use their own icon or a table glyph. */
  database: { lucide: "table", sfSymbol: "tablecells" },
};

// ---------------------------------------------------------------------------------------------------------------------
// Typography
// ---------------------------------------------------------------------------------------------------------------------

/** UIKit text styles. Every text in the app scales with one of them (Dynamic Type). */
export type TextStyle = "largeTitle" | "title1" | "title2" | "title3" | "headline" | "body" | "callout" | "subheadline" | "footnote" | "caption1" | "caption2";

export type FontWeight = "400" | "500" | "600" | "700";

export interface TypeToken {
  /** Size in points at the default Dynamic Type size (Large). */
  readonly size: number;
  /** Line height in points at Large; scale it with the same factor as `size`. */
  readonly lineHeight: number;
  readonly weight: FontWeight;
  /** The text style it scales with (UIFontMetrics(forTextStyle:)). */
  readonly textStyle: TextStyle;
  /** Letter spacing in points, if any. */
  readonly tracking?: number;
  /** Largest scale allowed (React Native `maxFontSizeMultiplier`); omitted means no limit. */
  readonly maxScale?: number;
}

/**
 * The type scale. The font is the system font (SF Pro; SF Mono for code), as on the web: apps/web/src/index.css
 * `@theme { --font-sans: ui-sans-serif, system-ui, -apple-system, … }`.
 *
 * Content sizes follow the web's proportions with the iPad's 17 pt body in place of the web's 16 px: the web's
 * `.nibloft-content` is 16/28 with h1 30, h2 24, h3 20 (apps/web/src/index.css), multiplied by 17/16.
 * Interface sizes are the iPadOS defaults for the same text style.
 *
 * Scaling: native text uses `UIFontMetrics(forTextStyle: textStyle).scaledValue(for: size)`. React Native scales all text
 * by one factor; React Native text must take the factor of its own style from the design module's native helper
 * (components.md, "Text") rather than `allowFontScaling` alone, so that captions don't grow as fast as titles.
 */
/** React Native font-scale threshold for the accessibility text layout. */
export const typeScale = { accessibility: 1.5 } as const;

export const typography = {
  /** Page title above a Document or database. Web: apps/web/src/pages/PagePage.tsx `text-3xl … sm:text-4xl font-bold` (36/40). */
  pageTitle: { size: 38, lineHeight: 44, weight: "700", textStyle: "largeTitle", tracking: -0.4 },
  /** Page icon above the title (emoji). Web: apps/web/src/components/IconPicker.tsx `text-5xl` (48). */
  pageIcon: { size: 52, lineHeight: 60, weight: "400", textStyle: "largeTitle", maxScale: 1.5 },
  /** Web: apps/web/src/index.css `.nibloft-content h1 { text-3xl font-bold }` (30). */
  heading1: { size: 32, lineHeight: 40, weight: "700", textStyle: "title1" },
  /** Web: apps/web/src/index.css `.nibloft-content h2 { text-2xl font-semibold }` (24). */
  heading2: { size: 25, lineHeight: 32, weight: "600", textStyle: "title2" },
  /** Web: apps/web/src/index.css `.nibloft-content h3 { text-xl font-semibold }` (20). */
  heading3: { size: 21, lineHeight: 28, weight: "600", textStyle: "title3" },
  /** Document body. Web: apps/web/src/index.css `.nibloft-content { text-[16px] leading-7 }` (16/28). */
  contentBody: { size: 17, lineHeight: 29, weight: "400", textStyle: "body" },
  /** Code in a code block. Web: apps/web/src/index.css `.nibloft-content pre { text-sm font-mono }` (14). */
  contentCode: { size: 15, lineHeight: 22, weight: "400", textStyle: "subheadline" },

  /** Window toolbar title. iPadOS navigation bar title. */
  toolbarTitle: { size: 17, lineHeight: 22, weight: "600", textStyle: "headline" },
  /** Toolbar subtitle (breadcrumb, page indicator, sync state). iPadOS navigation item subtitle. */
  toolbarSubtitle: { size: 13, lineHeight: 16, weight: "400", textStyle: "footnote" },
  /** iPad tree only. Keep the shared body and caption styles used in settings and other screens independent. */
  treeTitle: { size: 15, lineHeight: 20, weight: "400", textStyle: "subheadline" },
  treeHeader: { size: 17, lineHeight: 22, weight: "600", textStyle: "headline" },
  /** Sidebar rows and destinations. iPadOS sidebar list (body). The web's text-sm (14) is scaled to the iPad body. */
  sidebarRow: { size: 17, lineHeight: 22, weight: "400", textStyle: "body" },
  /** Sidebar row, selected. Web: apps/web/src/components/PageTree.tsx selected `font-medium`; iPadOS sidebars use semibold. */
  sidebarRowSelected: { size: 17, lineHeight: 22, weight: "600", textStyle: "body" },
  /** Sidebar section header (Favorites, a space, Shared). Web: AppShell.tsx SectionHeader `text-xs font-medium` (12). */
  sidebarSection: { size: 13, lineHeight: 18, weight: "600", textStyle: "footnote" },
  /** Inspector section titles. */
  inspectorSection: { size: 15, lineHeight: 20, weight: "600", textStyle: "subheadline" },
  /** Property names in the inspector and under a title. */
  propertyName: { size: 15, lineHeight: 20, weight: "400", textStyle: "subheadline" },
  /** Property values. */
  propertyValue: { size: 15, lineHeight: 20, weight: "400", textStyle: "subheadline" },
  /** Option chips. Web: apps/web/src/database/OptionPicker.tsx `text-xs` (12). */
  chip: { size: 13, lineHeight: 18, weight: "500", textStyle: "footnote" },
  /** Table cells of a database. Web: apps/web/src/database (table `text-sm`, 14). */
  tableCell: { size: 15, lineHeight: 20, weight: "400", textStyle: "subheadline" },
  /** Table header. */
  tableHeader: { size: 13, lineHeight: 18, weight: "500", textStyle: "footnote" },
  /** Annotation and comment cards. */
  cardBody: { size: 15, lineHeight: 20, weight: "400", textStyle: "subheadline" },
  cardMeta: { size: 13, lineHeight: 16, weight: "400", textStyle: "footnote" },
  /** Buttons with text (sheets, banners, empty states). */
  button: { size: 17, lineHeight: 22, weight: "600", textStyle: "headline" },
  /** Timer readout. Web: apps/server/plugins/timer/assets/ui.js `.timer-clock`. */
  timerClock: { size: 52, lineHeight: 56, weight: "600", textStyle: "largeTitle", maxScale: 2 },
  /** Small badges (counts). Web: AppShell.tsx reminders badge `text-[11px] font-semibold`. */
  badge: { size: 11, lineHeight: 16, weight: "600", textStyle: "caption2", maxScale: 2 },
  /** Status pill text. Web: apps/web/src/components/SyncStatus.tsx `text-xs` (12). */
  statusPill: { size: 12, lineHeight: 16, weight: "500", textStyle: "caption1" },
  /** Empty and error states: title and message. */
  stateTitle: { size: 20, lineHeight: 25, weight: "600", textStyle: "title3" },
  stateMessage: { size: 15, lineHeight: 20, weight: "400", textStyle: "subheadline" },
  /** Keyboard shortcut hints. Web: AppShell.tsx `kbd text-[10px]`. */
  shortcutHint: { size: 12, lineHeight: 16, weight: "500", textStyle: "caption1" },
} as const satisfies Record<string, TypeToken>;

// ---------------------------------------------------------------------------------------------------------------------
// Spacing, radii
// ---------------------------------------------------------------------------------------------------------------------

/** A 4-point scale, the same steps as Tailwind's spacing (1 = 4 px) used across apps/web. */
export const space = {
  0: 0,
  0.5: 2,
  1: 4,
  1.5: 6,
  2: 8,
  3: 12,
  4: 16,
  5: 20,
  6: 24,
  8: 32,
  10: 40,
  12: 48,
  16: 64,
  24: 96,
} as const;

/**
 * Corner radii. Small things keep the web's radii; containers follow iPadOS 26, whose glass panels are concentric with
 * the window's corners.
 */
export const radius = {
  /** Option chips, inline code. Web: apps/web/src/database/OptionPicker.tsx `rounded` (4). */
  chip: 4,
  /** Fields, small buttons, menu rows. Web: apps/web/src/components/ui.tsx Button/Field `rounded-md` (6). */
  control: 6,
  /** Popovers drawn by the app, thumbnails. Web: apps/web/src/database/Popover.tsx `rounded-lg` (8). */
  popover: 8,
  /** Sidebar row selection, segmented control, search field. iPad (iPadOS 26 sidebar selection). */
  row: 10,
  /** Cards: annotation cards, comment cards, type cards in New page, callouts. Web: apps/web/src/components/ui.tsx Modal `rounded-xl` (12). */
  card: 12,
  /** Floating panels the app draws (overlay inspector, page card). iPad: concentric with a 26 pt glass inset. */
  panel: 24,
  /** Capsules: status pills, toolbar groups drawn by the app, the Pencil palette. */
  capsule: 9999,
} as const;

// ---------------------------------------------------------------------------------------------------------------------
// Materials and elevation
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Materials. Liquid Glass is drawn by the system: the sidebar and inspector columns, navigation bar items, menus,
 * popovers and sheets get it from UIKit. App-drawn floating chrome (Pencil palette, zoom control, overlay panels) uses
 * `UIGlassEffect` natively, or `GlassView` from expo-glass-effect in React Native, with these fallbacks.
 */
export const material = {
  /** Floating chrome: Pencil palette, zoom capsule, squeeze palette. */
  chrome: {
    glass: "regular",
    /** When Reduce Transparency or Increase Contrast is on, or glass is unavailable: an opaque fill and a hairline. */
    fallbackFill: { light: "rgba(255, 255, 255, 0.96)", dark: "rgba(38, 38, 38, 0.96)" },
    fallbackBorder: colors.separatorStrong,
  },
  /** Controls over busy content (a PDF page, a board): the clear variant only with a dimming layer under it. iPad. */
  overContent: { glass: "clear", dimming: { light: "rgba(255, 255, 255, 0.35)", dark: "rgba(0, 0, 0, 0.35)" } },
} as const;

export interface ShadowToken {
  readonly color: string;
  readonly opacity: number;
  readonly radius: number;
  readonly offsetY: number;
}

/**
 * Shadows for what the app draws itself (system glass brings its own). iOS `shadowRadius` is about half a CSS blur.
 * Web sources: apps/web/src/index.css `.nt-reader-page` (page), apps/web/src/database/Popover.tsx `shadow-xl` (popover),
 * apps/web/src/surface/notebook/Sheet.tsx (notebook sheet).
 */
export const shadow = {
  /** A PDF page or notebook sheet on its desk. Web: `0 1px 3px rgb(0 0 0 / 0.08)` and Sheet.tsx `0 1px 3px rgba(0,0,0,0.12)`. */
  page: { color: "#000000", opacity: 0.1, radius: 1.5, offsetY: 1 },
  /** Cards on a canvas (sticky notes, page cards on a board). iPad. */
  card: { color: "#000000", opacity: 0.08, radius: 5, offsetY: 2 },
  /** App-drawn floating panels and the palette when glass is off. Web: `shadow-xl` (0 20px 25px -5px rgb(0 0 0 / 0.1)). */
  floating: { color: "#000000", opacity: 0.12, radius: 12, offsetY: 8 },
} as const satisfies Record<string, ShadowToken>;

// ---------------------------------------------------------------------------------------------------------------------
// Layout metrics
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Layout classes of a window, by its width in points. The split view's own size class decides single column versus
 * columns (compact versus regular); these classes refine "regular". See shell.md § Window sizes.
 */
export type LayoutClass = "compact" | "medium" | "regular" | "wide";

export const breakpoints = {
  /** Below this: one column, a navigation stack (system compact width). iPad: matches the iPadOS compact/regular switch. */
  medium: 600,
  /** From here the sidebar can stay docked beside the page (sidebar default + contentMin). */
  regular: 900,
  /** From here the sidebar and the inspector can both stay docked (sidebar default + inspector default + contentMin). */
  wide: 1220,
  /** Below this, Liquid Glass toolbars keep at most three trailing items and the palette starts minimised. iPad. */
  narrowest: 400,
  /** A window shorter than this puts the Pencil palette on a side edge and opens sheets at the large detent. iPad. */
  shortHeight: 600,
} as const;

export function layoutClass(windowWidth: number): LayoutClass {
  if (windowWidth < breakpoints.medium) return "compact";
  if (windowWidth < breakpoints.regular) return "medium";
  if (windowWidth < breakpoints.wide) return "regular";
  return "wide";
}

export const layout = {
  /**
   * Sidebar column. Web: apps/web/src/components/SidebarLayout.tsx `DEFAULT_WIDTH 256`, `MIN_WIDTH 200`,
   * `MAX_WIDTH 480`, resizable. iPad scales the default and minimum by the larger row text (17 vs 14).
   */
  sidebar: { width: 300, minWidth: 260, maxWidth: 480 },
  /** Initial settings preview size until the native SidebarGrid reports its measured height. */
  sidebarShortcuts: { columnMinWidth: 72, minRowHeight: 48, gap: 2, inset: 8 },
  /** Inspector column. iPad: the web shows page details in a drawer; 320 holds a property row and a comment. */
  inspector: { width: 320, minWidth: 300, maxWidth: 400, accessibilityWidth: 400 },
  /** iPad: below this available width, the sidebar or inspector overlays the page instead of docking. */
  contentMin: 600,
  /** iPad pages fill their own safe-area pane, including in Open Beside. The page frame (`GutterFrame`) supplies the gutter below; content styles carry no horizontal inset of their own. */
  page: { width: "100%", minWidth: 0 },
  /**
   * The gutter between a page's content and the edge of its pane: the sidebar, the inspector, the screen edge or the
   * other pane of Open Beside. It applies to every page kind, also to a full-width one, by the width of the pane
   * (`pageGutter`). Web: apps/web/src/pages/PagePage.tsx `px-5 sm:px-12` (20, 48) for a page, also a full-width one;
   * a narrow pane in between takes 32.
   */
  pageGutter: { compact: 20, medium: 32, regular: 48 },
  /** Cover height. Web: apps/web/src/components/PageCover.tsx BANNER `h-36 sm:h-52` (144/208). */
  cover: { height: 208, heightCompact: 144 },
  /** Open beside. Web: apps/web/src/lib/panes.ts `MIN_PANE_WIDTH 320`; apps/web/src/components/SplitView.tsx ratio default 0.5. */
  panes: { minWidth: 320, minHeight: 320, defaultRatio: 0.5, dividerHitWidth: 24, dividerVisibleWidth: 1, headerHeight: 44, focusLineHeight: 2 },
  /** Sidebar rows. iPad: 44 pt minimum at every text size; rows grow and wrap to two lines at accessibility sizes. */
  sidebarRow: {
    /** Also the width and height of disclosure, options and creation buttons. */
    minHeight: 44,
    /** Reduce the system sidebar list inset while preserving the disclosure hit area. */
    sectionLeadingReduction: 8,
    /** Indent per tree level, including the offset from a space header to its root pages. */
    indent: 12,
    /** Reserve this width for the title and any visible actions before increasing the indent. */
    minTitleWidth: 120,
    sectionGap: space[5],
    iconSize: 20,
    iconPadding: 4,
    iconGap: 8,
    horizontalInset: 8,
    horizontalPadding: 10,
  },
  /** Toolbar. iPadOS draws the bar; these are for app-drawn items that must line up with it. */
  toolbar: { itemSize: 44, groupHeight: 48, groupSpacing: 10, iconSize: 20 },
  /** Pane header of open beside and of the side pane. Web: apps/web/src/page-types/SurfaceFrame.tsx header `min-h-11` (44). */
  paneHeader: { height: 44, iconSize: 18 },
  /** Pencil palette. iPad (direction C of the mockups). */
  palette: {
    /** Height of the bar when docked at the bottom; width when docked on a side. */
    thickness: 72,
    /** A tool well: the raised tool is lifted by `toolLift`. */
    toolWidth: 40,
    toolHeight: 64,
    toolLift: 10,
    swatchSize: 28,
    swatchHitSize: 44,
    /** Minimised palette: a dot showing the current tool and colour. */
    minimizedSize: 52,
    edgeInset: 16,
    /** Squeeze palette (Apple Pencil Pro): ring radius and button size. */
    squeezeRadius: 84,
    squeezeButtonSize: 44,
  },
  /** Whiteboard zoom capsule and overview map, bottom leading. iPad (mockups A and C). */
  canvasControls: { zoomHeight: 48, overviewWidth: 144, overviewHeight: 96, inset: 16 },
  /** Page thumbnails (PDF pages, notebook sheets): rail and scrubber. */
  thumbnails: { railWidth: 96, thumbWidth: 72, scrubberHeight: 64 },
  /** Sheets and popovers. */
  sheet: { formWidth: 640, formHeight: 560 },
  /**
   * My account and the other two-column settings screens. The list takes a third of the window, between `minNavWidth`
   * and `navWidth` (see `settingsNavWidth`); the detail keeps the readable form width of the web's `max-w-2xl` (672).
   */
  settings: { navWidth: 320, minNavWidth: 260, navFraction: 0.34, detailMaxWidth: 640 },
  popover: { pageCardWidth: 360, menuMinWidth: 220, maxHeightFraction: 0.7 },
  /** Banners at the top of a page (trashed, locked, offline, newer version). */
  banner: { minHeight: 44 },
  /** Toasts, bottom centre. Web: apps/web/src/components/Toasts.tsx `bottom-4`. */
  emptyState: { maxWidth: 420 },
  toast: { bottomInset: 16, maxWidth: 480 },
} as const;

/** The gutter of a page in a pane this wide (see `layout.pageGutter`). */
export function pageGutter(paneWidth: number): number {
  const { compact, medium, regular } = layout.pageGutter;
  return paneWidth >= breakpoints.medium ? regular : paneWidth >= breakpoints.narrowest ? medium : compact;
}

/** Width of the list column of a two-column settings screen in a window of this width. */
export function settingsNavWidth(windowWidth: number): number {
  const { navWidth, minNavWidth, navFraction } = layout.settings;
  return Math.min(navWidth, Math.max(minNavWidth, Math.round(windowWidth * navFraction)));
}

/** Hit targets. Apple HIG: 44 × 44 pt, 28 × 28 pt absolute minimum with the pointer only. */
export const hitTarget = { min: 44, pointerOnlyMin: 28 } as const;

/** Whether the sidebar and the inspector both fit docked beside a page of at least `contentMin`. */
export function canDockBoth(windowWidth: number, sidebarWidth: number = layout.sidebar.width, inspectorWidth: number = layout.inspector.width): boolean {
  return windowWidth - sidebarWidth - inspectorWidth >= layout.contentMin;
}

/** Whether the sidebar fits docked beside a page. */
export function canDockSidebar(windowWidth: number, sidebarWidth: number = layout.sidebar.width): boolean {
  return windowWidth >= breakpoints.medium && windowWidth - sidebarWidth >= layout.contentMin;
}

/** How open beside lays out two panes in a page area of this size; null when two panes don't fit (shell.md § Open beside). */
export function paneArrangement(areaWidth: number, areaHeight: number): "sideBySide" | "stacked" | null {
  const { minWidth, minHeight } = layout.panes;
  const portrait = areaHeight > areaWidth;
  if (!portrait && areaWidth >= minWidth * 2) return "sideBySide";
  if (portrait && areaWidth < breakpoints.regular && areaHeight >= minHeight * 2) return "stacked";
  if (areaWidth >= minWidth * 2) return "sideBySide";
  if (areaHeight >= minHeight * 2) return "stacked";
  return null;
}

/**
 * Minimum window size the app asks for (UIWindowScene.sizeRestrictions.minimumSize). iPad: the system may still allow
 * smaller windows; layouts must stay usable down to 320 pt wide.
 */
export const windowMinimum = { width: 375, height: 480, designFloorWidth: 320 } as const;

// ---------------------------------------------------------------------------------------------------------------------
// Motion
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Durations and curves for what the app animates itself. System transitions (split view columns, sheets, popovers,
 * navigation pushes) keep the system's springs. With Reduce Motion on, durations are 0 and moving things cross-fade.
 * Web: apps/web/src/index.css `--nt-dur-fast/base/slow` and `--nt-ease-*`, and `.nt-panel-right` (280/200 ms).
 */
export const motion = {
  /** Toast dwell time. See components.md. */
  toast: 4_000,
  /** Hovers, presses, colour changes. Web: `--nt-dur-fast: 120ms`. */
  fast: 120,
  /** Menus, popovers, toolbars, palette changes. Web: `--nt-dur-base: 180ms`. */
  base: 180,
  /** Panels, page changes, focus mode in and out. Web: `--nt-dur-slow: 240ms`. */
  slow: 240,
  /** A panel sliding in and out (overlay inspector). Web: `.nt-panel-right` 280 ms in, 200 ms out. */
  panelIn: 280,
  panelOut: 200,
  /** Closing fades. Web: `.nt-backdrop[data-closing]` 140 ms. */
  exit: 140,
  /** Loading placeholders appear only after this delay. Web: `.nt-skeleton` animation delay 150 ms. */
  skeletonDelay: 150,
  /** Shimmer period. Web: `.nt-skeleton-bar` `nt-shimmer 1.4s`. */
  shimmer: 1400,
  /** Flash of an annotation jumped to. Web: `.nt-reader-flash` 0.9 s, twice. */
  flash: 900,
  /** Cubic Bézier control points [x1, y1, x2, y2]. */
  easeOut: [0.16, 1, 0.3, 1],
  easeIn: [0.4, 0, 1, 1],
  easeInOut: [0.65, 0, 0.35, 1],
} as const;

// ---------------------------------------------------------------------------------------------------------------------
// Everything
// ---------------------------------------------------------------------------------------------------------------------

export const tokens = {
  colors,
  syncStatus,
  lockBadge,
  surfaces,
  optionChip,
  blockColor,
  annotationColor,
  annotationMark,
  studyColor,
  defaultStudyColor,
  readerPenColors,
  readerHighlighterColors,
  readerInkWidths,
  canvasInk,
  pageTypeGlyph,
  typography,
  space,
  radius,
  material,
  shadow,
  breakpoints,
  layout,
  hitTarget,
  windowMinimum,
  motion,
} as const;
