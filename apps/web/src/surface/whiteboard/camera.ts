import type { Bounds } from "../types";

/**
 * Where a board is looked at from: the ink coordinates of the viewport's top-left corner and the zoom, in CSS pixels
 * per ink unit (1 is 100 %: an ink unit is a CSS pixel). Pure, tested in test/whiteboard.test.ts. The camera is this
 * device's own: it is remembered per page in the browser and never synchronised.
 */
export interface Camera {
  x: number;
  y: number;
  z: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8;
const STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
/** "Zoom to fit" never enlarges a small drawing beyond this, so that one sticky note doesn't fill the screen. */
export const FIT_MAX = 1;
/** Screen pixels left around the content by "zoom to fit". */
export const FIT_PADDING = 48;

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** The next zoom step in a direction, for the − and + buttons and keys. */
export function zoomStep(z: number, direction: 1 | -1): number {
  if (direction > 0) return STEPS.find((s) => s > z * 1.01) ?? MAX_ZOOM;
  return [...STEPS].reverse().find((s) => s < z * 0.99) ?? MIN_ZOOM;
}

export const toWorld = (camera: Camera, sx: number, sy: number): [number, number] => [camera.x + sx / camera.z, camera.y + sy / camera.z];
export const toScreen = (camera: Camera, wx: number, wy: number): [number, number] => [(wx - camera.x) * camera.z, (wy - camera.y) * camera.z];

/** The ink rectangle a viewport of this size shows. */
export const visibleBounds = (camera: Camera, width: number, height: number): Bounds => [
  camera.x,
  camera.y,
  camera.x + width / camera.z,
  camera.y + height / camera.z,
];

/** The zoom changed to `z` with the ink under the screen point (sx, sy) staying under it. */
export function zoomAround(camera: Camera, z: number, sx: number, sy: number): Camera {
  const next = clampZoom(z);
  const [wx, wy] = toWorld(camera, sx, sy);
  return { x: wx - sx / next, y: wy - sy / next, z: next };
}

/** A camera showing `bounds` whole, centred, with a margin; null bounds (an empty board) centre the origin at 100 %. */
export function fitCamera(bounds: Bounds | null, width: number, height: number, maxZoom = FIT_MAX): Camera {
  if (!bounds || width <= 0 || height <= 0) return { x: -width / 2, y: -height / 2, z: 1 };
  const w = Math.max(1, bounds[2] - bounds[0]);
  const h = Math.max(1, bounds[3] - bounds[1]);
  const pad = Math.min(FIT_PADDING, width / 6, height / 6);
  const z = clampZoom(Math.min(maxZoom, (width - 2 * pad) / w, (height - 2 * pad) / h));
  return centredAt((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2, z, width, height);
}

export const centredAt = (cx: number, cy: number, z: number, width: number, height: number): Camera => ({
  x: cx - width / 2 / z,
  y: cy - height / 2 / z,
  z,
});

// ---- Remembered per page, on this device ----

const KEY = "nibloft-board-camera";
const KEEP = 50;

/** Kept as the ink point at the viewport's centre and the zoom, so that a different window size opens on the same spot. */
interface SavedCamera {
  cx: number;
  cy: number;
  z: number;
  at: number;
}

function readAll(): Record<string, SavedCamera> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "null") as unknown;
    return value && typeof value === "object" ? (value as Record<string, SavedCamera>) : {};
  } catch {
    return {};
  }
}

export function readCamera(pageId: string, width: number, height: number): Camera | null {
  const saved = readAll()[pageId];
  if (!saved || ![saved.cx, saved.cy, saved.z].every(Number.isFinite)) return null;
  return centredAt(saved.cx, saved.cy, clampZoom(saved.z), width, height);
}

export function saveCamera(pageId: string, camera: Camera, width: number, height: number) {
  try {
    const all = readAll();
    all[pageId] = { cx: camera.x + width / 2 / camera.z, cy: camera.y + height / 2 / camera.z, z: camera.z, at: Date.now() };
    // Only the most recent boards are remembered.
    const kept = Object.entries(all)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, KEEP);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage blocked: the board opens fitted next time.
  }
}

/** A value that overlays follow without re-rendering the surface (the camera, a drag's outline). */
export class Signal<T> {
  private value: T;
  private listeners = new Set<() => void>();

  constructor(initial: T) {
    this.value = initial;
  }

  get = () => this.value;

  set(next: T) {
    if (Object.is(next, this.value)) return;
    this.value = next;
    for (const l of [...this.listeners]) l();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
}

/** The camera, refusing values that aren't finite and changes that change nothing. */
export class CameraStore extends Signal<Camera> {
  override set(next: Camera) {
    const current = this.get();
    if (next.x === current.x && next.y === current.y && next.z === current.z) return;
    if (![next.x, next.y, next.z].every(Number.isFinite)) return;
    super.set(next);
  }
}
