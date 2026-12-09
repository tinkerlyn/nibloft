import { memo, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import { t } from "@nibloft/shared";
import { inkCache } from "../ink/cache";
import { renderItems } from "../ink/render";
import { useScopeItems, type SurfaceStore } from "../store";
import type { SurfaceItem, SurfaceScope } from "../types";
import { sheetHeight } from "./layout";
import { drawPaper, SHEET_WIDTH } from "./paper";
import { SheetMenu, type SheetActions } from "./SheetMenu";

interface StripProps {
  sheets: readonly SurfaceScope[];
  current: number;
  store: SurfaceStore;
  dark: boolean;
  editable: boolean;
  narrow: boolean;
  onJump: (index: number) => void;
  /** Moves the sheet at `from` so that it ends up at `to`. */
  onMove: (from: number, to: number) => void;
  onClose: () => void;
  /** The sheet operations, or null where the sheets cannot be changed. */
  actions: SheetActions | null;
}

/**
 * The sheets as small pictures, drawn here by the same engine (as centre lines, which look the same at this size and
 * cost a fraction): a side strip, or a bottom sheet on a narrow screen. Click or Enter jumps to a sheet; arrows move
 * between them; Alt + arrows (or dragging) moves a sheet.
 */
export const SheetStrip = memo(function SheetStrip(props: StripProps) {
  const { sheets, current, narrow, editable } = props;
  const listRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState(current);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);

  useEffect(() => {
    if (!listRef.current?.contains(document.activeElement)) setFocus(current);
  }, [current]);
  const moveFocusFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(moveFocusFrame.current), []);
  // The current sheet stays in sight as the notebook scrolls.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-thumb-index="${current}"]`);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [current]);

  const focusAt = (index: number) => {
    const next = Math.max(0, Math.min(sheets.length - 1, index));
    setFocus(next);
    listRef.current?.querySelector<HTMLElement>(`[data-thumb-index="${next}"]`)?.focus();
  };

  const onKeyDown = (e: KeyboardEvent, index: number) => {
    const back = narrow ? "ArrowLeft" : "ArrowUp";
    const forward = narrow ? "ArrowRight" : "ArrowDown";
    if (e.key === back || e.key === forward) {
      e.preventDefault();
      const to = index + (e.key === forward ? 1 : -1);
      if (e.altKey && editable) {
        if (to >= 0 && to < sheets.length) {
          props.onMove(index, to);
          setFocus(to);
          cancelAnimationFrame(moveFocusFrame.current);
          moveFocusFrame.current = requestAnimationFrame(() => focusAt(to));
        }
      } else focusAt(to);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      focusAt(e.key === "Home" ? 0 : sheets.length - 1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      props.onJump(index);
    }
  };

  const thumbWidth = narrow ? 64 : 104;
  return (
    <aside
      className={
        narrow
          ? "absolute inset-x-0 bottom-0 z-20 flex h-40 flex-col border-t border-neutral-200 bg-neutral-50/95 backdrop-blur dark:border-neutral-800 dark:bg-neutral-900/95 print:hidden"
          : "flex w-36 shrink-0 flex-col border-r border-neutral-200 bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-900/60 print:hidden"
      }
      aria-label={t("notebook.sheets")}
    >
      <div className="flex h-8 shrink-0 items-center justify-between px-2 text-xs text-neutral-500">
        <span>{t("notebook.sheetCount", { count: sheets.length })}</span>
        <button
          type="button"
          onClick={props.onClose}
          className="flex h-6 w-6 items-center justify-center rounded text-neutral-500 outline-none hover:bg-neutral-200 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800"
          title={t("notebook.hideSheets")}
          aria-label={t("notebook.hideSheets")}
        >
          <X size={14} />
        </button>
      </div>
      <div
        ref={listRef}
        role="list"
        className={narrow ? "flex min-h-0 flex-1 gap-3 overflow-x-auto px-3 pb-2" : "flex min-h-0 flex-1 flex-col items-center gap-3 overflow-y-auto px-2 pb-4"}
      >
        {sheets.map((sheet, index) => (
          <div
            key={sheet.id}
            role="listitem"
            className={`relative flex shrink-0 flex-col items-center gap-1 ${drag && drag.to === index && drag.from !== index ? (drag.from < index ? "after:absolute after:-bottom-2 after:h-0.5 after:w-full after:bg-blue-500" : "before:absolute before:-top-2 before:h-0.5 before:w-full before:bg-blue-500") : ""}`}
            onDragOver={(e) => {
              if (!drag) return;
              e.preventDefault();
              if (drag.to !== index) setDrag({ ...drag, to: index });
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (drag && drag.from !== drag.to) props.onMove(drag.from, drag.to);
              setDrag(null);
            }}
          >
            <button
              type="button"
              data-thumb-index={index}
              tabIndex={index === focus ? 0 : -1}
              aria-label={t("notebook.sheetOf", { index: index + 1, total: sheets.length })}
              aria-current={index === current ? "page" : undefined}
              title={editable ? `${t("notebook.sheetOf", { index: index + 1, total: sheets.length })} · ${t("notebook.reorderHint")}` : undefined}
              draggable={editable}
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", sheet.id);
                setDrag({ from: index, to: index });
              }}
              onDragEnd={() => setDrag(null)}
              onClick={() => props.onJump(index)}
              onFocus={() => setFocus(index)}
              onKeyDown={(e) => onKeyDown(e, index)}
              className={`rounded-[3px] outline-none ring-offset-2 ring-offset-neutral-50 transition focus-visible:ring-2 focus-visible:ring-blue-500 dark:ring-offset-neutral-900 ${
                index === current ? "ring-2 ring-neutral-500 dark:ring-neutral-400" : "ring-1 ring-neutral-200 hover:ring-neutral-300 dark:ring-neutral-700"
              }`}
            >
              <Thumbnail sheet={sheet} store={props.store} dark={props.dark} width={thumbWidth} root={listRef} />
            </button>
            <span className="flex items-center gap-0.5 text-[11px] tabular-nums text-neutral-500">
              {index + 1}
              {!narrow && props.actions && <SheetMenu sheet={sheet} index={index} count={sheets.length} actions={props.actions} small />}
            </span>
          </div>
        ))}
      </div>
    </aside>
  );
});

