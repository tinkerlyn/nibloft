import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TextLayer, type RenderTask } from "pdfjs-dist";
import { t } from "@nibloft/shared";
import { CSS_UNITS } from "./pdf";
import { useReader } from "./context";
import { InkAndNotes, TextMarks } from "./Marks";
import { normalizeRect, type Rect } from "./geometry";
import { pageText, pieceAt, type PageText } from "./text";

/** The most pixels one page's canvas may have (Safari on iPad refuses larger canvases). */
const MAX_CANVAS_PIXELS = 8_000_000;

interface PdfLink {
  rect: Rect;
  url?: string;
  dest?: unknown;
}

/**
 * One page of the reader, drawn while it is near the screen: the page itself (a canvas, drawn again after a zoom
 * settles, the old one stretched meanwhile), its text (invisible, for selecting and finding), its links, and the
 * annotations on it. `size` is the page at 100% (CSS pixels, as shown); the box is where it is now.
 */
export const PdfPage = memo(function PdfPage({
  index,
  top,
  left,
  width,
  height,
  scale,
  renderScale,
  size,
}: {
  index: number;
  top: number;
  left: number;
  width: number;
  height: number;
  scale: number;
  /** The zoom the canvas and the text are drawn at: follows `scale` once it stops changing. */
  renderScale: number;
  size: { width: number; height: number };
}) {
  const r = useReader();
  // The context changes with every selection, highlight or popover: what draws the page depends only on these, which
  // stay the same while the file is open (else every page would be wiped and drawn again at each click).
  const { getPage, textContent, textLayers, queue } = r;
  const rotation = r.rotations[index] ?? 0;
  const canvasHost = useRef<HTMLDivElement>(null);
  const textHost = useRef<HTMLDivElement>(null);
  const layer = useRef<TextLayer | null>(null);
  /** The page's text as "Find" reads it, to place its matches on the drawn text. */
  const pieces = useRef<PageText | null>(null);
  const [drawn, setDrawn] = useState(false);
  const [textVersion, setTextVersion] = useState(0);
  const [links, setLinks] = useState<PdfLink[]>([]);

  // The page itself, drawn by the queue (nearest pages first).
  useEffect(() => {
    let task: RenderTask | null = null;
    let cancelled = false;
    const stop = queue.schedule({
      page: index,
      cancel: () => task?.cancel(),
      run: async () => {
        const page = await getPage(index);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: renderScale * CSS_UNITS });
        let ratio = Math.min(window.devicePixelRatio || 1, 3);
        if (viewport.width * viewport.height * ratio * ratio > MAX_CANVAS_PIXELS) ratio = Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        canvas.className = "nt-reader-canvas";
        task = page.render({
          canvas,
          canvasContext: canvas.getContext("2d", { alpha: false })!,
          viewport,
          transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
        });
        try {
          await task.promise;
        } catch (e) {
          canvas.width = canvas.height = 0;
          throw e;
        }
        const host = canvasHost.current;
        if (cancelled || !host) {
          canvas.width = canvas.height = 0;
          return;
        }
        const old = host.querySelector("canvas");
        host.replaceChildren(canvas);
        if (old) old.width = old.height = 0;
        setDrawn(true);
      },
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [index, renderScale, getPage, queue]);

  // The memory of a page that leaves the screen goes at once (canvases are large).
  useEffect(() => {
    const host = canvasHost.current;
    return () => {
      const c = host?.querySelector("canvas");
      if (c) c.width = c.height = 0;
      void getPage(index).then((p) => p.cleanup());
    };
  }, [index, getPage]);

  // The text, once; a zoom only measures it again.
  const renderScaleRef = useRef(renderScale);
  renderScaleRef.current = renderScale;
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [page, content] = await Promise.all([getPage(index), textContent(index)]);
      const host = textHost.current;
      if (cancelled || !host) return;
      host.replaceChildren();
      pieces.current = pageText(content.items.filter((i): i is typeof i & { str: string; hasEOL: boolean } => "str" in i));
      const text = new TextLayer({ textContentSource: content, container: host, viewport: page.getViewport({ scale: renderScaleRef.current * CSS_UNITS }) });
      layer.current = text;
      await text.render();
      if (cancelled) return;
      // Selecting past the last line keeps the selection steady (as in PDF.js's viewer).
      const end = document.createElement("div");
      end.className = "endOfContent";
      host.append(end);
      textLayers.set(index, text);
      setTextVersion((v) => v + 1);
    })().catch(() => {
      // A page without readable text: nothing to select.
    });
    return () => {
      cancelled = true;
      layer.current?.cancel();
      layer.current = null;
      textLayers.delete(index);
    };
  }, [index, getPage, textContent, textLayers]);

  useEffect(() => {
    const text = layer.current;
    if (!text || !textVersion) return;
    void getPage(index).then((page) => text.update({ viewport: page.getViewport({ scale: renderScale * CSS_UNITS }) }));
  }, [renderScale, index, getPage, textVersion]);

  // Links of the PDF: to a web address, or to another place of the document.
  useEffect(() => {
    let cancelled = false;
    void getPage(index)
      .then(async (page) => {
        const annots = (await page.getAnnotations({ intent: "display" })) as {
          subtype: string;
          rect: number[];
          url?: string;
          unsafeUrl?: string;
          dest?: unknown;
        }[];
        const vp = page.getViewport({ scale: 1 });
        const found: PdfLink[] = [];
        for (const a of annots) {
          if (a.subtype !== "Link" || (!a.url && !a.dest)) continue;
          const [x1, y1] = vp.convertToViewportPoint(a.rect[0]!, a.rect[1]!) as number[];
          const [x2, y2] = vp.convertToViewportPoint(a.rect[2]!, a.rect[3]!) as number[];
          const rect = normalizeRect(
            { left: Math.min(x1!, x2!), top: Math.min(y1!, y2!), width: Math.abs(x2! - x1!), height: Math.abs(y2! - y1!) },
            { left: 0, top: 0, width: vp.width, height: vp.height },
          );
          if (rect) found.push({ rect, url: a.url && /^(https?|mailto):/i.test(a.url) ? a.url : undefined, dest: a.dest });
        }
        if (!cancelled) setLinks(found);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [index, getPage]);

  // Matches of "Find" on this page, measured on its text once drawn.
  const matches = r.matches.get(index);
  const current = r.currentMatch?.page === index ? r.currentMatch.index : -1;
  const [matchRects, setMatchRects] = useState<Rect[][]>([]);
  useLayoutEffect(() => {
    const text = r.textLayers.get(index);
    const host = textHost.current;
    const page = pieces.current;
    if (!matches?.length || !text || !host || !page) return setMatchRects([]);
    const box = host.getBoundingClientRect();
    const divs = text.textDivs;
    const rects = matches.map(([start, end]) => {
      const a = pieceAt(page, start);
      const b = pieceAt(page, Math.max(start, end - 1));
      const range = document.createRange();
      const startNode = divs[a.piece]?.firstChild;
      const endNode = divs[b.piece]?.firstChild;
      if (!startNode || !endNode) return [];
      try {
        range.setStart(startNode, Math.min(a.at, startNode.textContent?.length ?? 0));
        range.setEnd(endNode, Math.min(b.at + 1, endNode.textContent?.length ?? 0));
      } catch {
        return [];
      }
      return [...range.getClientRects()].map((c) => normalizeRect(c, box)).filter((x): x is Rect => !!x);
    });
    setMatchRects(rects);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matches, textVersion, index, scale]);
  useEffect(() => {
    const rect = matchRects[current]?.[0];
    if (rect) r.onMatchRect(index, rect);
    // Only when the current match changes, or its page's text is drawn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, matchRects.length, textVersion]);

  const annotations = r.byPage.get(index) ?? [];
  return (
    <div
      className="nt-reader-page"
      data-page-index={index}
      style={{ top, left, width, height, ["--total-scale-factor" as string]: scale * CSS_UNITS }}
      aria-label={t("reader.pageLabel", { page: index + 1 })}
      role="region"
    >
      {!drawn && <div className="nt-reader-placeholder" />}
      <div ref={canvasHost} className="nt-reader-canvas-host" />
      <TextMarks annotations={annotations} page={index} rotation={rotation} flashId={r.flashId} activeId={r.activeId} />
      {matchRects.length > 0 && (
        <div className="nt-reader-finds" aria-hidden>
          {matchRects.flatMap((rs, i) =>
            rs.map((m, k) => (
              <span
                key={`${i}-${k}`}
                className={i === current ? "is-current" : undefined}
                style={{ left: `${m[0] * 100}%`, top: `${m[1] * 100}%`, width: `${m[2] * 100}%`, height: `${m[3] * 100}%` }}
              />
            )),
          )}
        </div>
      )}
      <div ref={textHost} className="textLayer" />
      {links.length > 0 && (
        <div className="nt-reader-links">
          {links.map((l, i) => (
            <a
              key={i}
              href={l.url ?? "#"}
              target={l.url ? "_blank" : undefined}
              rel="noopener noreferrer nofollow"
              title={l.url}
              style={{ left: `${l.rect[0] * 100}%`, top: `${l.rect[1] * 100}%`, width: `${l.rect[2] * 100}%`, height: `${l.rect[3] * 100}%` }}
              onClick={(e) => {
                if (l.url) return;
                e.preventDefault();
                void resolveDest(r.doc, l.dest).then((to) => to && r.goTo(to.page, to.offset));
              }}
            />
          ))}
        </div>
      )}
      <InkAndNotes annotations={annotations} page={index} rotation={rotation} size={size} flashId={r.flashId} activeId={r.activeId} />
      {/* The stroke being drawn (pen tool), drawn here by the reader. */}
      <svg className="nt-reader-live" viewBox={`0 0 ${size.width} ${size.height}`} preserveAspectRatio="none" aria-hidden data-live-ink />
    </div>
  );
});

/** Where a destination of the PDF (a link, a bookmark) points: a page and how far down it. */
export async function resolveDest(doc: import("pdfjs-dist").PDFDocumentProxy, dest: unknown): Promise<{ page: number; offset: number } | null> {
  try {
    const explicit = typeof dest === "string" ? await doc.getDestination(dest) : (dest as unknown[] | null);
    if (!Array.isArray(explicit) || !explicit.length) return null;
    const ref = explicit[0];
    const page = typeof ref === "number" ? ref : await doc.getPageIndex(ref as Parameters<typeof doc.getPageIndex>[0]);
    // [ref, { name: "XYZ" }, left, top, zoom]: the top is in PDF points, from the bottom.
    const kind = (explicit[1] as { name?: string } | undefined)?.name;
    let offset = 0;
    const top = kind === "XYZ" ? explicit[3] : kind === "FitH" || kind === "FitBH" ? explicit[2] : null;
    if (typeof top === "number") {
      const vp = (await doc.getPage(page + 1)).getViewport({ scale: 1 });
      const [, y] = vp.convertToViewportPoint(typeof explicit[2] === "number" ? explicit[2] : 0, top) as number[];
      offset = Math.min(1, Math.max(0, y! / vp.height));
    }
    return { page, offset };
  } catch {
    return null;
  }
}
