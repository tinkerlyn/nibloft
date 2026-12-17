import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { ChevronLeft, ChevronRight, Menu } from "lucide-react";
import { isMac } from "./QuickCapture";
import { t } from "@nibloft/shared";
import { useIsMobile } from "../lib/mobile";
import { usePane } from "../lib/panes";

import { SurfaceFocusContext } from "../page-types/focus";

interface SidebarState {
  /** Opens the drawer on phones. */
  open: () => void;
  close: () => void;
  /** Wide screens: the sidebar is put away, and shows over the content while hovered. */
  collapsed: boolean;
  toggle: () => void;
  peek: (on: boolean) => void;
}
const SidebarContext = createContext<SidebarState | null>(null);
const COLLAPSED_KEY = "nibloft-sidebar-collapsed";
/** How long the page takes to fade in (--nt-dur-slow in index.css). */
const SLIDE_MS = 240;
const reducedMotion = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

const WIDTH_KEY = "nibloft-sidebar-width";
const DEFAULT_WIDTH = 256;
const MIN_WIDTH = 200;
const MAX_WIDTH = 480;
const clampWidth = (w: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, w)));

function readWidth() {
  try {
    const w = Number(localStorage.getItem(WIDTH_KEY));
    return w ? clampWidth(w) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Sidebar next to the content on wide screens, which can be put away (« or Ctrl+\) and then shows over the content
 * when the menu button or the left edge is hovered. On phones it slides over the content when opened with the menu
 * button, and following a link closes it.
 */
export function SidebarLayout({
  sidebar,
  brand,
  shortcuts,
  top,
  children,
}: {
  sidebar: ReactNode;
  /** The very top of the sidebar: the instance's logo and name (null when hidden), above the shortcuts. */
  brand?: ReactNode;
  shortcuts?: ReactNode;
  /** Over the content, outside its scrolling (the tab bar). */
  top?: ReactNode;
  children: ReactNode;
}) {
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const surfaceFocus = useMemo(() => ({ focused, setFocused }), [focused]);
  useEffect(() => {
    if (focused) setOpen(false);
  }, [focused]);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [width, setWidth] = useState(readWidth);
  const [resizing, setResizing] = useState(false);
  const [peeking, setPeeking] = useState(false);
  // Put away, it floats as a card over the content when hovered; it only takes that shape once it has slid out,
  // so that putting it away is one smooth movement.
  const [floating, setFloating] = useState(collapsed);
  useEffect(() => {
    if (!collapsed) return setFloating(false);
    // Normally when the slide ends (onTransitionEnd below); this in case no slide plays (a narrow window).
    const timer = window.setTimeout(() => setFloating(true), reducedMotion() ? 0 : 1000);
    return () => window.clearTimeout(timer);
  }, [collapsed]);
  const hideTimer = useRef<number | undefined>(undefined);
  const location = useLocation();
  const main = useRef<HTMLElement>(null);
  useEffect(() => setOpen(false), [location.pathname]);
  // A gentle fade when moving to another page; nothing is remounted for it.
  useEffect(() => {
    if (reducedMotion()) return;
    main.current?.animate?.(
      [
        { opacity: 0, transform: "translateY(4px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: SLIDE_MS, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
    );
  }, [location.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const toggle = useCallback(() => {
    setPeeking(false);
    setCollapsed((c) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, c ? "0" : "1");
      } catch {
        // Private browsing: not remembered.
      }
      return !c;
    });
  }, []);
  // Ctrl+\ (⌘\ on a Mac) toggles the sidebar.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "\\") {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle]);
  // Leaving it hides it a moment later, so that the mouse can go from the button to the sidebar.
  const peek = useCallback((on: boolean) => {
    window.clearTimeout(hideTimer.current);
    if (on) setPeeking(true);
    else hideTimer.current = window.setTimeout(() => setPeeking(false), 300);
  }, []);
  // Following a link from it puts it away.
  useEffect(() => setPeeking(false), [location.pathname]);
  const saveWidth = useCallback((w: number) => {
    try {
      localStorage.setItem(WIDTH_KEY, String(w));
    } catch {
      // Private browsing: not remembered.
    }
  }, []);
  // Drag the edge to resize the sidebar, or click it to collapse or dock the sidebar.
  const onHandleDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = width;
    let moved = false;
    let last = startWidth;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) < 3) return;
      if (!moved) setResizing(true);
      moved = true;
      last = clampWidth(startWidth + ev.clientX - startX);
      setWidth(last);
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      setResizing(false);
      if (moved) saveWidth(last);
      else toggle();
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };
  const onHandleKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    const next =
      e.key === "ArrowLeft" ? width - step : e.key === "ArrowRight" ? width + step : e.key === "Home" ? MIN_WIDTH : e.key === "End" ? MAX_WIDTH : null;
    if (next === null) {
      if (e.key === "Enter" || e.key === " ") (e.preventDefault(), toggle());
      return;
    }
    e.preventDefault();
    const w = clampWidth(next);
    setWidth(w);
    saveWidth(w);
  };

  const state = useMemo(() => ({ open: () => setOpen(true), close: () => setOpen(false), collapsed, toggle, peek }), [collapsed, toggle, peek]);

  // On phones the drawer fits above the browser toolbars and keeps the footer clear of the safe area.
  // On wide screens it is always fixed, and a spacer beside the content takes its width: putting it away, the spacer
  // narrows while the sidebar slides out, so the content glides over instead of jumping.
  const sidebarHidden = mobile ? !open : collapsed && !peeking;
  const dock = !mobile && collapsed;
  const toggleLabel = dock ? t("sidebar.dock") : t("sidebar.collapse");
  const desktop = collapsed
    ? `${floating ? "md:top-12 md:bottom-3 md:rounded-r-xl md:border md:border-l-0 md:shadow-2xl" : "md:bottom-0"} ${peeking ? "md:translate-x-0" : "md:-translate-x-full"}`
    : "md:bottom-0 md:z-30 md:translate-x-0";
  return (
    <SidebarContext.Provider value={state}>
      {/* overflow-hidden: the fade-in nudges the page down 4px, which must not make the window scroll. */}
      <div
        className={`flex h-full overflow-hidden print:block print:h-auto print:overflow-visible ${resizing ? "cursor-col-resize select-none" : ""}`}
        style={{ "--sidebar-w": `${width}px` } as React.CSSProperties}
      >
        {open && !focused && <div className="nt-backdrop fixed inset-0 z-40 bg-black/30 md:hidden" onClick={() => setOpen(false)} aria-hidden />}
        {/* Put away: hovering the left edge brings it out. */}
        {collapsed && !focused && (
          <div className="fixed inset-y-0 left-0 z-40 hidden w-2 md:block" onMouseEnter={() => peek(true)} onMouseLeave={() => peek(false)} aria-hidden />
        )}
        <aside
          style={focused ? { display: "none" } : undefined}
          aria-label={t("sidebar.label")}
          inert={sidebarHidden}
          onMouseEnter={collapsed ? () => peek(true) : undefined}
          onMouseLeave={collapsed ? () => peek(false) : undefined}
          onTransitionEnd={(e) => collapsed && e.target === e.currentTarget && e.propertyName === "transform" && setFloating(true)}
          className={`print:hidden group/sidebar fixed top-0 left-0 z-50 flex h-dvh w-72 max-w-[85vw] shrink-0 flex-col border-r pb-[env(safe-area-inset-bottom)] md:h-auto md:pb-0 border-neutral-200 bg-neutral-50 transition-transform duration-(--nt-dur-slow) ease-(--nt-ease-in-out) md:w-(--sidebar-w) dark:border-neutral-800 dark:bg-neutral-950 ${open ? "translate-x-0 shadow-2xl" : "-translate-x-full"} ${desktop}`}
        >
          <div className={brand ? "relative mt-[env(safe-area-inset-top)] min-h-8 shrink-0" : shortcuts ? "relative min-h-8 shrink-0" : "relative"}>
            {brand}
            {shortcuts && <div className="max-h-[45dvh] overflow-y-auto">{shortcuts}</div>}
            {/* Outside the scrolling area and above the resize handle: level with the brand row when there is one, else centered on the toolbar rule. */}
            <button
              type="button"
              onClick={mobile ? () => setOpen(false) : toggle}
              title={mobile ? toggleLabel : `${toggleLabel} (${isMac() ? "⌘" : "Ctrl+"}\\)`}
              aria-label={toggleLabel}
              data-sidebar-toggle
              hidden={sidebarHidden}
              className={`absolute -right-4 z-30 grid size-8 place-items-center rounded-full opacity-0 transition-opacity group-hover/sidebar:opacity-100 focus-visible:opacity-100 touch:opacity-100 ${brand ? "top-3" : shortcuts ? "bottom-0 translate-y-1/2" : "top-2"}`}
            >
              <span className="grid size-6 place-items-center rounded-full border border-neutral-300 bg-white text-neutral-600 shadow-sm hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800">
                {dock ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
              </span>
            </button>
          </div>
          {sidebar}
          {/* The edge, to resize or put away (wide screens). */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("sidebar.resize")}
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={MAX_WIDTH}
            aria-valuenow={width}
            tabIndex={0}
            title={`${collapsed ? t("sidebar.edgeDock") : t("sidebar.edgeClose", { keys: `${isMac() ? "⌘" : "Ctrl+"}\\` })}\n${t("sidebar.edgeResize")}`}
            onPointerDown={onHandleDown}
            onKeyDown={onHandleKey}
            data-sidebar-resize
            className="group/edge absolute top-0 -right-1.5 bottom-0 z-20 hidden w-3 cursor-col-resize outline-none md:block"
          >
            <div
              className={`mx-auto h-full w-0.5 transition-colors ${resizing ? "bg-blue-500/70" : "bg-transparent group-hover/edge:bg-neutral-300 group-focus-visible/edge:bg-blue-500/70 dark:group-hover/edge:bg-neutral-700"}`}
            />
          </div>
        </aside>
        <div
          className={`hidden shrink-0 md:block print:hidden ${resizing ? "" : "transition-[width] duration-(--nt-dur-slow) ease-(--nt-ease-in-out)"} ${collapsed ? "w-0" : "w-(--sidebar-w)"}`}
          style={focused ? { display: "none" } : undefined}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 flex-col print:block">
          {top && <div hidden={focused}>{top}</div>}
          {/* Not scrolled itself: each pane of the split view scrolls (components/SplitView.tsx). */}
          <main ref={main} className="min-h-0 min-w-0 flex-1 overflow-hidden print:overflow-visible">
            <SurfaceFocusContext.Provider value={surfaceFocus}>{children}</SurfaceFocusContext.Provider>
          </main>
        </div>
      </div>
    </SidebarContext.Provider>
  );
}