const Thumbnail = memo(function Thumbnail({
  sheet,
  store,
  dark,
  width,
  root,
}: {
  sheet: SurfaceScope;
  store: SurfaceStore;
  dark: boolean;
  width: number;
  root: React.RefObject<HTMLDivElement | null>;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [shown, setShown] = useState(false);
  const height = sheetHeight(sheet);
  const cssHeight = Math.round((width * height) / SHEET_WIDTH);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof IntersectionObserver === "undefined") return setShown(true);
    const observer = new IntersectionObserver(([entry]) => setShown(!!entry?.isIntersecting), { root: root.current, rootMargin: "200px" });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [root]);

  return (
    <>
      {/* No bitmap (rather than the default 300 × 150) until the thumbnail is drawn: fifty of them add up. */}
      <canvas
        ref={canvasRef}
        width={0}
        height={0}
        className="block rounded-[3px]"
        style={{ width, height: cssHeight, background: dark ? "#1d1e20" : "#fff" }}
        aria-hidden
      />
      {shown && <ThumbnailDrawing canvas={canvasRef} sheet={sheet} store={store} dark={dark} width={width} height={height} cssHeight={cssHeight} />}
    </>
  );
});

/**
 * Thumbnails are drawn a few milliseconds at a time, one after another, off screen, and copied in when done: a strip
 * scrolling past fifty full sheets then never holds up a frame, and a thumbnail being redrawn never flickers.
 */
