import { useEffect, useRef } from "react";
import type { PDFPageProxy, RenderTask } from "pdfjs-dist";
import { CSS_UNITS } from "./pdf";
import type { RenderQueue } from "./renderQueue";

/** The most pixels one page's canvas may have (Safari on iPad refuses larger canvases). */
const MAX_CANVAS_PIXELS = 8_000_000;

export function PdfCanvas({
  index,
  renderScale,
  getPage,
  queue,
  onDrawn,
}: {
  index: number;
  renderScale: number;
  getPage: (index: number) => Promise<PDFPageProxy>;
  queue: RenderQueue;
  onDrawn?: () => void;
}) {
  const canvasHost = useRef<HTMLDivElement>(null);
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
        // Only the first fades in: another would let the blank page through for a moment, in place of the same picture.
        if (old) canvas.style.animation = "none";
        host.replaceChildren(canvas);
        if (old) old.width = old.height = 0;
        onDrawn?.();
      },
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [index, renderScale, getPage, queue, onDrawn]);

  // The memory of a page that leaves the screen goes at once (canvases are large).
  useEffect(() => {
    const host = canvasHost.current;
    return () => {
      const c = host?.querySelector("canvas");
      if (c) c.width = c.height = 0;
      void getPage(index)
        .then((p) => p.cleanup())
        .catch(() => undefined);
    };
  }, [index, getPage]);

  return <div ref={canvasHost} className="nt-reader-canvas-host" />;
}