/** Closes the drawer after choosing a sidebar item. */
export function useCloseSidebar() {
  return useContext(SidebarContext)!.close;
}

/** Opens the sidebar: the drawer on phones; on wide screens, shown only when the sidebar is put away. */
export function MenuButton({ className = "" }: { className?: string }) {
  const ctx = useContext(SidebarContext);
  // The side pane of the split view is beside the content, never next to the sidebar.
  const side = usePane() === "side";
  if (!ctx || side) return null;
  return (
    <button
      onClick={() => (window.matchMedia?.("(min-width: 768px)").matches ? ctx.toggle() : ctx.open())}
      onMouseEnter={() => ctx.collapsed && ctx.peek(true)}
      onMouseLeave={() => ctx.collapsed && ctx.peek(false)}
      aria-label={t("sidebar.open")}
      data-menu-button
      className={`-ml-1 rounded-md p-2 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800 ${ctx.collapsed ? "" : "md:hidden"} ${className}`}
    >
      <Menu size={20} />
    </button>
  );
}

/** Top bar of the pages that have no header of their own, shown on phones. */
export function MobileBar({ children }: { children?: ReactNode }) {
  // Also on wide screens while the sidebar is put away, for its menu button.
  const collapsed = useContext(SidebarContext)?.collapsed;
  return (
    <header
      className={`sticky top-0 z-30 flex items-center gap-1 border-b border-neutral-200 bg-white/95 px-3 py-1.5 backdrop-blur dark:border-neutral-800 dark:bg-neutral-900/95 ${collapsed ? "md:border-b-0" : "md:hidden"}`}
    >
      <MenuButton />
      <span className="flex-1" />
      {children}
    </header>
  );
}
