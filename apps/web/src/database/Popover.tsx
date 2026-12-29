import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const OVERLAYS = ".nt-pop, .nt-plugin-dialog:not([hidden])";

/** Escape presses that have closed a popover: the one below it hears the same press, sometimes after it is gone. */
const taken = new WeakSet<Event>();

/** Floating panel anchored under an element. Closes on outside click and Escape. */
export function Popover({
  anchor,
  onClose,
  children,
  width: wanted = 260,
  align = "start",
}: {
  anchor: HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
  width?: number;
  align?: "start" | "end";
}) {
  // Never wider than a phone screen.
  const width = Math.min(wanted, window.innerWidth - 16);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!anchor) return;
    const place = () => {
      const r = anchor.getBoundingClientRect();
      const height = ref.current?.offsetHeight ?? 200;
      const top = r.bottom + 4 + height > window.innerHeight ? Math.max(8, r.top - height - 4) : r.bottom + 4;
      setPos((p) => {
        const left = Math.max(8, Math.min(align === "end" ? r.right - width : r.left, window.innerWidth - width - 8));
        return p && p.left === left && p.top === top ? p : { left, top };
      });
    };
    place();
    // The anchor can grow while the panel is open (an equation drawn as it is typed): the panel follows it.
    // Only a real element: the block menu anchors to a fixed spot (an object with a rectangle), not observable.
    const observer = typeof ResizeObserver === "undefined" || !(anchor instanceof Element) ? null : new ResizeObserver(place);
    observer?.observe(anchor);
    // The panel can grow too (a form or a list of rows in it). It moves only when its end would be out of reach, so that
    // a list which gets shorter while somebody types stays where it is.
    const own =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (ref.current && ref.current.getBoundingClientRect().bottom > window.innerHeight) place();
          });
    if (ref.current) own?.observe(ref.current);
    return () => {
      observer?.disconnect();
      own?.disconnect();
    };
  }, [anchor, width, align]);

  useEffect(() => {
    // Menus and plugin pickers opened from a popover sit later in the page and close first on Escape.
    const openedLater = (el: Element | null) =>
      !!el && !!ref.current && el !== ref.current && !!(ref.current.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (target instanceof Element && openedLater(target.closest(OVERLAYS))) return;
      if (ref.current && !ref.current.contains(target) && !anchor?.contains(target)) onClose();
    };
    // A press that a canvas takes for itself (an ink surface cancels pointerdown) is followed by no mousedown.
    const onTakenPress = (e: PointerEvent) => {
      if (e.defaultPrevented) onDown(e);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || taken.has(e)) return;
      const pops = document.querySelectorAll(OVERLAYS);
      if (openedLater(pops[pops.length - 1] ?? null)) return;
      // Only this popover closes, not a dialog it sits in.
      e.preventDefault();
      taken.add(e);
      onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("pointerdown", onTakenPress);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("pointerdown", onTakenPress);
      document.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div
      ref={ref}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width }}
      className="nt-pop fixed z-50 max-h-[calc(100dvh-16px)] overflow-y-auto rounded-lg border border-neutral-200 bg-white p-1 text-sm shadow-xl dark:border-neutral-700 dark:bg-neutral-900"
    >
      {children}
    </div>,
    document.body,
  );
}
