import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Download, Minus, Plus } from "lucide-react";
import { t } from "@nibloft/shared";
import { Button } from "../components/ui";
import { PdfCanvas } from "../reader/PdfCanvas";
import { computeLayout, fitScale, leftOf, locate, PAGE_MARGIN, visibleRange, yOf, zoomStep } from "../reader/layout";
import { RenderQueue } from "../reader/renderQueue";
import { usePdfDocument, usePdfPageMetrics, type LoadedPdf } from "../reader/usePdfDocument";
import { useWaitSaid } from "./Opening";
import { PublicFrame } from "./PublicFrame";
import type { PublicFileBody, PublicSurfaceProps } from "./registry";
import { SurfaceStatus } from "./SurfaceStatus";

export default function PublicFileSurface({ body, token, page }: PublicSurfaceProps) {
  const url = `/api/public/${encodeURIComponent(token)}/pages/${encodeURIComponent(page.id)}/file`;
  const file = body as Partial<PublicFileBody> | null;
  if (file?.pageType !== "file" || file.mimeType !== "application/pdf" || file.url !== url || typeof file.filename !== "string") {
    return <p className="text-sm text-neutral-500">{t("page.typeUnavailablePublic")}</p>;
  }
  return <PublicPdf key={url} url={url} filename={file.filename} />;
}

function PublicPdf({ url, filename }: { url: string; filename: string }) {
  const { loaded, error } = usePdfDocument(url);
  const said = useWaitSaid(!!loaded || !!error);

  return (
    <PublicFrame className="nt-reader" data-public-pdf>
      {loaded && !said ? (
        <PublicPdfView loaded={loaded} url={url} filename={filename} />
      ) : (
        <>
          <PublicPdfToolbar url={url} filename={filename} />
          <SurfaceStatus loading={said || !error}>{said ? t("common.loading") : error}</SurfaceStatus>
        </>
      )}
    </PublicFrame>
  );
}

function PublicPdfToolbar({ url, filename, children }: { url: string; filename: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-1 border-b border-neutral-200 bg-white px-2 py-1 text-sm dark:border-neutral-800 dark:bg-neutral-900">
      <span className="min-w-0 flex-1 truncate px-1 text-neutral-500" title={filename}>
        {filename}
      </span>
      {children}
      <a
        href={url}
        download={filename}
        aria-label={t("reader.download")}
        title={t("reader.download")}
        className="rounded-md p-2 hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-blue-500 dark:hover:bg-neutral-800"
      >
        <Download size={16} />
      </a>
    </div>
  );
}

function PublicPdfView({ loaded, url, filename }: { loaded: LoadedPdf; url: string; filename: string }) {
  const { doc } = loaded;
  const getPage = useCallback((index: number) => doc.getPage(index + 1), [doc]);
  const { sizes } = usePdfPageMetrics(loaded, getPage);
  const queue = useMemo(() => new RenderQueue(2), []);
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ width: 0, height: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const [zoom, setZoom] = useState<number>();
  const zoomAnchor = useRef<{ page: number; offset: number } | null>(null);
  const scale = zoom ?? (view.width ? fitScale("fit-width", sizes[0]!, view) : 1);
  const layout = useMemo(() => computeLayout(sizes, scale), [sizes, scale]);
  const currentPage = locate(layout, scrollTop + view.height * 0.35).page;
  const [first, last] = visibleRange(layout, scrollTop, scrollTop + view.height);
  queue.focus = currentPage;

  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => setView({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    const el = scroller.current;
    if (!anchor || !el) return;
    zoomAnchor.current = null;
    el.scrollTop = yOf(layout, anchor.page, anchor.offset) - PAGE_MARGIN;
    setScrollTop(el.scrollTop);
  }, [layout]);

  function changeZoom(next: number) {
    if (scale === next) return;
    zoomAnchor.current = locate(layout, scrollTop + PAGE_MARGIN);
    setZoom(next);
  }

  return (
    <>
      <PublicPdfToolbar url={url} filename={filename}>
        <span className="px-2 text-xs tabular-nums text-neutral-500" aria-label={t("reader.pageLabel", { page: currentPage + 1 })}>
          {currentPage + 1} / {doc.numPages}
        </span>
        <Button type="button" variant="ghost" className="!p-2" onClick={() => changeZoom(zoomStep(scale, -1))} aria-label={t("reader.zoomOut")}>
          <Minus size={16} />
        </Button>
        <Button type="button" variant="ghost" className="!p-2" onClick={() => changeZoom(zoomStep(scale, 1))} aria-label={t("reader.zoomIn")}>
          <Plus size={16} />
        </Button>
      </PublicPdfToolbar>
      <div
        ref={scroller}
        tabIndex={0}
        aria-label={filename}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="nt-reader-scroller min-h-0 flex-1 overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500"
      >
        <div className="relative" style={{ height: layout.total, width: Math.max(view.width, layout.width) }}>
          {Array.from({ length: last - first + 1 }, (_, offset) => {
            const index = first + offset;
            return (
              <div
                key={index}
                className="nt-reader-page"
                aria-label={t("reader.pageLabel", { page: index + 1 })}
                role="region"
                style={{ top: layout.tops[index], left: leftOf(layout, index, view.width), width: layout.widths[index], height: layout.heights[index] }}
              >
                <PdfCanvas index={index} renderScale={scale} getPage={getPage} queue={queue} />
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
