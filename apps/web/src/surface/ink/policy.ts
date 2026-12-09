/**
 * Which pointer draws, which scrolls, and which is a palm: the touch policy of every ink surface, as a small state
 * machine with no DOM, tested with synthetic pointer sequences (test/surface.test.ts).
 *
 * - A mouse draws with its main button; the middle button pans.
 * - A pen always draws (its eraser end or button erases). Its first contact tells us this device has a pen: from then
 *   on fingers scroll and zoom instead of drawing, unless the person asked to draw with a finger.
 * - While a pen touches, and for a moment after it lifts, touches are ignored: they are the hand resting on the screen.
 * - Before any pen (a phone, a laptop's touch screen), one finger draws. A second finger turns what the first one
 *   was drawing into a pinch: that tentative ink is cancelled, never committed.
 */

export type PointerKind = "mouse" | "pen" | "touch";

export interface PolicyPointer {
  pointerId: number;
  pointerType: string;
  /** The button that changed (Pointer Events: 0 main, 1 middle, 2 secondary, 5 pen eraser). */
  button: number;
  /** Buttons held (32: pen eraser). */
  buttons: number;
  /** Contact size in CSS pixels, when the device reports it. */
  width?: number;
  height?: number;
  /** Event time in milliseconds. */
  timeStamp: number;
}

/** "auto": a finger draws until a pen has been used here. */
export type FingerDrawing = "auto" | "on" | "off";

export type PolicyAction =
  /** Draw (or erase, with the eraser tool) with this pointer. */
  | { kind: "draw"; eraser: boolean }
  /** Scroll with this pointer (one finger, a middle button). */
  | { kind: "pan" }
  /** Two fingers: scroll and zoom together. `cancel` is a pointer whose tentative ink must be dropped. */
  | { kind: "pinch"; cancel?: number }
  | { kind: "ignore" };

/** After a pen lifts, touches are taken as the hand for this long. */
export const PALM_GRACE_MS = 400;
/** A contact larger than this (CSS pixels across) is a palm, once a pen has been seen. */
export const PALM_SIZE = 40;

interface Active {
  kind: PointerKind;
  action: PolicyAction["kind"];
}

export class InputPolicy {
  fingerDrawing: FingerDrawing;
  /** Whether a pen has touched this surface: fingers then scroll. */
  penSeen: boolean;
  private active = new Map<number, Active>();
  private penUpAt = -Infinity;

  constructor(options: { fingerDrawing?: FingerDrawing; penSeen?: boolean } = {}) {
    this.fingerDrawing = options.fingerDrawing ?? "auto";
    this.penSeen = options.penSeen ?? false;
  }

  /** Whether one finger draws now. */
  get fingersDraw() {
    return this.fingerDrawing === "on" || (this.fingerDrawing === "auto" && !this.penSeen);
  }

  /** The pointer drawing now, if any. */
  get drawing(): number | null {
    for (const [id, a] of this.active) if (a.action === "draw") return id;
    return null;
  }

  down(p: PolicyPointer): PolicyAction {
    const kind = (p.pointerType === "pen" || p.pointerType === "touch" ? p.pointerType : "mouse") as PointerKind;
    const action = this.decide(kind, p);
    // Both fingers of a pinch pinch, whatever the first one was doing.
    if (action.kind === "pinch") for (const [id, a] of this.active) if (a.kind === "touch") this.active.set(id, { kind: "touch", action: "pinch" });
    if (action.kind !== "ignore") this.active.set(p.pointerId, { kind, action: action.kind });
    return action;
  }

  up(p: Pick<PolicyPointer, "pointerId" | "timeStamp">) {
    const a = this.active.get(p.pointerId);
    if (a?.kind === "pen") this.penUpAt = p.timeStamp;
    this.active.delete(p.pointerId);
  }

  /** A pointer the browser took back (pointercancel), or the surface stopped following. */
  cancel(pointerId: number) {
    this.active.delete(pointerId);
  }

  /** What a pointer is doing now (null when it is not followed). */
  actionOf(pointerId: number): PolicyAction["kind"] | null {
    return this.active.get(pointerId)?.action ?? null;
  }

  private decide(kind: PointerKind, p: PolicyPointer): PolicyAction {
    if (kind === "mouse") {
      if (this.active.size) return { kind: "ignore" };
      if (p.button === 0) return { kind: "draw", eraser: false };
      if (p.button === 1) return { kind: "pan" };
      return { kind: "ignore" };
    }
    if (kind === "pen") {
      if ([...this.active.values()].some((a) => a.kind === "pen")) return { kind: "ignore" };
      if (p.button === 2 && !(p.buttons & 1)) return { kind: "ignore" };
      this.penSeen = true;
      // Take over the surface from any lower-priority active pointers.
      this.active.clear();
      return { kind: "draw", eraser: p.button === 5 || (p.buttons & 32) !== 0 };
    }
    // Touch.
    if ([...this.active.values()].some((a) => a.kind !== "touch")) return { kind: "ignore" };
    if (this.penSeen && p.timeStamp - this.penUpAt < PALM_GRACE_MS) return { kind: "ignore" };
    if (this.penSeen && Math.max(p.width ?? 0, p.height ?? 0) > PALM_SIZE) return { kind: "ignore" };
    const touches = [...this.active].filter(([, a]) => a.kind === "touch");
    if (touches.length >= 2) return { kind: "ignore" };
    if (touches.length === 1) {
      const [otherId, other] = touches[0]!;
      return other.action === "draw" ? { kind: "pinch", cancel: otherId } : { kind: "pinch" };
    }
    return this.fingersDraw ? { kind: "draw", eraser: false } : { kind: "pan" };
  }
}
