import { textAnchorFromSelection, type PageRect, type TextAnchor } from "../../reuse/content";

/** Text selected in a PDF, as the native view sends it (modules/study-ink/ios/PDFTextSelection.swift). */
export type NativeSelection = {
  pages: { page: number; rotation: number; rects: number[][] }[];
  text: string;
  before: string;
  after: string;
};

const isRect = (r: unknown): r is PageRect => Array.isArray(r) && r.length === 4 && r.every((n) => typeof n === "number" && Number.isFinite(n));

/** The native selection's JSON, or null when it isn't one. */
export function parseNativeSelection(json: string): NativeSelection | null {
  try {
    const value = JSON.parse(json) as Partial<NativeSelection>;
    if (!Array.isArray(value.pages) || typeof value.text !== "string") return null;
    const pages = value.pages.flatMap((p) =>
      p && Number.isInteger(p.page) && p.page >= 0 && Array.isArray(p.rects) ? [{ page: p.page, rotation: Number(p.rotation) || 0, rects: p.rects.filter(isRect) }] : [],
    );
    return { pages, text: value.text, before: typeof value.before === "string" ? value.before : "", after: typeof value.after === "string" ? value.after : "" };
  } catch {
    return null;
  }
}

/**
 * The text anchor of a native selection, made by the browser's own code. PDFKit gives one box per line in fractions of
 * the page before rotation, which is how anchors are stored; they are merged and rounded there, as on an upright page.
 * (The browser merges boxes as shown, so on a page turned 90 or 270 degrees it joins neighbouring lines, which run
 * across the screen's height, into one box, and drops lines longer than a quarter of the page as the text layer's end.
 * The iPad keeps each line; both draw either kind of anchor in the right place.)
 */
export function anchorFromSelection(selection: NativeSelection): TextAnchor | null {
  return textAnchorFromSelection(
    {
      pages: selection.pages.map(({ page, rects }) => ({ page, rotation: 0, rects: rects.filter(isRect) })),
      text: selection.text,
      before: selection.before,
      after: selection.after,
    },
    { lineBoxes: true },
  );
}
