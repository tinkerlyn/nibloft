import type { FileAnnotation, InkAnchor, NoteAnchor, RegionAnchor, TextAnchor } from "@nibloft/shared";
import { inRect, mergeLineRects, normalizeRect, rectToShown, rectToStored, roundRect, toShown, type Point, type Rect, type Rotation } from "./geometry";
import { strokeNear } from "./ink";
import { cleanQuote, quoteContext } from "./text";

/** The pages drawn now, with where they are on screen. */
export function pageBoxes(root: ParentNode) {
  return [...root.querySelectorAll<HTMLElement>("[data-page-index]")].map((el) => ({
    el,
    index: Number(el.dataset.pageIndex),
    box: el.getBoundingClientRect(),
  }));
}

export function pageElement(root: ParentNode, index: number) {
  return root.querySelector<HTMLElement>(`[data-page-index="${index}"]`);
}

/**
 * The text selected in the reader as a text anchor (docs/READER.md): the boxes of each line, page by page, in fractions
 * of the unrotated page, and the quote with a little context. Null when nothing of the pages' text is selected.
 */
export function readSelection(root: HTMLElement, rotations: Rotation[]): { anchor: TextAnchor; rect: DOMRect } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const layerOf = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest<HTMLElement>(".textLayer") ?? null;
  const startLayer = layerOf(range.startContainer);
  const endLayer = layerOf(range.endContainer);
  if (!startLayer && !endLayer) return null;
  const quote = cleanQuote(rangeText(range));
  if (!quote) return null;

  const pages = pageBoxes(root);
  const byPage = new Map<number, Rect[]>();
  for (const c of range.getClientRects()) {
    if (c.width < 1 || c.height < 1) continue;
    const cx = c.left + c.width / 2;
    const cy = c.top + c.height / 2;
    const p = pages.find(({ box }) => cx >= box.left && cx <= box.right && cy >= box.top && cy <= box.bottom);
    if (!p) continue;
    const r = normalizeRect(c, p.box);
    // Not the invisible block that ends the text (a whole page high).
    if (!r || r[3] > 0.25 || r[2] > 0.98) continue;
    byPage.set(p.index, [...(byPage.get(p.index) ?? []), r]);
  }
  if (!byPage.size) return null;
  const anchorPages = [...byPage.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([page, rects]) => ({ page, rects: mergeLineRects(rects).map((r) => roundRect(rectToStored(r, rotations[page] ?? 0))) }));

  const before = document.createRange();
  const after = document.createRange();
  let prefix = "";
  let suffix = "";
  if (startLayer) {
    before.setStart(startLayer, 0);
    before.setEnd(range.startContainer, range.startOffset);
    prefix = rangeText(before);
  }
  if (endLayer) {
    after.setStart(range.endContainer, range.endOffset);
    after.setEndAfter(endLayer.lastChild ?? endLayer);
    suffix = rangeText(after);
  }
  return {
    anchor: { v: 1, pages: anchorPages.slice(0, 50), text: { quote, ...quoteContext(prefix, suffix) } },
    rect: range.getBoundingClientRect(),
  };
}

/**
 * The text of a range of the text layers, a space between lines: each line of a PDF is its own piece of text, which
 * `Range.toString()` would glue to the next one ("end of oneStart of the next").
 */
export function rangeText(range: Range): string {
  const root = range.commonAncestorContainer;
  const nodes: Text[] = [];
  if (root.nodeType === Node.TEXT_NODE) nodes.push(root as Text);
  else {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (range.intersectsNode(n)) nodes.push(n as Text);
  }
  let out = "";
  let last: DOMRect | null = null;
  let lastLayer: Element | null = null;
  for (const n of nodes) {
    const start = n === range.startContainer ? range.startOffset : 0;
    const end = n === range.endContainer ? range.endOffset : n.data.length;
    const piece = n.data.slice(start, end);
    if (!piece) continue;
    const box = n.parentElement?.getBoundingClientRect() ?? null;
    const layer = n.parentElement?.closest(".textLayer") ?? null;
    const newLine = !!last && !!box && (layer !== lastLayer || Math.abs(box.top - last.top) > Math.min(box.height, last.height) / 2);
    if (newLine && !/\s$/.test(out) && !/^\s/.test(piece)) out += " ";
    out += piece;
    last = box;
    lastLayer = layer;
  }
  return out;
}

