import { readerPalette } from "@nibloft/shared";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { type PDFPageProxy } from "pdfjs-dist";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import { t, type AnnotationColor, type FileAnnotation, type FileInfo, type ReaderSettings, type ReaderZoom, type ReadingState } from "@nibloft/shared";
import { captureContentAccess, contentLinkEvents } from "../lib/content-access";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { useReaderSettings } from "../lib/reader";
import { usePaneNarrow } from "../lib/panes";
import { useRegisterActions } from "../lib/actions";
import { isMac } from "../components/QuickCapture";
import { usePdfDocument, usePdfPageMetrics, type LoadedPdf } from "./usePdfDocument";
import { useOnline } from "../lib/api";
import { annotationStore, useAnnotations, useAnnotationStatus, type AnnotationStore } from "./annotations";
import { resourceGeneration, subscribeAuthorization } from "../lib/offline-authorization";
import { sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { surfaceLiveEvent, type SurfaceLiveEvent } from "../lib/live";
import { mayUseDraft } from "../lib/draft-access";
import { WaitContext, type Wait } from "../page-types/Opening";
import { attachmentAccessId } from "../lib/resource-authorization";
import { offlineAccessMessage } from "../lib/offline-access-message";
import { ReaderContext, type ReaderContextValue, type Tool } from "./context";
import { PdfPage } from "./PdfPage";
import { clampScale, computeLayout, fitScale, leftOf, locate, PAGE_MARGIN, visibleRange, yOf, zoomStep, type PageSize } from "./layout";
import { RenderQueue } from "./renderQueue";
import { useRenderScale } from "./renderScale";
import { TopBar } from "./TopBar";
import { SidePanel, type PanelTab } from "./SidePanel";
import { FindBar, useFind } from "./FindBar";
import { useZoomGestures } from "./gestures";
import { useInteractions } from "./interactions";
import { annotationOffset } from "./selection";
import { ReaderSkeleton } from "./ReaderSkeleton";
import { UnsavedBar } from "./UnsavedBar";

const DEFAULT_SETTINGS: ReaderSettings = {
  colorLabels: { yellow: "", green: "", blue: "", pink: "", purple: "", orange: "", red: "", gray: "" },
  defaultColor: "yellow",
  defaultZoom: "fit-width",
  dimPagesInDarkMode: true,
  showOthersAnnotations: true,
  quoteTarget: "side-pane",
};

type Position = Pick<ReadingState, "page" | "offset" | "zoom">;
type Zoom = { mode: "fit-width" | "fit-page" } | { mode: "custom"; value: number };
const zoomOf = (z: ReaderZoom | null | undefined): Zoom | null =>
  z === "fit-width" || z === "fit-page" ? { mode: z } : typeof z === "number" ? { mode: "custom", value: clampScale(z) } : null;

/**
 * The PDF reader: pages drawn as they come near the screen, with the annotations of everyone who can read the file.
 */
export default function Reader({ info, embedded = false }: { info: FileInfo; embedded?: boolean }) {
  const { user } = useSession();
  const generation = useSyncExternalStore(subscribeAuthorization, () => resourceGeneration(attachmentAccessId(info.file.id), info.page.id));
  const stamp = useSyncExternalStore(subscribeToSessionChange, sessionStamp);
  const scope = JSON.stringify([
    user?.id,
    stamp,
    generation,
    info.page.id,
    info.workspace.id,
    info.file.id,
    info.file.url,
    info.file.sha256,
    info.permissions.canAnnotate,
    info.permissions.canEditAll,
  ]);
  if (!user || !mayUseDraft(attachmentAccessId(info.file.id), false)) return <ReaderAccessLocked />;
  return <PdfReader key={scope} info={info} embedded={embedded} />;
}

function ReaderAccessLocked() {
  return (
    <p role="status" className="m-auto p-6 text-center text-sm text-neutral-500">
      {offlineAccessMessage()}
    </p>
  );
}

function PdfReader({ info, embedded }: { info: FileInfo; embedded: boolean }) {
  const url = info.file.url;
  const { loaded, error, progress } = usePdfDocument(url);
  const online = useOnline();
  // Both asked for with the file, so that it opens where the reader stopped instead of going there once it shows.
  useReaderSettings();
  const attachmentId = info.file.id;
  const [reading, setReading] = useState<Position | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    api<{ readingState: ReadingState | null }>(`/attachments/${attachmentId}/reading-state`)
      .then((r) => alive && setReading(r.readingState))
      .catch(() => alive && setReading(null));
    return () => {
      alive = false;
    };
  }, [attachmentId]);
  if (error)
    return (
      <div className="flex h-full flex-col">
        {!embedded && <TopBar info={info} />}
        <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-neutral-500" data-reader-error>
          <div>
            <p>{online ? error : t("offline.unavailable")}</p>
            <a
              href={`${url}?download`}
              {...contentLinkEvents(captureContentAccess(attachmentAccessId(info.file.id), info.workspace.id))}
              className="mt-3 inline-block text-blue-600 hover:underline dark:text-blue-400"
            >
              {t("reader.download")}
            </a>
          </div>
        </div>
      </div>
    );
  if (!loaded) return <ReaderSkeleton info={info} progress={progress} embedded={embedded} />;
  return <ReaderSession info={info} loaded={loaded} embedded={embedded} reading={reading} onRead={setReading} />;
}