interface ThumbJob {
  step: (deadline: number) => boolean;
}
const THUMB_BUDGET_MS = 6;
const THUMB_CHUNK = 80;
const thumbJobs = new Set<ThumbJob>();
let thumbTimer = 0;
function runThumbJobs() {
  thumbTimer = 0;
  const deadline = performance.now() + THUMB_BUDGET_MS;
  for (const job of thumbJobs) {
    if (performance.now() > deadline) break;
    if (job.step(deadline)) thumbJobs.delete(job);
  }
  if (thumbJobs.size) thumbTimer = window.setTimeout(runThumbJobs, 16);
}
function queueThumbJob(job: ThumbJob) {
  thumbJobs.add(job);
  if (!thumbTimer) thumbTimer = window.setTimeout(runThumbJobs, 0);
  return () => {
    thumbJobs.delete(job);
    if (!thumbJobs.size) {
      window.clearTimeout(thumbTimer);
      thumbTimer = 0;
    }
  };
}
/** What each thumbnail canvas last showed, so that scrolling one back into view does not draw it again. */
const thumbDrawn = new WeakMap<HTMLCanvasElement, readonly unknown[]>();

/** Draws a thumbnail while it is in view, again a moment after its sheet changes. */
function ThumbnailDrawing({
  canvas,
  sheet,
  store,
  dark,
  width,
  height,
  cssHeight,
}: {
  canvas: React.RefObject<HTMLCanvasElement | null>;
  sheet: SurfaceScope;
  store: SurfaceStore;
  dark: boolean;
  width: number;
  height: number;
  cssHeight: number;
}) {
  const items = useScopeItems(store, sheet.id);
  useEffect(() => store.loadScope(sheet.id), [store, sheet.id]);
  useEffect(() => {
    const el = canvas.current;
    return () => {
      if (!el) return;
      el.width = el.height = 0;
      thumbDrawn.delete(el);
    };
  }, [canvas]);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const key = [items, sheet.paper, dark, width, height, cssHeight];
    const last = thumbDrawn.get(el);
    if (last && last.length === key.length && last.every((v, i) => v === key[i])) return;
    let cancel: (() => void) | undefined;
    // A sheet being written on updates after a pause, so that thumbnails never compete with the pen.
    const timer = window.setTimeout(
      () => {
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const off = document.createElement("canvas");
        off.width = Math.round(width * ratio);
        off.height = Math.round(cssHeight * ratio);
        const ctx = off.getContext("2d");
        if (!ctx) return;
        const camera = { scale: off.width / SHEET_WIDTH, originX: 0, originY: 0 };
        const region: [number, number, number, number] = [0, 0, SHEET_WIDTH, height];
        drawPaper(ctx, sheet.paper, height, region, camera, dark);
        let next = 0;
        let nextNormal = 0;
        const normals: SurfaceItem[] = [];
        const paint = (batch: SurfaceItem[]) => renderItems(ctx, batch, { camera, region, dark, quality: "draft" });
        const removeJob = queueThumbJob({
          step(deadline) {
            // Finish the highlighter pass across the whole sheet before painting any normal strokes.
            while (next < items.length) {
              if (performance.now() > deadline) return false;
              const highlights: SurfaceItem[] = [];
              for (const item of items.slice(next, next + THUMB_CHUNK)) {
                if (item.type !== "stroke") continue;
                (inkCache.get(item).stroke?.blend === "multiply" ? highlights : normals).push(item);
              }
              paint(highlights);
              next += THUMB_CHUNK;
            }
            while (nextNormal < normals.length) {
              if (performance.now() > deadline) return false;
              paint(normals.slice(nextNormal, nextNormal + THUMB_CHUNK));
              nextNormal += THUMB_CHUNK;
            }
            el.width = off.width;
            el.height = off.height;
            el.getContext("2d")?.drawImage(off, 0, 0);
            off.width = off.height = 0;
            thumbDrawn.set(el, key);
            return true;
          },
        });
        cancel = () => {
          removeJob();
          off.width = off.height = 0;
        };
      },
      last ? 250 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      cancel?.();
    };
  }, [canvas, items, sheet.paper, dark, width, height, cssHeight]);
  return null;
}
