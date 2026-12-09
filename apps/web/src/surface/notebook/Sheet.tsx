import { memo, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { t } from "@nibloft/shared";
import { InkLayer, LiveInkLayer, type LayerRenderInfo } from "../ink/layer";
import { useScope, useScopeItems, type SurfaceStore } from "../store";
import type { Bounds, SurfaceScope } from "../types";
import { contains, SHEET_HEADER, sheetBitmapScale, sheetHeight, sheetRegion, type SheetBox } from "./layout";
import { drawPaper, paperColors } from "./paper";
import { SheetMenu, type SheetActions } from "./SheetMenu";

/** What the notebook needs of a sheet that holds canvases: where it is, and its two layers. */
export interface SheetHandle {
  id: string;
  paper: HTMLDivElement;
  layer: InkLayer;
  live: LiveInkLayer;
  /** The part of the sheet the canvases cover (ink units), and their pixels per unit. */
  region: Bounds;
  pixelsPerUnit: number;
}

interface SheetProps {
  scope: SurfaceScope;
  index: number;
  count: number;
  box: SheetBox;
  /** Near the viewport: holds canvases. */
  near: boolean;
  /** The visible part of the sheet in ink units (null when it is off screen). */
  visible: Bounds | null;
  /** Display scale (CSS pixels per unit) and the scale the bitmap is drawn at (it lags while a zoom gesture goes on). */
  scale: number;
  renderScale: number;
  dark: boolean;
  store: SurfaceStore;
  register: (id: string, handle: SheetHandle | null) => void;
  onRender?: (id: string, info: LayerRenderInfo) => void;
  /** The sheet operations, or null where the sheet cannot be changed (the menu is made here, so that memo holds). */
  actions: SheetActions | null;
  current: boolean;
}

const dpr = () => Math.min(3, Math.max(1, window.devicePixelRatio || 1));

function watchDpr(notify: () => void) {
  let resolution = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  const changed = () => {
    resolution.removeEventListener("change", changed);
    resolution = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    resolution.addEventListener("change", changed);
    notify();
  };
  resolution.addEventListener("change", changed);
  return () => resolution.removeEventListener("change", changed);
}

/**
 * One sheet in the column: its header (number and menu) and its paper. Far from the viewport it is an empty box of
 * the right size; near it, it holds its canvases, which it gives back when it leaves.
 */
export const Sheet = memo(function Sheet(props: SheetProps) {
  const { scope, index, count, box, near, dark, actions, current } = props;
  const colors = paperColors(dark);
  // The sheet list leaves out item counters (see sameSheets), so the count comes from the store.
  const itemCount = useScope(props.store, scope.id)?.itemCount ?? scope.itemCount;
  const { store } = props;
  useEffect(() => {
    if (near) store.loadScope(scope.id);
  }, [near, store, scope.id]);
  const label =
    itemCount > 0
      ? t("notebook.sheetLabel", { index: index + 1, total: count, count: itemCount })
      : t("notebook.sheetLabelEmpty", { index: index + 1, total: count });
  return (
    <>
      <div
        className="absolute flex items-end justify-between gap-2 pb-1 text-xs text-neutral-400 select-none dark:text-neutral-500 print:hidden"
        style={{ top: box.top - SHEET_HEADER, left: box.left, width: box.width, height: SHEET_HEADER }}
      >
        <span className={current ? "font-medium text-neutral-600 dark:text-neutral-300" : ""} aria-hidden>
          {index + 1}
        </span>
        {actions && <SheetMenu sheet={scope} index={index} count={count} actions={actions} />}
      </div>
      <div
        role="img"
        aria-label={label}
        data-sheet-id={scope.id}
        data-sheet-index={index}
        className={`absolute overflow-hidden rounded-[3px] shadow-[0_1px_3px_rgba(0,0,0,0.12),0_0_0_1px_rgba(0,0,0,0.04)] dark:shadow-[0_1px_3px_rgba(0,0,0,0.5),0_0_0_1px_rgba(255,255,255,0.06)] ${actions ? "select-none [-webkit-touch-callout:none]" : ""}`}
        onContextMenu={actions ? (e) => e.preventDefault() : undefined}
        style={{ top: box.top, left: box.left, width: box.width, height: box.height, background: colors.background }}
      >
        {near && props.visible && <SheetCanvases {...props} visible={props.visible} />}
      </div>
    </>
  );
});

function SheetCanvases({ scope, visible, renderScale, scale, dark, store, register, onRender }: SheetProps & { visible: Bounds }) {
  const items = useScopeItems(store, scope.id);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const liveRef = useRef<HTMLCanvasElement>(null);
  const layers = useRef<{ layer: InkLayer; live: LiveInkLayer } | null>(null);
  const height = sheetHeight(scope);
  // What the paper is drawn from, read by the layer at each drawing.
  const paperState = useRef({ paper: scope.paper, height, dark });
  paperState.current = { paper: scope.paper, height, dark };
  const onRenderRef = useRef(onRender);
  onRenderRef.current = onRender;

  const targetScale = renderScale * useSyncExternalStore(watchDpr, dpr);
  // The region only moves when the visible part leaves it, so that scrolling a zoomed sheet redraws rarely.
  const regionRef = useRef<{ region: Bounds; ppu: number; height: number } | null>(null);
  const region = useMemo(() => {
    const previous = regionRef.current;
    if (previous && previous.ppu === targetScale && previous.height === height && contains(previous.region, visible)) return previous.region;
    const next = sheetRegion(height, targetScale, visible);
    regionRef.current = { region: next, ppu: targetScale, height };
    return next;
  }, [height, targetScale, visible]);
  const pixelsPerUnit = sheetBitmapScale(region, targetScale);

  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    const liveCanvas = liveRef.current!;
    const layer = new InkLayer(canvas, {
      dark: paperState.current.dark,
      background: (ctx, r, camera) => drawPaper(ctx, paperState.current.paper, paperState.current.height, r, camera, paperState.current.dark),
      onRender: (info) => onRenderRef.current?.(scope.id, info),
    });
    const live = new LiveInkLayer(liveCanvas);
    layers.current = { layer, live };
    return () => {
      layer.release();
      live.release();
      layers.current = null;
      register(scope.id, null);
    };
  }, [scope.id, register]);

  useLayoutEffect(() => {
    const l = layers.current!;
    l.layer.setViewport(region, pixelsPerUnit);
    if (l.live.canvas.width) l.live.setViewport(region, pixelsPerUnit);
    register(scope.id, { id: scope.id, paper: canvasRef.current!.parentElement as HTMLDivElement, layer: l.layer, live: l.live, region, pixelsPerUnit });
  }, [region, pixelsPerUnit, register, scope.id]);

  useLayoutEffect(() => layers.current!.layer.setItems(items), [items]);
  useLayoutEffect(() => layers.current!.layer.setDark(dark), [dark]);
  useLayoutEffect(() => layers.current!.layer.invalidate(), [scope.paper, height]);

  const style = {
    left: region[0] * scale,
    top: region[1] * scale,
    width: (region[2] - region[0]) * scale,
    height: (region[3] - region[1]) * scale,
  };
  return (
    <>
      <canvas ref={canvasRef} className="pointer-events-none absolute" style={style} aria-hidden />
      {/* The stroke being drawn; its bitmap is only allocated while a stroke is drawn on this sheet. */}
      <canvas ref={liveRef} width={0} height={0} className="pointer-events-none absolute" style={style} aria-hidden />
    </>
  );
}