interface OpenPdf {
  info: FileInfo;
  loaded: LoadedPdf;
  embedded: boolean;
  /** Where the reader stopped, once known; null for a file not read before. */
  reading: Position | null | undefined;
  /** Kept for when the reader starts again with the file open (ReaderSession). */
  onRead: (position: Position) => void;
}

function ReaderSession(props: OpenPdf) {
  const { info } = props;
  const { user } = useSession();
  const id = user?.id ?? "";
  const name = user?.name ?? "";
  const qc = useQueryClient();
  const [store, setStore] = useState<AnnotationStore | null>(null);
  const [epoch, setEpoch] = useState(0);
  // Of the checks before drafts may show. One for all stores: a check that starts again goes on with the same wait.
  const [wait] = useState<Wait>({});
  const fileId = info.file.id;
  const pageId = info.page.id;
  const workspaceId = info.workspace.id;
  const sha = info.file.sha256;
  const filePage = info.page.pageType === "file";
  useEffect(() => {
    const next = annotationStore(qc, fileId, { id, name }, { attachmentId: fileId, pageId, workspaceId, sha, filePage });
    setStore(next);
    void next.connect();
    const refresh = () => {
      next.pause();
      setEpoch((value) => value + 1);
    };
    const live = (event: Event) => {
      const detail = (event as CustomEvent<SurfaceLiveEvent>).detail;
      if (detail.type === "access" || detail.type === "connected" || (detail.type === "page" && detail.pageId === pageId)) refresh();
    };
    const focus = () => {
      const state = next.status();
      if (state.locked || (!next.editable() && !state.waiting)) refresh();
    };
    window.addEventListener("online", refresh);
    window.addEventListener("focus", focus);
    window.addEventListener(surfaceLiveEvent, live);
    return () => {
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", focus);
      window.removeEventListener(surfaceLiveEvent, live);
      next.dispose();
    };
  }, [epoch, qc, fileId, id, name, pageId, workspaceId, sha, filePage]);
  return store ? (
    <WaitContext.Provider value={wait}>
      <ReaderContent key={store.key.at(-1)} {...props} store={store} />
    </WaitContext.Provider>
  ) : null;
}

function ReaderContent(props: OpenPdf & { store: AnnotationStore }) {
  const { store } = props;
  const status = useAnnotationStatus(store);
  if (status.locked || !store.readable()) return <ReaderAccessLocked />;
  return <ReaderView {...props} />;
}

