import { whenHidden } from "../../lib/hidden";
import { InputPolicy } from "./policy";
import { tiltToAngles } from "./capture";

/**
 * Pointer input for an ink surface: one element (the scrolling area of a notebook, a board's viewport) listens, and
 * the policy (policy.ts) says what each pointer does. A drawing pointer is captured, so that it keeps drawing outside
 * the element; its samples come from `getCoalescedEvents()` (all of them, not one per frame) and reach the surface
 * once per animation frame. Panning and pinching are done here too, since `touch-action: none` (needed so that a pen
 * keeps its capture on iPad) takes the browser's own scrolling away; one-finger scrolling gets a gentle inertia unless
 * the person asked for reduced motion.
 */

/** A pointer sample in client (CSS) pixels. */
export interface RawSample {
  clientX: number;
  clientY: number;
  pressure?: number;
  altitude?: number;
  azimuth?: number;
  /** Milliseconds (event time). */
  t: number;
}

export interface InkInputHandlers {
  /** A pointer starts drawing (or erasing). Return false to refuse it (not over a sheet). */
  start(sample: RawSample, info: { pointerType: string; eraser: boolean }): boolean;
  /** New samples of the drawing pointer, once per frame. */
  move(samples: RawSample[]): void;
  /** The drawing pointer lifted, or the element stopped hearing from it (its capture went, the tab was hidden): commit. */
  end(): void;
  /** The drawing pointer was taken back (a second finger, a pen arriving, pointercancel): drop its ink. */
  cancel(): void;
  /** Scroll by CSS pixels (content moves with the finger: dx > 0 shows what is to the left). */
  pan(dx: number, dy: number): void;
  /** Zoom by a factor around a point in client pixels. */
  zoom(factor: number, clientX: number, clientY: number): void;
  /** A mouse or pen hovering (null: it left), for the eraser's cursor. */
  hover?(clientX: number, clientY: number, pointerType: string): void;
  hoverEnd?(): void;
}

function sampleOf(e: PointerEvent): RawSample {
  const s: RawSample = { clientX: e.clientX, clientY: e.clientY, t: e.timeStamp };
  if (e.pointerType === "pen") {
    s.pressure = e.pressure;
    if (typeof e.altitudeAngle === "number" && typeof e.azimuthAngle === "number") {
      s.altitude = e.altitudeAngle;
      s.azimuth = e.azimuthAngle;
    } else if (typeof e.tiltX === "number" && typeof e.tiltY === "number") {
      const angles = tiltToAngles(e.tiltX, e.tiltY);
      s.altitude = angles.altitude;
      s.azimuth = angles.azimuth;
    }
  }
  return s;
}

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface InkInput {
  policy: InputPolicy;
  /** Cancels a drawing in progress (Escape, a tool change). */
  cancelStroke(): void;
  detach(): void;
}