/** The page under a point of the screen, and the point as stored (fractions of the unrotated page). */
export function pointOnPage(root: ParentNode, x: number, y: number, rotations: Rotation[]) {
  const p = pageBoxes(root).find(({ box }) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
  if (!p) return null;
  const shown: Point = [(x - p.box.left) / p.box.width, (y - p.box.top) / p.box.height];
  const rotation = rotations[p.index] ?? 0;
  const stored = rectToStored([shown[0], shown[1], 0, 0], rotation);
  return { page: p.index, el: p.el, box: p.box, shown, stored: [stored[0], stored[1]] as Point, rotation };
}

/** Size of a page before rotation, from its box on screen. */
const storedSize = (box: DOMRect, rotation: Rotation) => (rotation % 180 ? { w: box.height, h: box.width } : { w: box.width, h: box.height });

/**
 * The annotation under a point of a page: notes and ink first (they are on top), then marks on the text, then regions;
 * the most recent first among each.
 */
export function annotationAt(list: FileAnnotation[], page: number, point: Point, box: DOMRect, rotation: Rotation): FileAnnotation | null {
  const { w, h } = storedSize(box, rotation);
  const recent = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const rank = (a: FileAnnotation) => (a.kind === "note" ? 0 : a.kind === "ink" ? 1 : a.kind === "region" ? 3 : 2);
  for (const a of recent.sort((x, y) => rank(x) - rank(y))) {
    if (a.kind === "note") {
      const p = (a.anchor as NoteAnchor).pages[0];
      if (p?.page === page && Math.hypot((p.point[0] - point[0]) * w, (p.point[1] - point[1]) * h) < 14) return a;
    } else if (a.kind === "ink") {
      const anchor = a.anchor as InkAnchor;
      if (anchor.pages[0]?.page === page && anchor.strokes.some((s) => strokeNear(s, point, 6 / w, h / w))) return a;
    } else {
      const entry = (a.anchor as TextAnchor | RegionAnchor).pages.find((p) => p.page === page);
      if (entry?.rects.some((r) => inRect(point, r as Rect, 2 / w))) return a;
    }
  }
  return null;
}

/** Where an annotation is on screen (its first page drawn), for a popover beside it; null when it is off screen. */
export function annotationRect(root: ParentNode, a: FileAnnotation, rotations: Rotation[]): DOMRect | null {
  const pages = a.anchor.pages.map((p) => p.page);
  for (const page of pages) {
    const el = pageElement(root, page);
    if (!el) continue;
    const box = el.getBoundingClientRect();
    const rotation = rotations[page] ?? 0;
    let rects: Rect[] = [];
    if (a.kind === "note") {
      const [x, y] = toShown((a.anchor as NoteAnchor).pages[0]!.point as Point, rotation);
      rects = [[x, y, 0, 0]];
    } else if (a.kind === "ink") {
      const pts = (a.anchor as InkAnchor).strokes.flatMap((s) => s.points.map((p) => toShown([p[0], p[1]], rotation)));
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      rects = [[Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)]];
    } else {
      rects = ((a.anchor as TextAnchor).pages.find((p) => p.page === page)?.rects ?? []).map((r) => rectToShown(r as Rect, rotation));
    }
    if (!rects.length) continue;
    const x0 = Math.min(...rects.map((r) => r[0]));
    const y0 = Math.min(...rects.map((r) => r[1]));
    const x1 = Math.max(...rects.map((r) => r[0] + r[2]));
    const y1 = Math.max(...rects.map((r) => r[1] + r[3]));
    return new DOMRect(box.left + x0 * box.width, box.top + y0 * box.height, (x1 - x0) * box.width, (y1 - y0) * box.height);
  }
  return null;
}

/** How far down its first page an annotation starts (0..1, as shown), to scroll to it. */
export function annotationOffset(a: FileAnnotation, rotations: Rotation[]): { page: number; offset: number } {
  const page = a.page;
  const rotation = rotations[page] ?? 0;
  if (a.kind === "note") return { page, offset: toShown((a.anchor as NoteAnchor).pages[0]!.point as Point, rotation)[1] };
  if (a.kind === "ink") {
    const ys = (a.anchor as InkAnchor).strokes.flatMap((s) => s.points.map((p) => toShown([p[0], p[1]], rotation)[1]));
    return { page, offset: ys.length ? Math.min(...ys) : 0 };
  }
  const rects = (a.anchor as TextAnchor).pages.find((p) => p.page === page)?.rects ?? [];
  return { page, offset: rects.length ? Math.min(...rects.map((r) => rectToShown(r as Rect, rotation)[1])) : 0 };
}
