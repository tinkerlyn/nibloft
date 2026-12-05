import { useEffect, type RefObject } from "react";

type ZoomTo = (next: number, clientX?: number, clientY?: number) => void;

/** Safari's pinch on a trackpad (it sends no Ctrl+wheel). */
interface GestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

/**
 * Zooming with the hands: Ctrl/⌘ + wheel and a trackpad's pinch (Chrome and Firefox send them as Ctrl + wheel, Safari
 * as gesture events), and two fingers on a touch screen, which also move the pages. Each zooms around the point
 * between the fingers (or under the pointer), which stays where it is.
 */
export function useZoomGestures(scroller: RefObject<HTMLDivElement | null>, scale: () => number, zoomTo: ZoomTo) {
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;

    let pending: { scale: number; x: number; y: number } | null = null;
    let frame = 0;
    const zoomSoon = (next: number, x: number, y: number) => {
      pending = { scale: next, x, y };
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        if (pending) zoomTo(pending.scale, pending.x, pending.y);
        pending = null;
      });
    };
    const current = () => pending?.scale ?? scale();

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      // A trackpad's pinch sends small steps; a mouse wheel's notch (about 100) zooms one step, not three.
      const delta = Math.max(-25, Math.min(25, e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY));
      zoomSoon(current() * Math.exp(-delta * 0.01), e.clientX, e.clientY);
    };

    // Safari's pinch: relative to its start.
    let gestureStart = 1;
    let touching = false;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gestureStart = current();
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      // On a touch screen, the fingers are followed by the touch events below.
      if (touching) return;
      const g = e as GestureEvent;
      zoomSoon(gestureStart * g.scale, g.clientX, g.clientY);
    };

    // Two fingers: they move the pages, and their distance zooms around the point between them.
    let pinch: { distance: number; scale: number; x: number; y: number } | null = null;
    const mid = (t: TouchList) => ({ x: (t[0]!.clientX + t[1]!.clientX) / 2, y: (t[0]!.clientY + t[1]!.clientY) / 2 });
    const dist = (t: TouchList) => Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY);
    const onTouchStart = (e: TouchEvent) => {
      touching = e.touches.length > 0;
      if (e.touches.length !== 2) return;
      pinch = { distance: dist(e.touches), scale: current(), ...mid(e.touches) };
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const m = mid(e.touches);
      el.scrollBy(pinch.x - m.x, pinch.y - m.y);
      pinch.x = m.x;
      pinch.y = m.y;
      const next = pinch.scale * (dist(e.touches) / pinch.distance);
      if (Math.abs(next - current()) > 0.002) zoomSoon(next, m.x, m.y);
    };
    const onTouchEnd = (e: TouchEvent) => {
      touching = e.touches.length > 0;
      if (e.touches.length < 2) pinch = null;
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd);
    el.addEventListener("touchcancel", onTouchEnd);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [scroller, scale, zoomTo]);
}
