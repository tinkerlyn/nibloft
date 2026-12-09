import { useSyncExternalStore } from "react";
import type { Affine, Bounds, Point } from "../types";
import type { CameraStore, Signal } from "./camera";
import { applyPoint, handlePoint, type Handle } from "./geometry";

/** What the overlay shows, in ink units: the selection's outlines and handles, and a marquee being drawn. */
export interface OverlayState {
  /** The outline of each selected item (several items: one each, thin). */
  boxes: readonly Bounds[];
  /** The box with the handles, or null. */
  frame: Bounds | null;
  handles: readonly Handle[];
  /** A single line or arrow: its two ends instead of a box. */
  ends: readonly [Point, Point] | null;
  /** A move or a resize in progress, applied to everything above. */
  transform: Affine | null;
  marquee: Bounds | null;
}

export const EMPTY_OVERLAY: OverlayState = { boxes: [], frame: null, handles: [], ends: null, transform: null, marquee: null };

/** Handle size in CSS pixels; the hit area is larger (see WhiteboardSurface). */
export const HANDLE = 8;

/** The selection and the marquee, drawn in screen space over the board so that handles keep their size at any zoom. */
export function SelectionOverlay({ camera, state }: { camera: CameraStore; state: Signal<OverlayState> }) {
  const cam = useSyncExternalStore(camera.subscribe, camera.get);
  const s = useSyncExternalStore(state.subscribe, state.get);
  const map = (x: number, y: number): Point => {
    const [wx, wy] = s.transform ? applyPoint(s.transform, x, y) : [x, y];
    return [(wx - cam.x) * cam.z, (wy - cam.y) * cam.z];
  };
  const rect = (b: Bounds) => {
    const [x0, y0] = map(b[0], b[1]);
    const [x1, y1] = map(b[2], b[3]);
    return { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
  };
  if (!s.boxes.length && !s.marquee && !s.ends) return null;
  const marquee = s.marquee && rect(s.marquee);
  const frame = s.frame && rect(s.frame);
  return (
    <svg
      className="pointer-events-none absolute inset-0 h-full w-full overflow-visible text-blue-500 dark:text-blue-400 print:hidden"
      aria-hidden
      data-whiteboard-overlay
    >
      {s.boxes.length > 1 &&
        s.boxes.map((b, i) => {
          const r = rect(b);
          return <rect key={i} {...r} fill="none" stroke="currentColor" strokeOpacity={0.5} strokeWidth={1} />;
        })}
      {frame && <rect {...frame} fill="none" stroke="currentColor" strokeWidth={1.5} />}
      {frame &&
        s.frame &&
        s.handles.map((h) => {
          const [hx, hy] = handlePoint(s.frame!, h);
          const [x, y] = map(hx, hy);
          return (
            <rect
              key={h}
              x={x - HANDLE / 2}
              y={y - HANDLE / 2}
              width={HANDLE}
              height={HANDLE}
              rx={1.5}
              className="fill-white dark:fill-neutral-900"
              stroke="currentColor"
              strokeWidth={1.5}
            />
          );
        })}
      {s.ends && (
        <>
          <line
            x1={map(...s.ends[0])[0]}
            y1={map(...s.ends[0])[1]}
            x2={map(...s.ends[1])[0]}
            y2={map(...s.ends[1])[1]}
            stroke="currentColor"
            strokeOpacity={0.35}
            strokeWidth={6}
            strokeLinecap="round"
          />
          {s.ends.map((p, i) => {
            const [x, y] = map(p[0], p[1]);
            return <circle key={i} cx={x} cy={y} r={HANDLE / 2 + 1} className="fill-white dark:fill-neutral-900" stroke="currentColor" strokeWidth={1.5} />;
          })}
        </>
      )}
      {marquee && <rect {...marquee} fill="currentColor" fillOpacity={0.08} stroke="currentColor" strokeWidth={1} />}
    </svg>
  );
}