function ReaderView({ info, loaded, embedded, reading, onRead, store }: OpenPdf & { store: AnnotationStore }) {
  const { doc } = loaded;
  const attachmentId = info.file.id;
  const { user } = useSession();
  const me = useMemo(() => ({ id: user?.id ?? "", name: user?.name ?? "" }), [user?.id, user?.name]);
  const settingsQuery = useReaderSettings();
  const settings = settingsQuery.data ?? DEFAULT_SETTINGS;
  const query = useAnnotations(store);
  const status = useAnnotationStatus(store);
  const readable = store.readable();
  const annotationSet = readable ? query.data : undefined;
  const unsavedItems = useMemo(() => (readable ? status.items : []), [readable, status.items]);
  const canAnnotate = info.permissions.canAnnotate && store.editable();
  const unsaved = useMemo(() => new Set(unsavedItems.map((u) => u.id)), [unsavedItems]);
  const narrowPane = usePaneNarrow();

  // Pages and their text, kept once asked for.
  const pages = useRef(new Map<number, Promise<PDFPageProxy>>());
  const texts = useRef(new Map<number, Promise<TextContent>>());
  const getPage = useCallback(
    (i: number) => {
      let p = pages.current.get(i);
      if (!p) pages.current.set(i, (p = doc.getPage(i + 1)));
      return p;
    },
    [doc],
  );
  const textContent = useCallback(
    (i: number) => {
      let p = texts.current.get(i);
      if (!p) texts.current.set(i, (p = getPage(i).then((page) => page.getTextContent())));
      return p;
    },
    [getPage],
  );
  const textLayers = useRef(new Map()).current;
  const queue = useMemo(() => new RenderQueue(2), []);

  const { sizes, rotations } = usePdfPageMetrics(loaded, getPage);

  // The page size most pages have: "fit width" and "fit page" are measured on it.
  const typical = useMemo(() => {
    const counts = new Map<string, { size: PageSize; n: number }>();
    for (const s of sizes.slice(0, 60)) {
      const k = `${Math.round(s.width)}x${Math.round(s.height)}`;
      const e = counts.get(k) ?? { size: s, n: 0 };
      e.n++;
      counts.set(k, e);
    }
    return [...counts.values()].sort((a, b) => b.n - a.n)[0]?.size ?? sizes[0]!;
  }, [sizes]);

  // The scrolling area and its size.
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => setView((v) => (v.width === el.clientWidth && v.height === el.clientHeight ? v : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const [scroll, setScroll] = useState({ top: 0 });
  const pageRef = useRef(0);
  const [zoom, setZoom] = useState<Zoom | null>(null);
  const effectiveZoom: Zoom = zoom ?? zoomOf(settings.defaultZoom) ?? { mode: "fit-width" };
  const scale = view.width ? (effectiveZoom.mode === "custom" ? effectiveZoom.value : fitScale(effectiveZoom.mode, typical, view)) : 1;
  const layout = useMemo(() => computeLayout(sizes, scale), [sizes, scale]);
  const layoutRef = useRef(layout);
  const { renderScale, onDrawn } = useRenderScale(scale);

  // Keeps the same place on screen through changes of zoom or of page sizes.
  const anchor = useRef<{ page: number; offset: number; py: number; fx: number; px: number } | null>(null);
  const keepPlace = useCallback((py?: number, px?: number) => {
    const el = scroller.current;
    if (!el || anchor.current) return;
    const l = layoutRef.current;
    const y = el.scrollTop + (py ?? 0);
    const { page, offset } = locate(l, y);
    const x = el.scrollLeft + (px ?? el.clientWidth / 2);
    const fx = ((x - leftOf(l, page, el.clientWidth)) / (l.widths[page] || 1)) as number;
    anchor.current = { page, offset: (y - (l.tops[page] ?? 0)) / (l.heights[page] || 1) || offset, py: py ?? 0, fx, px: px ?? el.clientWidth / 2 };
  }, []);
  if (layoutRef.current !== layout && !anchor.current && scroller.current && layoutRef.current.tops.length) keepPlace();
  useLayoutEffect(() => {
    const el = scroller.current;
    layoutRef.current = layout;
    const a = anchor.current;
    anchor.current = null;
    if (!el || !a) return;
    el.scrollTop = Math.round(yOf(layout, a.page, a.offset) - a.py);
    el.scrollLeft = Math.round(leftOf(layout, a.page, el.clientWidth) + a.fx * (layout.widths[a.page] ?? 0) - a.px);
    setScroll({ top: el.scrollTop });
  }, [layout]);

  /** Zooms to `next`, keeping still what is under the point given (the middle of the screen otherwise). */
  const zoomTo = useCallback(
    (next: number | "fit-width" | "fit-page", clientX?: number, clientY?: number) => {
      const el = scroller.current;
      if (!el) return;
      const box = el.getBoundingClientRect();
      keepPlace(clientY !== undefined ? clientY - box.top : el.clientHeight / 2, clientX !== undefined ? clientX - box.left : undefined);
      setZoom(typeof next === "number" ? { mode: "custom", value: clampScale(next) } : { mode: next });
    },
    [keepPlace],
  );
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const currentScale = useCallback(() => scaleRef.current, []);
  useZoomGestures(scroller, currentScale, zoomTo);

  // What is on screen.
  // Scroll events come at most once a frame already.
  const handleScroll = () => {
    if (scroller.current) setScroll({ top: scroller.current.scrollTop });
  };
  const [first, last] = visibleRange(layout, scroll.top - view.height * 0.5, scroll.top + view.height * 1.5, 1);
  const currentPage = locate(layout, scroll.top + view.height * 0.35).page;
  queue.focus = currentPage;
  pageRef.current = currentPage;

  const goTo = useCallback((page: number, offset = 0, opts: { center?: boolean; smooth?: boolean } = {}) => {
    const el = scroller.current;
    if (!el) return;
    const l = layoutRef.current;
    const p = Math.max(0, Math.min(l.tops.length - 1, page));
    const y = yOf(l, p, offset) - (opts.center ? el.clientHeight * 0.3 : offset ? 24 : PAGE_MARGIN);
    el.scrollTo({ top: Math.max(0, y), behavior: opts.smooth ? "smooth" : "auto" });
  }, []);

  // Where to open: a page or an annotation of the address, else where the reader stopped last time.
  const [params] = useSearchParams();
  const location = useLocation();
  const annotationTarget = /^#annotation=([0-9a-f-]{36})$/i.exec(location.hash)?.[1] ?? null;
  const pageTarget = Number(params.get("page")) || null;
  const [flashId, setFlashId] = useState<string | null>(null);
  const flash = useCallback((id: string) => {
    setFlashId(id);
    window.setTimeout(() => setFlashId((f) => (f === id ? null : f)), 1800);
  }, []);
  const [restored, setRestored] = useState(false);
  useLayoutEffect(() => {
    if (restored || !view.width || reading === undefined || !settingsQuery.data) return;
    if (annotationTarget || pageTarget) return setRestored(true);
    const el = scroller.current;
    if (reading && el) {
      const z = zoomOf(reading.zoom);
      // Comes back here once laid out at that zoom, still before anything shows.
      if (z && JSON.stringify(z) !== JSON.stringify(zoom)) return setZoom(z);
      el.scrollTop = Math.round(yOf(layoutRef.current, reading.page, reading.offset)) - PAGE_MARGIN;
      setScroll({ top: el.scrollTop });
    }
    setRestored(true);
  }, [restored, view.width, reading, zoom, settingsQuery.data, annotationTarget, pageTarget]);
  // A link to a page, or to an annotation (again when the same link is followed again).
  const measured = view.width > 0;
  useEffect(() => {
    if (!measured || !pageTarget) return;
    goTo(pageTarget - 1);
  }, [pageTarget, measured, location.key, goTo]);
  const byId = annotationSet?.byId;
  useEffect(() => {
    if (!measured || !annotationTarget || !byId) return;
    const a = byId.get(annotationTarget);
    if (!a) return;
    const { page, offset } = annotationOffset(a, rotations);
    goTo(page, offset, { center: true });
    flash(a.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotationTarget, !!byId?.has(annotationTarget ?? ""), measured, location.key]);

  // The reading position is kept (on the server, so that another device opens here), a moment after scrolling stops.
  const zoomSetting: ReaderZoom = effectiveZoom.mode === "custom" ? Math.round(effectiveZoom.value * 100) / 100 : effectiveZoom.mode;
  useEffect(() => {
    if (!restored || !layout.tops.length) return;
    const { page, offset } = locate(layout, scroll.top + PAGE_MARGIN);
    const timer = window.setTimeout(() => {
      const position = { page, offset: Math.round(offset * 1000) / 1000, zoom: zoomSetting };
      onRead(position);
      void api(`/attachments/${attachmentId}/reading-state`, { method: "PUT", body: { ...position, at: new Date().toISOString() } }).catch(() => undefined);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [scroll.top, zoomSetting, restored, attachmentId, layout, onRead]);

  // Tools, panels.
  const [chosenTool, setTool] = useState<Tool>("select");
  const tool = canAnnotate ? chosenTool : "select";
  const [panel, setPanel] = useState<PanelTab | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const find = useFind(doc.numPages, textContent, findOpen, () => pageRef.current);

  // The annotations shown, by page.
  const all = useMemo(() => [...(annotationSet?.byId.values() ?? [])], [annotationSet]);
  const shown = useMemo(() => (settings.showOthersAnnotations ? all : all.filter((a) => a.createdBy === me.id)), [all, settings.showOthersAnnotations, me.id]);
  const byPage = useMemo(() => {
    const map = new Map<number, FileAnnotation[]>();
    for (const a of shown) for (const p of new Set(a.anchor.pages.map((x) => x.page))) map.set(p, [...(map.get(p) ?? []), a]);
    return map;
  }, [shown]);

  const [defaultColor, setDefaultColor] = useState<AnnotationColor | null>(null);
  const color = defaultColor ?? settings.defaultColor;

  const interactions = useInteractions({
    info,
    canAnnotate,
    content,
    scroller,
    store,
    me,
    settings,
    color,
    setColor: setDefaultColor,
    byPage,
    rotations,
    tool,
    setTool,
    sizes,
    scale,
    flash,
    goTo: (page, offset) => goTo(page, offset, { center: true }),
  });

  const onMatchRect = useCallback((page: number, rect: [number, number, number, number]) => {
    const el = scroller.current;
    if (!el) return;
    const l = layoutRef.current;
    const y = yOf(l, page, rect[1]);
    if (y < el.scrollTop + 40 || y > el.scrollTop + el.clientHeight - 60) el.scrollTo({ top: y - el.clientHeight * 0.35 });
  }, []);
  const findCurrent = find.current;
  useEffect(() => {
    const c = findCurrent;
    if (!c) return;
    const l = layoutRef.current;
    const el = scroller.current;
    // Its page is brought into view; once its text is drawn, the page tells where the match is (onMatchRect).
    if (el && (l.tops[c.page]! > el.scrollTop + el.clientHeight || l.tops[c.page]! + l.heights[c.page]! < el.scrollTop)) goTo(c.page, 0);
  }, [findCurrent, goTo]);

  const ctx: ReaderContextValue = useMemo(
    () => ({
      attachmentId,
      info,
      doc,
      getPage,
      textContent,
      textLayers,
      queue,
      rotations,
      me,
      settings,
      store,
      byPage,
      unsaved,
      tool,
      flashId,
      activeId: interactions.activeId,
      matches: find.matches,
      currentMatch: find.current,
      onMatchRect,
      onPageDrawn: onDrawn,
      goTo: (page, offset) => goTo(page, offset ?? 0),
    }),
    [
      attachmentId,
      info,
      doc,
      getPage,
      textContent,
      textLayers,
      queue,
      rotations,
      me,
      settings,
      store,
      byPage,
      unsaved,
      tool,
      flashId,
      interactions.activeId,
      find,
      onMatchRect,
      onDrawn,
      goTo,
    ],
  );

  // Keyboard, while the reader has the focus.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    const typing = target.closest("input, textarea, [contenteditable='true']");
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "f" && !e.altKey) {
      e.preventDefault();
      setFindOpen(true);
      find.focus();
      return;
    }
    if (typing) return;
    if (mod && e.key.toLowerCase() === "z") {
      if (interactions.undo(e.shiftKey)) e.preventDefault();
      return;
    }
    if (mod || e.altKey) return;
    // Escape is used only when it closes something here, so that it can still leave a File page's focus mode.
    if (e.key === "Escape") {
      if (interactions.escape()) e.preventDefault();
      else if (findOpen) {
        e.preventDefault();
        setFindOpen(false);
      } else if (tool !== "select") {
        e.preventDefault();
        setTool("select");
      }
      return;
    }
    const keys: Record<string, () => void> = {
      ArrowLeft: () => goTo(currentPage - 1),
      ArrowRight: () => goTo(currentPage + 1),
      PageUp: () => goTo(currentPage - 1),
      PageDown: () => goTo(currentPage + 1),
      Home: () => goTo(0),
      End: () => goTo(doc.numPages - 1),
      "+": () => zoomTo(zoomStep(scale, 1)),
      "=": () => zoomTo(zoomStep(scale, 1)),
      "-": () => zoomTo(zoomStep(scale, -1)),
      "0": () => zoomTo("fit-width"),
      h: () => interactions.highlightSelection(),
      H: () => interactions.highlightSelection(),
    };
    const run = keys[e.key];
    if (!run) return;
    // A wide page scrolled sideways keeps ← and → for that.
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && scroller.current && scroller.current.scrollWidth > scroller.current.clientWidth + 1) return;
    e.preventDefault();
    run();
  };

  // The reader's actions in the command palette, with their keys (the app has no other list of shortcuts).
  const mod = isMac() ? "⌘" : "Ctrl+";
  useRegisterActions(() => {
    const run = {
      "reader:find": () => {
        setFindOpen(true);
        find.focus();
      },
      "reader:fitWidth": () => zoomTo("fit-width"),
      "reader:fitPage": () => zoomTo("fit-page"),
      "reader:zoomIn": () => zoomTo(zoomStep(scaleRef.current, 1)),
      "reader:zoomOut": () => zoomTo(zoomStep(scaleRef.current, -1)),
      "reader:next": () => goTo(currentPage + 1),
      "reader:previous": () => goTo(currentPage - 1),
      "reader:highlight": () => {
        interactions.highlightSelection();
      },
      "reader:panel": () => setPanel((p) => (p ? null : "annotations")),
    };
    return readerPalette(t, mod).map((action) => ({ ...action, run: run[action.id as keyof typeof run] }));
  });

  // Ready for the keyboard as it opens.
  useEffect(() => {
    scroller.current?.focus({ preventScroll: true });
  }, []);

  const contentWidth = Math.max(view.width, layout.width);
  const dim = settings.dimPagesInDarkMode;
  const narrow = narrowPane || view.width + (panel ? 300 : 0) < 640;
  const overlayPanel = !!panel && view.width < 560;

  const guardContent = (event: React.SyntheticEvent) => {
    if (store.readable()) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <ReaderContext.Provider value={ctx}>
      <div
        className="nt-reader flex h-full flex-col"
        data-reader
        onKeyDown={onKeyDown}
        onCopyCapture={guardContent}
        onCutCapture={guardContent}
        onDragStartCapture={guardContent}
        onContextMenuCapture={guardContent}
        data-dim={dim || undefined}
      >
        <TopBar
          info={info}
          embedded={embedded}
          narrow={narrow}
          page={currentPage}
          pageCount={doc.numPages}
          onPage={(p) => (goTo(p), scroller.current?.focus({ preventScroll: true }))}
          scale={scale}
          zoomMode={effectiveZoom.mode}
          onZoom={zoomTo}
          tool={tool}
          onTool={setTool}
          editable={canAnnotate}
          pen={interactions.pen}
          panel={!!panel}
          onPanel={() => setPanel((p) => (p ? null : "annotations"))}
          onFind={() => (setFindOpen(true), find.focus())}
        />
        <UnsavedBar
          items={unsavedItems}
          store={store}
          temporary={status.temporary}
          heldOffline={status.heldOffline}
          waiting={status.waiting && info.permissions.canAnnotate}
          checking={status.checking}
        />
        {findOpen && <FindBar find={find} onClose={() => (setFindOpen(false), scroller.current?.focus({ preventScroll: true }))} />}
        <div className="relative flex min-h-0 flex-1">
          <div
            ref={scroller}
            tabIndex={-1}
            onScroll={handleScroll}
            className="nt-reader-scroller relative min-w-0 flex-1 overflow-auto outline-none"
            data-reader-scroller
            data-tool={tool}
          >
            <div
              ref={content}
              className="relative"
              style={{ height: layout.total, width: contentWidth, touchAction: tool === "pen" || tool === "region" ? "none" : "pan-x pan-y" }}
              {...interactions.handlers}
            >
              {Array.from({ length: Math.max(0, last - first + 1) }, (_, k) => {
                const i = first + k;
                return (
                  <PdfPage
                    key={i}
                    index={i}
                    top={layout.tops[i]!}
                    left={leftOf(layout, i, contentWidth)}
                    width={layout.widths[i]!}
                    height={layout.heights[i]!}
                    scale={scale}
                    renderScale={renderScale}
                    size={sizes[i]!}
                  />
                );
              })}
            </div>
          </div>
          {panel && (
            <SidePanel
              tab={panel}
              onTab={setPanel}
              onClose={() => setPanel(null)}
              overlay={overlayPanel}
              annotations={shown}
              sizes={sizes}
              currentPage={currentPage}
              onOpenAnnotation={(a) => interactions.reveal(a)}
              onPage={(p, offset) => goTo(p, offset ?? 0)}
            />
          )}
        </div>
        {interactions.overlays}
      </div>
    </ReaderContext.Provider>
  );
}
