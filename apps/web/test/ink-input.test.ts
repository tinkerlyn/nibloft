import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachInkInput, type InkInputHandlers } from "../src/surface/ink/input";
import { InputPolicy } from "../src/surface/ink/policy";

/** Just enough of an element for the input: its listeners and pointer capture. */
class FakeElement {
  listeners = new Map<string, ((e: unknown) => void)[]>();
  captured = new Set<number>();
  addEventListener(type: string, listener: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: (e: unknown) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((l) => l !== listener),
    );
  }
  setPointerCapture(id: number) {
    this.captured.add(id);
  }
  releasePointerCapture(id: number) {
    this.captured.delete(id);
  }
  hasPointerCapture(id: number) {
    return this.captured.has(id);
  }
  closest() {
    return null;
  }
  fire(type: string, init: Partial<PointerEvent> = {}) {
    const event = {
      type,
      target: this,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      clientX: 10,
      clientY: 10,
      timeStamp: performance.now(),
      preventDefault() {},
      getCoalescedEvents: () => [],
      ...init,
    };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function setup() {
  const element = new FakeElement();
  const calls: string[] = [];
  const handlers: InkInputHandlers = {
    start: () => (calls.push("start"), true),
    move: () => {},
    end: () => calls.push("end"),
    cancel: () => calls.push("cancel"),
    pan: () => {},
    zoom: () => {},
  };
  const input = attachInkInput(element as unknown as HTMLElement, new InputPolicy(), handlers);
  return { element, calls, input };
}

describe("ink input", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps a mouse line when the capture of the press before it is reported late", () => {
    const { element, calls } = setup();
    element.fire("pointerdown");
    element.fire("pointerup");
    element.captured.clear();
    // The next press, then the earlier press's lost capture (a mouse has one pointer id).
    element.fire("pointerdown");
    element.fire("lostpointercapture");
    element.fire("pointerup");
    expect(calls).toEqual(["start", "end", "start", "end"]);
  });

  it("keeps a mouse line whose capture or pointer is taken away", () => {
    const { element, calls } = setup();
    element.fire("pointerdown");
    element.captured.clear();
    element.fire("lostpointercapture");
    element.fire("pointerdown");
    element.fire("pointercancel");
    expect(calls).toEqual(["start", "end", "start", "end"]);
  });

  it("still drops a finger's line when the browser takes the finger back", () => {
    const { element, calls } = setup();
    element.fire("pointerdown", { pointerType: "touch", pointerId: 7 });
    element.fire("pointercancel", { pointerType: "touch", pointerId: 7 });
    expect(calls).toEqual(["start", "cancel"]);
  });
});
