import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * A small panel beside a place of the page (a selection, a highlight), following it as the reader scrolls: above it,
 * or below when there is no room. Closes on Escape and on a click elsewhere (not on another panel opened from it).
 */
export function Floating({
  getRect,
  onClose,
  children,
  prefer = "above",
  className = "",
  label,
  getBounds,
}: {
  /** Where the panel points to, on screen; null closes it (the place scrolled away and isn't drawn any more). */
  getRect: () => DOMRect | null;
  onClose: () => void;
  children: ReactNode;
  prefer?: "above" | "below";
  className?: string;
  label: string;
  /** The area it must stay in (the reader, which may be one pane of two); the window without it. */
  getBounds?: () => DOMRect | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const latest = useRef({ getRect, onClose, getBounds });
  latest.current = { getRect, onClose, getBounds };

  useLayoutEffect(() => {
    let frame = 0;
    const place = () => {
      frame = 0;
      const rect = latest.current.getRect();
      const el = ref.current;
      if (!rect || !el) return setPos(null);
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const gap = 8;
      const roomAbove = rect.top - h - gap > 8;
      const roomBelow = rect.bottom + h + gap < window.innerHeight - 8;
      const above = prefer === "above" ? roomAbove || !roomBelow : !roomBelow && roomAbove;
      let top = above ? rect.top - h - gap : rect.bottom + gap;
      top = Math.max(8, Math.min(window.innerHeight - h - 8, top));
      // Kept inside the reader when it is wide enough, so that it never covers the sidebar or the other pane.
      const box = latest.current.getBounds?.();
      const [minX, maxX] = box && box.width >= w + 16 ? [box.left + 8, box.right - w - 8] : [8, window.innerWidth - w - 8];
      const left = Math.max(minX, Math.min(maxX, rect.left + rect.width / 2 - w / 2));
      setPos((p) => (p && Math.abs(p.left - left) < 0.5 && Math.abs(p.top - top) < 0.5 ? p : { left, top }));
    };
    const schedule = () => (frame ||= requestAnimationFrame(place));
    place();
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    const observer = new ResizeObserver(schedule);
    if (ref.current) observer.observe(ref.current);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      observer.disconnect();
    };
  }, [prefer]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target || ref.current?.contains(target) || target.closest?.(".nt-pop")) return;
      latest.current.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      latest.current.onClose();
    };
    // After the click that opened it.
    const timer = window.setTimeout(() => document.addEventListener("pointerdown", onDown, true));
    document.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, visibility: pos ? undefined : "hidden" }}
      className={`nt-pop-up fixed z-50 rounded-lg border border-neutral-200 bg-white shadow-lg dark:border-neutral-700 dark:bg-neutral-900 ${className}`}
      data-reader-floating
    >
      {children}
    </div>,
    document.body,
  );
}
