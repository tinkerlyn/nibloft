import { splitPalette } from "@nibloft/shared";
import { useSurfaceFocus } from "../page-types/focus";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  createPath,
  Navigate,
  parsePath,
  Route,
  Router,
  Routes,
  UNSAFE_LocationContext,
  UNSAFE_RouteContext,
  useLocation,
  useNavigate,
  type Navigator,
  type To,
} from "react-router-dom";
import { ArrowLeft, ArrowLeftRight, Columns2, Maximize2, Pin, X } from "lucide-react";
import { t } from "@nibloft/shared";
import {
  canGoBack,
  closeSidePane,
  getFocusedPane,
  getPinnedPane,
  MIN_PANE_WIDTH,
  openInSidePane,
  openSideInMain,
  PaneContext,
  PaneNarrowContext,
  PaneOverlayContext,
  setFocusedPane,
  setMainPane,
  setSplitRoom,
  sideEntry,
  sidePaneBack,
  sidePaneLink,
  sidePaneNavigate,
  SPLIT_MIN_WINDOW,
  swapPanes,
  takeDeflectedMain,
  togglePinnedPane,
  usePanesVersion,
  type PaneId,
} from "../lib/panes";
import { sideOf, useTabs } from "../lib/tabs";
import type { PublicUser } from "@nibloft/shared";
import { useMedia } from "../lib/mobile";
import { holdSplitView } from "../lib/offline-authorization";
import { useSession } from "../lib/session";
import { useRegisterActions } from "../lib/actions";
import { placeRoutes } from "../routes";
import { ChunkErrorBoundary } from "./ChunkErrorBoundary";
import { isTabPath, usePageSummaries, usePlace } from "./TabBar";
import { DRAG_TYPE, FAVORITE_TYPE } from "./PageTree";
import { isMac } from "./QuickCapture";

const RATIO_KEY = "nibloft-split-ratio";
/** Below this width, a pane's page takes its compact margins (as on a phone in landscape). */
const NARROW_PANE = 640;

function readRatio() {
  try {
    const r = Number(localStorage.getItem(RATIO_KEY));
    return r > 0 && r < 1 ? r : 0.5;
  } catch {
    return 0.5;
  }
}

function saveRatio(r: number) {
  try {
    localStorage.setItem(RATIO_KEY, String(r));
  } catch {
    // Private browsing: not remembered.
  }
}

const closeKeys = () => (isMac() ? "⌘⇧\\" : "Ctrl+Shift+\\");
const switchKeys = () => (isMac() ? "⌘⌥\\" : "Ctrl+Alt+\\");

/** The element focused last in each pane, to come back to it when switching panes from the keyboard. */
const lastFocus = new Map<PaneId, HTMLElement>();

/** Makes `pane` the one worked in, and puts the keyboard there. */
function focusPane(pane: PaneId) {
  setFocusedPane(pane);
  const root = document.querySelector<HTMLElement>(`[data-pane="${pane}"]`);
  if (!root) return;
  const last = lastFocus.get(pane);
  const target =
    last?.isConnected && root.contains(last)
      ? last
      : (root.querySelector<HTMLElement>('.ProseMirror[contenteditable="true"]') ?? root.querySelector<HTMLElement>("[data-pane-scroller]"));
  target?.focus({ preventScroll: true });
}

/** A place dragged from the sidebar (a page of a tree, or a favorite). */
const draggedPage = (e: React.DragEvent) => e.dataTransfer.types.includes(DRAG_TYPE) || e.dataTransfer.types.includes(FAVORITE_TYPE);

/**
 * The content area, in one pane or two side by side (see lib/panes.ts). The main pane shows what the router shows
 * (`children`); the side pane, on the right, its own place, in a router of its own. A thin divider between them
 * resizes them (double-click: halves), and the side pane has a slim header: back, its title, swap, open in the main
 * pane, close. There is only one pane on narrow screens: a side pane opened before waits there for more room.
 */