export function attachInkInput(element: HTMLElement, policy: InputPolicy, handlers: InkInputHandlers): InkInput {
  let drawingId: number | null = null;
  let queued: RawSample[] = [];
  let frame = 0;
  /** Pointers that scroll or pinch, with their last position. */
  const movers = new Map<number, { x: number; y: number }>();
  let pinchDistance = 0;
  let velocity = { x: 0, y: 0, t: 0 };
  let inertia = 0;
  /** Where the drawing pointer was last: the first finger of a pinch that began as a stroke. */
  let lastDrawn: RawSample | null = null;

  const flush = () => {
    frame = 0;
    if (queued.length) {
      const batch = queued;
      queued = [];
      handlers.move(batch);
    }
  };

  const stopInertia = () => {
    if (inertia) cancelAnimationFrame(inertia);
    inertia = 0;
  };

  const endDrawing = (commit: boolean) => {
    if (drawingId === null) return;
    if (frame) cancelAnimationFrame(frame);
    if (commit) flush();
    frame = 0;
    queued = [];
    drawingId = null;
    if (commit) handlers.end();
    else handlers.cancel();
  };

  const centroid = () => {
    let x = 0;
    let y = 0;
    for (const p of movers.values()) {
      x += p.x;
      y += p.y;
    }
    return { x: x / movers.size, y: y / movers.size };
  };
  const spread = () => {
    const [a, b] = [...movers.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  const capture = (id: number) => {
    try {
      element.setPointerCapture(id);
    } catch {
      // Synthetic or already-released pointers can still work inside the element.
    }
  };
  const release = (id: number) => {
    if (element.hasPointerCapture(id)) element.releasePointerCapture(id);
  };
  const cancelStroke = () => {
    if (drawingId === null) return;
    const id = drawingId;
    policy.cancel(id);
    endDrawing(false);
    release(id);
  };

  const onDown = (e: PointerEvent) => {
    stopInertia();
    if (e.target instanceof Element && e.target.closest("button, a[href], input, select, textarea, [contenteditable='true']")) return;
    const action = policy.down(e);
    if (action.kind === "ignore") return;
    if (action.kind === "pinch") {
      if (action.cancel !== undefined && action.cancel === drawingId) {
        if (lastDrawn) movers.set(action.cancel, { x: lastDrawn.clientX, y: lastDrawn.clientY });
        endDrawing(false);
      }
      movers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      pinchDistance = spread();
      velocity = { x: 0, y: 0, t: e.timeStamp };
      e.preventDefault();
      capture(e.pointerId);
      return;
    }
    if (action.kind === "pan") {
      movers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      velocity = { x: 0, y: 0, t: e.timeStamp };
      e.preventDefault();
      capture(e.pointerId);
      return;
    }
    // A pen arriving while a finger draws: the finger's ink goes (the policy already forgot it).
    if (drawingId !== null) cancelStroke();
    if (e.pointerType === "pen") {
      for (const id of movers.keys()) {
        if (policy.actionOf(id)) continue;
        movers.delete(id);
        release(id);
      }
      pinchDistance = spread();
    }
    const sample = sampleOf(e);
    if (!handlers.start(sample, { pointerType: e.pointerType, eraser: action.eraser })) {
      policy.cancel(e.pointerId);
      return;
    }
    drawingId = e.pointerId;
    lastDrawn = sample;
    e.preventDefault();
    capture(e.pointerId);
  };

  const onMove = (e: PointerEvent) => {
    if (e.pointerId === drawingId) {
      const events = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
      for (const c of events.length ? events : [e]) {
        lastDrawn = sampleOf(c);
        queued.push(lastDrawn);
      }
      if (!frame) frame = requestAnimationFrame(flush);
      return;
    }
    const mover = movers.get(e.pointerId);
    if (mover) {
      const before = centroid();
      const beforeSpread = pinchDistance;
      mover.x = e.clientX;
      mover.y = e.clientY;
      const after = centroid();
      const dx = after.x - before.x;
      const dy = after.y - before.y;
      if (dx || dy) handlers.pan(dx, dy);
      if (movers.size === 2) {
        pinchDistance = spread();
        if (beforeSpread > 0 && pinchDistance > 0 && pinchDistance !== beforeSpread) handlers.zoom(pinchDistance / beforeSpread, after.x, after.y);
      } else {
        const dt = Math.max(1, e.timeStamp - velocity.t);
        // Smoothed velocity in pixels per millisecond, for the inertia after the finger lifts.
        velocity = { x: velocity.x * 0.6 + (dx / dt) * 0.4, y: velocity.y * 0.6 + (dy / dt) * 0.4, t: e.timeStamp };
      }
      return;
    }
    if (e.pointerType !== "touch" && e.buttons === 0) handlers.hover?.(e.clientX, e.clientY, e.pointerType);
  };

  const onUp = (e: PointerEvent) => {
    policy.up(e);
    if (e.pointerId === drawingId) {
      // The last sample is where the pointer lifted: a tick shorter than one frame still has its end.
      const sample = sampleOf(e);
      if (e.pointerType === "pen" && sample.pressure === 0 && lastDrawn) {
        sample.pressure = lastDrawn.pressure;
        sample.altitude = lastDrawn.altitude;
        sample.azimuth = lastDrawn.azimuth;
      }
      queued.push(sample);
      endDrawing(true);
      return;
    }
    if (movers.delete(e.pointerId)) {
      pinchDistance = spread();
      if (movers.size === 0 && !reducedMotion() && e.timeStamp - velocity.t < 80 && Math.hypot(velocity.x, velocity.y) > 0.1) {
        let { x: vx, y: vy } = velocity;
        let last = performance.now();
        const glide = (now: number) => {
          const dt = Math.min(32, now - last);
          last = now;
          handlers.pan(vx * dt, vy * dt);
          vx *= Math.pow(0.995, dt);
          vy *= Math.pow(0.995, dt);
          inertia = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(glide) : 0;
        };
        inertia = requestAnimationFrame(glide);
      }
    }
  };

  const onCancel = (e: PointerEvent) => {
    policy.up(e);
    // A mouse is never taken back for a gesture: its line was drawn on purpose and is kept, up to where it got.
    if (e.pointerId === drawingId) endDrawing(e.pointerType === "mouse");
    movers.delete(e.pointerId);
    pinchDistance = spread();
  };
  /**
   * The element stopped hearing from a pointer without a pointerup or a pointercancel: its capture went (the element
   * left the page, the browser moved the capture), or the tab was hidden mid-stroke. A line in progress ends where it got
   * and is kept, whatever drew it: it was drawn on purpose and shown as it was drawn, and undo takes it back. Dropping it
   * would lose ink the person saw appear; pointercancel, the browser's word that it took the pointer for something else
   * (a palm, a system gesture), still drops a finger's or a pen's line.
   */
  const interrupt = (pointerId: number, timeStamp: number) => {
    policy.up({ pointerId, timeStamp });
    if (pointerId === drawingId) endDrawing(true);
    if (movers.delete(pointerId)) pinchDistance = spread();
  };
  const onLostCapture = (e: PointerEvent) => {
    // Late news of an earlier capture (a mouse has one id for every press) is not about the line being drawn now.
    if (e.target !== element || element.hasPointerCapture(e.pointerId)) return;
    interrupt(e.pointerId, e.timeStamp);
  };
  // A hidden tab hears no pointerup: the line ends now rather than staying half drawn, and a scroll or pinch stops.
  const stopWatching = whenHidden(element.ownerDocument ?? (typeof document === "undefined" ? null : document), () => {
    const now = performance.now();
    if (drawingId !== null) interrupt(drawingId, now);
    for (const id of [...movers.keys()]) interrupt(id, now);
    stopInertia();
  });

  const onLeave = (e: PointerEvent) => {
    if (e.pointerType !== "touch" && e.pointerId !== drawingId) handlers.hoverEnd?.();
  };

  const onWheel = (e: WheelEvent) => {
    // Ctrl + wheel, and a trackpad's pinch (which browsers send as Ctrl + wheel): zoom the surface, not the page.
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    handlers.zoom(Math.exp(-delta * 0.0025), e.clientX, e.clientY);
  };

  element.addEventListener("pointerdown", onDown);
  element.addEventListener("pointermove", onMove);
  element.addEventListener("pointerup", onUp);
  element.addEventListener("pointercancel", onCancel);
  element.addEventListener("lostpointercapture", onLostCapture);
  element.addEventListener("pointerleave", onLeave);
  element.addEventListener("wheel", onWheel, { passive: false });

  return {
    policy,
    cancelStroke,
    detach() {
      cancelStroke();
      for (const id of movers.keys()) {
        policy.cancel(id);
        release(id);
      }
      movers.clear();
      stopInertia();
      element.removeEventListener("pointerdown", onDown);
      element.removeEventListener("pointermove", onMove);
      element.removeEventListener("pointerup", onUp);
      element.removeEventListener("pointercancel", onCancel);
      element.removeEventListener("lostpointercapture", onLostCapture);
      element.removeEventListener("pointerleave", onLeave);
      element.removeEventListener("wheel", onWheel);
      stopWatching();
    },
  };
}
