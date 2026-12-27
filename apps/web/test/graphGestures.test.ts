import { afterEach, expect, it, vi } from "vitest";
import { graphCanvasRef } from "../src/pages/GraphPage";

vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }) }));

// Run the actual canvas handlers and D3 layout synchronously, before the first simulation tick.
let detach: (() => void) | undefined;
afterEach(() => {
  detach?.();
  vi.unstubAllGlobals();
});

function graph() {
  const rect = { left: 40, top: 60, width: 320, height: 400 };
  const transform = { x: 0, y: 0, k: 1 };
  const ctx = {
    translate(x: number, y: number) {
      transform.x = rect.left + x;
      transform.y = rect.top + y;
    },
    scale(k: number) {
      transform.k = k;
    },
    setTransform() {},
    clearRect() {},
    beginPath() {},
    arc() {},
    fill() {},
    fillText() {},
  };
  const canvas = Object.assign(new EventTarget(), {
    style: { cursor: "" },
    width: 0,
    height: 0,
    getContext: () => ctx,
    getBoundingClientRect: () => rect,
    parentElement: { getBoundingClientRect: () => rect },
    setPointerCapture: vi.fn(),
    hasPointerCapture: () => false,
  });
  let resize!: () => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("window", { devicePixelRatio: 2, matchMedia: () => ({ matches: true }) });
  vi.stubGlobal("document", { documentElement: { classList: { contains: () => false } } });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const navigate = vi.fn();
  const node = { id: "page", title: "Page", kind: "document", degree: 0, icon: null, x: 0, y: 0, fx: null, fy: null };
  detach = graphCanvasRef([node], [], navigate)(canvas as unknown as HTMLCanvasElement)!;
  const fire = (type: string, init = {}) => {
    const event = Object.assign(new Event(type, { cancelable: true }), init);
    canvas.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const pointer = (type: string, pointerId: number, clientX: number, clientY: number, pointerType = "touch", button = 0) =>
    fire(type, { pointerId, clientX, clientY, pointerType, button });
  return { canvas, rect, transform, node, navigate, fire, pointer, resize };
}

it("pans, pinches around a moving midpoint, then continues panning with the remaining finger", () => {
  const { pointer, transform, node, navigate, canvas } = graph();
  pointer("pointerdown", 1, 120, 100);
  pointer("pointermove", 1, 140, 90);
  pointer("pointerup", 1, 140, 90);
  expect(transform).toEqual({ x: 220, y: 250, k: 1 });

  pointer("pointerdown", 2, 220, 250);
  expect(node.fx).toBe(0);
  pointer("pointerdown", 3, 300, 310);
  expect(node.fx).toBeNull();
  expect(canvas.setPointerCapture).toHaveBeenCalledWith(3);
  pointer("pointermove", 2, 200, 270);
  pointer("pointermove", 3, 360, 390);
  // The graph point (40, 30) moved from (260, 280) to (280, 330).
  expect(transform).toEqual({ x: 200, y: 270, k: 2 });
  pointer("pointerup", 2, 200, 270);
  pointer("pointermove", 3, 371, 386);
  pointer("pointerup", 3, 371, 386);
  expect(transform).toEqual({ x: 211, y: 266, k: 2 });
  expect(navigate).not.toHaveBeenCalled();
  pointer("pointerdown", 4, 211, 266);
  pointer("pointermove", 4, 213, 267);
  pointer("pointerup", 4, 213, 267);
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/page/page");
});

it("never opens the first finger’s node after a second finger touches and lifts without moving", () => {
  const { pointer, navigate } = graph();
  pointer("pointerdown", 1, 200, 260);
  pointer("pointerdown", 2, 250, 210);
  pointer("pointerup", 2, 250, 210);
  pointer("pointerup", 1, 200, 260);
  expect(navigate).not.toHaveBeenCalled();
});

it("rebases a replacement pair, ignores stray events and clamps zoom at the moving midpoint", () => {
  const { pointer, transform, navigate } = graph();
  pointer("pointerdown", 1, 200, 260);
  pointer("pointerdown", 2, 240, 260);
  pointer("pointermove", 2, 280, 260);
  pointer("pointerdown", 3, 300, 260);
  pointer("pointercancel", 1, 200, 260);
  pointer("pointermove", 1, 100, 100);
  pointer("pointerup", 1, 100, 100);
  pointer("pointermove", 3, 300, 260);
  expect(transform).toEqual({ x: 200, y: 260, k: 2 });
  pointer("pointermove", 3, 340, 260);
  expect(transform).toEqual({ x: 130, y: 260, k: 4 });
  pointer("pointermove", 3, 280, 260);
  expect(transform).toEqual({ x: 271, y: 260, k: 0.2 });
  pointer("pointercancel", 3, 280, 260);
  pointer("pointermove", 2, 290, 255);
  expect(transform).toEqual({ x: 281, y: 255, k: 0.2 });
  pointer("pointerup", 2, 290, 255);
  expect(navigate).not.toHaveBeenCalled();
});

it.each(["pointercancel", "lostpointercapture"])("releases a node on %s without opening or leaving it stuck", (end) => {
  const { pointer, node, navigate, transform } = graph();
  pointer("pointerdown", 1, 200, 260);
  pointer(end, 1, 200, 260);
  pointer("pointerup", 1, 200, 260);
  expect(node.fx).toBeNull();
  pointer("pointerdown", 2, 200, 260);
  pointer("pointermove", 2, 220, 275);
  expect([node.fx, node.fy]).toEqual([20, 15]);
  pointer("pointermove", 2, 200, 260);
  pointer("pointerup", 2, 200, 260);
  expect(navigate).not.toHaveBeenCalled();
  expect(transform).toEqual({ x: 200, y: 260, k: 1 });
});

it("uses the resized canvas in CSS pixels and preserves mouse hover, click, drag and wheel zoom", () => {
  const { canvas, rect, resize, pointer, fire, transform, navigate } = graph();
  Object.assign(rect, { width: 480, height: 300, top: 90 });
  resize();
  expect([canvas.width, canvas.height]).toEqual([960, 600]);
  expect(canvas.style).toMatchObject({ width: "480px", height: "300px" });
  pointer("pointermove", 1, 280, 240, "mouse");
  expect(canvas.style.cursor).toBe("pointer");
  pointer("pointerdown", 1, 280, 240, "mouse", 2);
  pointer("pointerup", 1, 280, 240, "mouse", 2);
  pointer("pointerdown", 1, 280, 240, "mouse");
  pointer("pointerup", 1, 280, 240, "mouse");
  expect(navigate).toHaveBeenCalledExactlyOnceWith("/page/page");
  pointer("pointerdown", 1, 100, 110, "mouse");
  pointer("pointermove", 1, 120, 140, "mouse");
  pointer("pointerup", 1, 120, 140, "mouse");
  expect(transform).toEqual({ x: 300, y: 270, k: 1 });
  expect(fire("wheel", { clientX: 350, clientY: 250, deltaY: -Math.log(2) / 0.0015 })).toBe(true);
  expect(transform).toEqual({ x: 250, y: 290, k: 2 });
});

it("cancels canvas scrolling and browser pinch without swallowing a single touchstart, and removes handlers on detach", () => {
  const { fire, pointer, node, navigate } = graph();
  expect(fire("touchstart", { touches: [{}] })).toBe(false);
  expect(fire("touchstart", { touches: [{}, {}] })).toBe(true);
  expect(fire("touchmove", { touches: [{}] })).toBe(true);
  expect(fire("gesturestart")).toBe(true);
  expect(fire("gesturechange")).toBe(true);
  pointer("pointerdown", 1, 200, 260);
  detach!();
  detach = undefined;
  expect(node.fx).toBeNull();
  pointer("pointerup", 1, 200, 260);
  expect(navigate).not.toHaveBeenCalled();
  expect(fire("touchmove", { touches: [{}] })).toBe(false);
  expect(fire("gesturestart")).toBe(false);
  expect(fire("wheel")).toBe(false);
});