export function SplitView({ children }: { children: ReactNode }) {
  const { user } = useSession();
  const { focused: immersive } = useSurfaceFocus();
  const tabs = useTabs();
  const side = sideOf(tabs);
  usePanesVersion();
  const location = useLocation();
  const navigate = useNavigate();
  const mainPath = location.pathname + location.search + location.hash;
  const goMain = useCallback((path: string) => navigate(path), [navigate]);
  useLayoutEffect(() => {
    setMainPane(mainPath, goMain);
    // The browser's back or forward button moved a pinned main pane: the place goes to the side pane, and it stays.
    const back = takeDeflectedMain();
    if (back) navigate(back, { replace: true });
  }, [mainPath, goMain, navigate]);

  // Room for two panes: a wide enough window, and a content area that fits both at their smallest.
  const wideWindow = useMedia(`(min-width: ${SPLIT_MIN_WINDOW}px)`);
  const row = useRef<HTMLDivElement>(null);
  const [rowWidth, setRowWidth] = useState(0);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    setRowWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setRowWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const room = wideWindow && rowWidth >= 2 * MIN_PANE_WIDTH;
  useEffect(() => setSplitRoom(room && !immersive), [room, immersive]);
  const keepSideMounted = room && !!side && !!user;
  const shown = keepSideMounted && !immersive;
  useLayoutEffect(() => (keepSideMounted ? holdSplitView() : undefined), [keepSideMounted]);
  const focused = getFocusedPane();
  const pinned = shown ? getPinnedPane() : null;

  const [ratio, setRatio] = useState(readRatio);
  const [resizing, setResizing] = useState(false);
  const bound = rowWidth ? MIN_PANE_WIDTH / rowWidth : 0.2;
  const clamp = (r: number) => Math.min(1 - bound, Math.max(bound, r));
  const shownRatio = clamp(ratio);
  const mainWidth = shown ? rowWidth * shownRatio : rowWidth;

  // A page dragged from the sidebar onto the right half opens there.
  const [dropping, setDropping] = useState(false);
  useEffect(() => {
    if (!dropping) return;
    const stop = () => setDropping(false);
    window.addEventListener("dragend", stop);
    window.addEventListener("drop", stop);
    return () => {
      window.removeEventListener("dragend", stop);
      window.removeEventListener("drop", stop);
    };
  }, [dropping]);
  const inDropZone = (e: React.DragEvent) => {
    const box = row.current!.getBoundingClientRect();
    return e.clientX > box.left + (shown ? mainWidth : box.width / 2);
  };

  useAltClickToSide();
  useSplitShortcuts(mainPath, shown, room && !immersive);
  useSplitActions(mainPath, shown, room && !immersive);

  // Clicks and typing say which pane is worked in.
  const track = (pane: PaneId) => ({
    onPointerDownCapture: () => setFocusedPane(pane),
    onFocusCapture: (e: React.FocusEvent) => {
      setFocusedPane(pane);
      if (e.target instanceof HTMLElement) lastFocus.set(pane, e.target);
    },
  });

  const [mainOverlay, setMainOverlay] = useState<HTMLElement | null>(null);
  const [sideOverlay, setSideOverlay] = useState<HTMLElement | null>(null);
  const hairline = <div className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0.5 bg-blue-500/40" aria-hidden />;

  return (
    <div
      ref={row}
      className={`relative flex h-full print:block print:h-auto ${resizing ? "cursor-col-resize select-none" : ""}`}
      data-split={shown || undefined}
      onDragOverCapture={(e) => {
        if (immersive || !room || !draggedPage(e)) return;
        const over = inDropZone(e);
        setDropping(over);
        if (!over) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "move";
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDropCapture={(e) => {
        if (immersive || !room || !draggedPage(e) || !inDropZone(e)) return;
        e.preventDefault();
        e.stopPropagation();
        setDropping(false);
        const id = e.dataTransfer.getData(DRAG_TYPE) || e.dataTransfer.getData(FAVORITE_TYPE);
        if (id) openInSidePane(`/page/${id}`);
      }}
    >
      <div
        data-pane="main"
        className={`relative h-full min-w-0 print:h-auto ${shown ? "flex flex-col" : ""}`}
        style={{ flex: shown ? `0 0 ${shownRatio * 100}%` : "1 1 0%" }}
        data-pinned={pinned === "main" || undefined}
        {...(shown ? track("main") : {})}
      >
        {shown && <PaneHeader pane="main" path={mainPath} pinned={pinned === "main"} />}
        <div
          data-pane-scroller
          tabIndex={-1}
          className={`overflow-y-auto outline-none print:h-auto print:overflow-visible ${shown ? "min-h-0 flex-1" : "h-full"}`}
        >
          <PaneContext.Provider value="main">
            <PaneOverlayContext.Provider value={shown ? mainOverlay : null}>
              <PaneNarrowContext.Provider value={shown && mainWidth < NARROW_PANE}>{children}</PaneNarrowContext.Provider>
            </PaneOverlayContext.Provider>
          </PaneContext.Provider>
        </div>
        {shown && <div ref={setMainOverlay} className="pointer-events-none absolute inset-0 z-40 overflow-hidden *:pointer-events-auto" />}
        {shown && focused === "main" && hairline}
      </div>
      {keepSideMounted && (
        <section
          data-pane="side"
          style={immersive ? { display: "none" } : undefined}
          aria-label={t("split.sidePane")}
          data-pinned={pinned === "side" || undefined}
          className="relative flex h-full min-w-0 flex-1 flex-col border-l border-neutral-200 print:h-auto dark:border-neutral-800"
          {...track("side")}
        >
          <Divider
            ratio={shownRatio}
            bound={bound}
            onResizing={setResizing}
            onChange={(r) => setRatio(clamp(r))}
            onCommit={(r) => saveRatio(clamp(r))}
            rowBox={() => row.current!.getBoundingClientRect()}
          />
          <PaneHeader pane="side" path={side!} pinned={pinned === "side"} />
          <div className="relative min-h-0 flex-1">
            <div data-pane-scroller tabIndex={-1} className="h-full overflow-y-auto outline-none print:h-auto print:overflow-visible">
              <PaneOverlayContext.Provider value={sideOverlay}>
                <PaneNarrowContext.Provider value={rowWidth - mainWidth < NARROW_PANE}>
                  {/* Each tab has its own side pane: another tab's starts afresh. */}
                  <SideRouter key={tabs.enabled ? (tabs.active ?? "") : ""} path={side!} user={user!} />
                </PaneNarrowContext.Provider>
              </PaneOverlayContext.Provider>
            </div>
            <div ref={setSideOverlay} className="pointer-events-none absolute inset-0 z-40 overflow-hidden *:pointer-events-auto" />
          </div>
          {focused === "side" && hairline}
        </section>
      )}
      {dropping && (
        <div
          className="pointer-events-none absolute inset-y-2 right-2 z-50 flex items-center justify-center rounded-xl border-2 border-dashed border-blue-400/70 bg-blue-500/10 text-sm font-medium text-blue-700 dark:text-blue-300"
          style={{ left: shown ? mainWidth + 8 : "50%" }}
          data-split-drop
        >
          <span className="flex items-center gap-2 rounded-md bg-white/90 px-3 py-1.5 shadow-sm dark:bg-neutral-900/90">
            <Columns2 size={16} /> {t("split.openToSide")}
          </span>
        </div>
      )}
    </div>
  );
}

const ROOT_ROUTE = { outlet: null, matches: [], isDataRoute: false };
const pathOf = (to: To) => (typeof to === "string" ? to : createPath(to));

/**
 * The side pane's own router. React Router refuses a router inside another one, so the outer one's place is hidden
 * from it first (its location and its matched routes): inside, `useParams`, `useNavigate`, `<Link>`,
 * `useSearchParams`… read and move the side pane, which keeps its history in lib/panes.ts.
 */
function SideRouter({ path, user }: { path: string; user: PublicUser }) {
  const entry = sideEntry(path);
  const location = useMemo(() => ({ ...parsePath(path), state: entry.state, key: entry.key }), [path, entry.state, entry.key]);
  const navigator = useMemo<Navigator>(
    () => ({
      createHref: pathOf,
      go: (delta) => delta < 0 && sidePaneBack(),
      push: (to, state) => sidePaneLink(pathOf(to), { state }),
      replace: (to, state) => sidePaneNavigate(pathOf(to), { replace: true, state }),
    }),
    [],
  );
  return (
    <UNSAFE_LocationContext.Provider value={null as never}>
      <UNSAFE_RouteContext.Provider value={ROOT_ROUTE}>
        <Router location={location} navigator={navigator}>
          <PaneContext.Provider value="side">
            <ChunkErrorBoundary resetOn={entry.key}>
              <Routes>
                {placeRoutes(user)}
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </ChunkErrorBoundary>
          </PaneContext.Provider>
        </Router>
      </UNSAFE_RouteContext.Provider>
    </UNSAFE_LocationContext.Provider>
  );
}

/**
 * A pane's slim header, while there are two: what it shows and the pin that keeps it as it is (see lib/panes.ts). The
 * side pane's also has back, swap, open in the main pane and close.
 */
function PaneHeader({ pane, path, pinned }: { pane: PaneId; path: string; pinned: boolean }) {
  const pages = usePageSummaries();
  const { title, icon } = usePlace(path.split("#")[0]!, pages);
  const isSide = pane === "side";
  const button =
    "shrink-0 rounded-md p-1 text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-800 disabled:opacity-30 disabled:hover:bg-transparent dark:hover:bg-neutral-800 dark:hover:text-neutral-200";
  return (
    <header
      className="print:hidden flex h-9 shrink-0 items-center gap-1 border-b border-neutral-200 bg-neutral-50/70 px-1.5 text-[13px] dark:border-neutral-800 dark:bg-neutral-950/40"
      data-pane-header={pane}
    >
      {isSide && (
        <button
          type="button"
          className={button}
          onClick={sidePaneBack}
          disabled={!canGoBack()}
          title={t("common.back")}
          aria-label={t("common.back")}
          data-pane-back
        >
          <ArrowLeft size={15} />
        </button>
      )}
      <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-neutral-700 dark:text-neutral-300" title={title}>
        {icon}
        <span className="truncate">{title}</span>
      </span>
      <button
        type="button"
        className={`${button} ${pinned ? "text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300" : ""}`}
        onClick={() => togglePinnedPane(pane)}
        title={pinned ? t("split.unpinHint") : t("split.pinHint")}
        aria-label={t("split.pin")}
        aria-pressed={pinned}
        data-pane-pin
      >
        <Pin size={14} fill={pinned ? "currentColor" : "none"} />
      </button>
      {isSide && (
        <>
          <button type="button" className={button} onClick={swapPanes} title={t("split.swap")} aria-label={t("split.swap")} data-pane-swap>
            <ArrowLeftRight size={15} />
          </button>
          <button type="button" className={button} onClick={openSideInMain} title={t("split.openInMain")} aria-label={t("split.openInMain")} data-pane-main>
            <Maximize2 size={14} />
          </button>
          <button
            type="button"
            className={button}
            onClick={closeSidePane}
            title={`${t("split.close")} (${closeKeys()})`}
            aria-label={t("split.close")}
            data-pane-close
          >
            <X size={15} />
          </button>
        </>
      )}
    </header>
  );
}

/** The line between the panes: dragged, it resizes them; double-clicked, they take half each. */
function Divider({
  ratio,
  bound,
  onResizing,
  onChange,
  onCommit,
  rowBox,
}: {
  ratio: number;
  bound: number;
  onResizing: (on: boolean) => void;
  onChange: (r: number) => void;
  onCommit: (r: number) => void;
  rowBox: () => DOMRect;
}) {
  const [active, setActive] = useState(false);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const box = rowBox();
    let last = ratio;
    setActive(true);
    onResizing(true);
    const move = (ev: PointerEvent) => {
      last = (ev.clientX - box.left) / box.width;
      onChange(last);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      setActive(false);
      onResizing(false);
      onCommit(last);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 0.1 : 0.02;
    const next = e.key === "ArrowLeft" ? ratio - step : e.key === "ArrowRight" ? ratio + step : e.key === "Home" ? bound : e.key === "End" ? 1 - bound : null;
    if (next === null) return;
    e.preventDefault();
    onChange(next);
    onCommit(next);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("split.resize")}
      aria-valuemin={Math.round(bound * 100)}
      aria-valuemax={Math.round((1 - bound) * 100)}
      aria-valuenow={Math.round(ratio * 100)}
      tabIndex={0}
      title={t("split.resizeHint")}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => (onChange(0.5), onCommit(0.5))}
      data-split-divider
      className="group/divider print:hidden absolute top-0 bottom-0 -left-1.5 z-40 w-3 cursor-col-resize outline-none"
    >
      <div
        className={`mx-auto h-full w-0.5 transition-colors ${active ? "bg-blue-500/70" : "bg-transparent group-hover/divider:bg-neutral-300 group-focus-visible/divider:bg-blue-500/70 dark:group-hover/divider:bg-neutral-700"}`}
      />
    </div>
  );
}

