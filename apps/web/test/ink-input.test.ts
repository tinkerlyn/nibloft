import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachInkInput, type InkInputHandlers, type RawSample } from "../src/surface/ink/input";
import { InputPolicy } from "../src/surface/ink/policy";
import { whenHidden } from "../src/lib/hidden";

/** Just enough of a document for the input: whether it is hidden, and its listeners. */
class FakeDocument {
  visibilityState: DocumentVisibilityState = "visible";
  listeners = new Map<string, (() => void)[]>();
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((l) => l !== listener),
    );
  }
  hide() {
    this.visibilityState = "hidden";
    for (const listener of this.listeners.get("visibilitychange") ?? []) listener();
  }
}

/** Just enough of an element for the input: its listeners and pointer capture. */
class FakeElement {
  listeners = new Map<string, ((e: unknown) => void)[]>();
  captured = new Set<number>();
  ownerDocument = new FakeDocument();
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
  const samples: RawSample[] = [];
  const handlers: InkInputHandlers = {
    start: () => (calls.push("start"), true),
    move: (batch) => void samples.push(...batch),
    end: () => calls.push("end"),
    cancel: () => calls.push("cancel"),
    pan: () => {},
    zoom: () => {},
  };
  const input = attachInkInput(element as unknown as HTMLElement, new InputPolicy(), handlers);
  return { element, calls, samples, input };
}

describe("ink input", () => {
  let frames: Set<number>;
  beforeEach(() => {
    frames = new Set();
    let next = 0;
    vi.stubGlobal("requestAnimationFrame", () => (frames.add(++next), next));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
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

  it("keeps a pen's or finger's line whose capture goes without a pointerup, up to where it got", () => {
    for (const pointerType of ["pen", "touch"]) {
      const { element, calls, samples } = setup();
      element.fire("pointerdown", { pointerType, pointerId: 3, pressure: 0.4 });
      element.fire("pointermove", { pointerType, pointerId: 3, clientX: 40, pressure: 0.5 });
      element.captured.clear();
      element.fire("lostpointercapture", { pointerType, pointerId: 3 });
      expect(calls).toEqual(["start", "end"]);
      expect(samples.map((s) => s.clientX)).toEqual([40]);
      expect(frames.size).toBe(0);
      // The pointerup that may still come ends nothing more.
      element.fire("pointerup", { pointerType, pointerId: 3 });
      expect(calls).toEqual(["start", "end"]);
    }
  });

  it("ends a line when the tab is hidden mid-stroke, with no frame request left, and stops listening when detached", () => {
    const { element, calls, samples, input } = setup();
    element.fire("pointerdown", { pointerType: "pen", pointerId: 5, pressure: 0.4 });
    element.fire("pointermove", { pointerType: "pen", pointerId: 5, clientX: 30, pressure: 0.5 });
    expect(frames.size).toBe(1);
    element.ownerDocument.hide();
    expect(calls).toEqual(["start", "end"]);
    expect(samples.map((s) => s.clientX)).toEqual([30]);
    expect(frames.size).toBe(0);
    element.fire("pointerup", { pointerType: "pen", pointerId: 5 });
    expect(calls).toEqual(["start", "end"]);
    // A new line draws as usual afterwards.
    element.ownerDocument.visibilityState = "visible";
    element.fire("pointerdown", { pointerType: "pen", pointerId: 6, pressure: 0.4 });
    element.fire("pointerup", { pointerType: "pen", pointerId: 6, pressure: 0 });
    expect(calls).toEqual(["start", "end", "start", "end"]);
    input.detach();
    expect(element.ownerDocument.listeners.get("visibilitychange")).toEqual([]);
    expect([...element.listeners.values()].every((l) => l.length === 0)).toBe(true);
  });

  it("ends a line where the pen lifted, with the pressure it had (a pen's pointerup reports none)", () => {
    const { element, samples } = setup();
    element.fire("pointerdown", { pointerType: "pen", pointerId: 2, pressure: 0.3 });
    element.fire("pointermove", { pointerType: "pen", pointerId: 2, clientX: 20, pressure: 0.6 });
    // A flick: the pen lifts 60 pixels further on before the next frame.
    element.fire("pointerup", { pointerType: "pen", pointerId: 2, clientX: 80, pressure: 0 });
    expect(samples.map((s) => [s.clientX, s.pressure])).toEqual([
      [20, 0.6],
      [80, 0.6],
    ]);
  });

  it("hears of the document being hidden, and only that, until it stops listening", () => {
    const doc = new FakeDocument();
    let calls = 0;
    const stop = whenHidden(doc as unknown as Document, () => calls++);
    for (const listener of doc.listeners.get("visibilitychange") ?? []) listener();
    expect(calls).toBe(0);
    doc.hide();
    expect(calls).toBe(1);
    stop();
    expect(doc.listeners.get("visibilitychange")).toEqual([]);
    doc.hide();
    expect(calls).toBe(1);
    expect(whenHidden(null, () => calls++)).toBeTypeOf("function");
  });

  it("still drops a finger's line when the browser takes the finger back", () => {
    const { element, calls } = setup();
    element.fire("pointerdown", { pointerType: "touch", pointerId: 7 });
    element.fire("pointercancel", { pointerType: "touch", pointerId: 7 });
    expect(calls).toEqual(["start", "cancel"]);
  });
});