/**
 * Alt+click (Option+click on a Mac) on a link to a place of the app opens it in the side pane: the sidebar, page
 * links and mentions, link cards… Text links and chips of an editable page keep Alt+click to select them for editing.
 */
function useAltClickToSide() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
      if (!a || a.hasAttribute("download") || a.origin !== window.location.origin || !isTabPath(a.pathname)) return;
      const editor = a.closest<HTMLElement>(".ProseMirror");
      if (editor?.isContentEditable) {
        const island = a.closest('[contenteditable="false"]');
        if (!island || island === a) return;
      }
      e.preventDefault();
      e.stopPropagation();
      openInSidePane(a.pathname + a.search + a.hash);
    };
    // Captured before the links' own handlers, which would follow them (and before the browser downloads them).
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
}

/** Ctrl/⌘+Shift+\ opens the place shown to the side, or closes the side pane; Ctrl/⌘+Alt+\ goes to the other pane. */
function useSplitShortcuts(mainPath: string, shown: boolean, room: boolean) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Backslash" || !(e.ctrlKey || e.metaKey)) return;
      if (e.shiftKey && !e.altKey) {
        if (!shown && !(room && isTabPath(mainPath.split("?")[0]!))) return;
        e.preventDefault();
        if (shown) closeSidePane();
        else openInSidePane(mainPath);
      } else if (e.altKey && !e.shiftKey && shown) {
        e.preventDefault();
        focusPane(getFocusedPane() === "main" ? "side" : "main");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mainPath, shown, room]);
}

/** The split view's actions in the command palette. */
function useSplitActions(mainPath: string, shown: boolean, room: boolean) {
  useRegisterActions(() => {
    const icons = { "split:open": Columns2, "split:close": X, "split:focus": ArrowLeftRight, "split:pin": Pin };
    const run = {
      "split:open": () => openInSidePane(mainPath),
      "split:close": closeSidePane,
      // Once the palette has closed and given the keyboard back.
      "split:focus": () => void requestAnimationFrame(() => focusPane(getFocusedPane() === "main" ? "side" : "main")),
      "split:pin": () => togglePinnedPane(getFocusedPane()),
    };
    return splitPalette(t, { shown, canOpen: room && isTabPath(mainPath.split("?")[0]!), closeKey: closeKeys(), switchKey: switchKeys() })
      .map((action) => {
        const id = action.id as keyof typeof run;
        const Icon = icons[id];
        return { ...action, icon: <Icon size={16} />, run: run[id] };
      });
  });
}
