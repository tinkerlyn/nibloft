import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { t } from "@nibloft/shared";
import { SURFACE_LIMITS, type Position, type Stroke } from "@nibloft/surface";
import { supportsPreciseErase } from "../bounds";
import { UndoHistory } from "../history";
import { inkCache } from "../ink/cache";
import { finishStroke, simplifyTolerance, strokePayload, type InkSample, type StrokeStyle } from "../ink/capture";
import { erasePart, eraseFrom, eraseWhole, strokeTouched } from "../ink/erase";
import { attachInkInput, type InkInput, type RawSample } from "../ink/input";
import { LiveInkLayer } from "../ink/layer";
import { InputPolicy } from "../ink/policy";
import { readTools, saveTools, widthsOf, type ToolSettings } from "../ink/tools";
import { useSurfaceScopes, useSurfaceStatus, type SurfaceIntent, type SurfaceStore } from "../store";
import { StorageLimitNotice } from "../StorageLimitNotice";
import type { Affine, Bounds, MergePatch, Point, ShapePayload, StickyPayload, SurfaceItem, TextPayload } from "../types";
import { createItems, deleteItems, duplicateItems, moveItems, reorderItems, updateItems, type Action } from "./actions";
import { CameraStore, fitCamera, readCamera, saveCamera, Signal, toWorld, visibleBounds, zoomAround, zoomStep } from "./camera";
import { clipFromHtml, clipHtml, clipJson, clipText, CLIP_TYPE, makeClip, parseClip, placeClip, textFromPaste } from "./clipboard";
import { drawPreview } from "./draw";
import { entryOfMutations, IdMap, type ChangeEntry } from "./entries";
import {
  ALL_HANDLES,
  boxToBox,
  canTransform,
  compose,
  CORNERS,
  frameBox,
  handlePoint,
  hitItem,
  IDENTITY,
  itemBox,
  marqueeHits,
  paintBox,
  patched,
  resizeBox,
  round,
  shapeFromDrag,
  transformPatch,
  unionAll,
  type Handle,
} from "./geometry";
import { preparePrint } from "./print";
import { EMPTY_OVERLAY, HANDLE, SelectionOverlay, type OverlayState } from "./SelectionOverlay";
import { BoardIndex } from "./spatial";
import { readStyles, saveStyles, STICKY_DEFAULT_SIDE, type ObjectStyles } from "./style";
import { canvasMeasure, fitPayloadText, resetTextMeasurements, stickyFitHeight, stickySize } from "./text";
import { TextEditor, type Editing } from "./TextEditor";
import { TileLayer, type TileRenderInfo } from "./tiles";
import { boardWriteProblem } from "./write";
import { isInkTool, WhiteboardToolbar, type BoardTool, type SelectionStyle, type StyleChange } from "./Toolbar";

export interface WhiteboardSurfaceProps {
  pageId: string;
  /** The page's space, to show the person's storage next to a refusal. */
  workspaceId?: string;
  store: SurfaceStore;
  /** Whether the person may write (the page's role and lock). */
  canEdit: boolean;
  /** A public link: read-only, pan and zoom only. */
  publicView?: boolean;
}

type Gesture =
  | { kind: "pan"; last: Point }
  | { kind: "ink"; samples: InkSample[]; style: StrokeStyle; t0: number; stroke: Omit<Stroke, "points">; recovery?: ReturnType<NonNullable<SurfaceStore["beginInkRecovery"]>> }
  | {
      kind: "erase";
      mode: "stroke" | "precise";
      radius: number;
      path: Position[];
      targets: Map<string, SurfaceItem>;
      cuts: Map<string, Stroke[]>;
      skipped: boolean;
    }
  | {
      kind: "press";
      start: Point;
      screen: Point;
      hit: string | null;
      shift: boolean;
      /** The selection before the press. */
      before: readonly string[];
      inFrame: boolean;
    }
  | { kind: "move"; items: SurfaceItem[]; start: Point; dx: number; dy: number }
  | { kind: "marquee"; start: Point; end: Point; base: readonly string[] }
  | {
      kind: "resize";
      handle: Handle;
      box: Bounds;
      items: SurfaceItem[];
      start: Point;
      mode: "multi" | "free" | "aspect" | "textWidth" | "textScale";
      m: Affine;
    }
  | { kind: "end"; item: SurfaceItem; end: "from" | "to"; start: Point; point: Point }
  | { kind: "create"; what: "text" | "sticky" | "shape"; start: Point; end: Point; moved: boolean };

/** A line's or an arrow's ends. */
type Ends = { from: Point; to: Point };

interface Notice {
  text: string;
}

const TOOL_KEY = "nibloft-board-tool";
const TOOLS: readonly BoardTool[] = ["select", "hand", "pen", "highlighter", "eraser", "text", "sticky", "shape"];
const readTool = (): BoardTool => {
  try {
    const v = localStorage.getItem(TOOL_KEY) as BoardTool | null;
    return v && TOOLS.includes(v) ? v : "select";
  } catch {
    return "select";
  }
};

const subscribeTheme = (notify: () => void) => {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
};
const useDarkTheme = () => useSyncExternalStore(subscribeTheme, () => document.documentElement.classList.contains("dark"));

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");

const dpr = () => Math.min(3, Math.max(1, window.devicePixelRatio || 1));
const canvasScale = (width: number, height: number) => Math.min(dpr(), 4096 / Math.max(width, height), Math.sqrt(16_000_000 / (width * height)));

/** Pixels a press may wander before it is a drag. */
const DRAG_SLOP = { mouse: 3, pen: 4, touch: 8 } as Record<string, number>;
/** Screen pixels within which a point touches an item or a handle. */
const HIT_SLOP = { mouse: 4, pen: 6, touch: 12 } as Record<string, number>;
const DOUBLE_MS = 450;
const NUDGE_MERGE_MS = 1000;
const DUPLICATE_OFFSET = 20;
/** The default size of a click-made shape, and the smallest a resize leaves. */
const SHAPE_DEFAULT: Point = [160, 100];
const MIN_SIZE = 4;

/** A text box: corners scale it, sides set its wrapping width. */
const TEXT_HANDLES: readonly Handle[] = ["nw", "ne", "se", "sw", "e", "w"];

const RESIZE_CURSORS: Record<Handle, string> = {
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
};

/**
 * A Whiteboard page's surface: one infinite board of strokes, text boxes, sticky notes and shapes, looked at through a
 * camera this device remembers. Everything it changes goes through the store as the sync contract's operations; it
 * holds no content of its own. Pens, highlighters and erasers are the Notebook's engine, with the same tools.
 */
export default function WhiteboardSurface({ pageId, workspaceId, store, canEdit, publicView = false }: WhiteboardSurfaceProps) {
  const scopes = useSurfaceScopes(store);
  const status = useSurfaceStatus(store);
  const board = useMemo(() => scopes.find((s) => s.kind === "board" && !s.deletedAt) ?? null, [scopes]);
  // The board this surface was drawing on stays its board while the store is briefly not ready (a session check, a
  // tab taking over): dropping it would tear down the input and lose a line being drawn.
  const lastBoardId = useRef<string | null>(null);
  if (board || store.isReady()) lastBoardId.current = board?.id ?? null;
  const boardId = lastBoardId.current;
  const mayEdit = canEdit && !publicView && status.canEdit !== false && status.state !== "readOnly";

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const tilesRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const liveRef = useRef<HTMLCanvasElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const [density, setDensity] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const resolution = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const changed = () => setDensity(window.devicePixelRatio || 1);
    resolution.addEventListener("change", changed);
    window.addEventListener("resize", changed);
    return () => {
      resolution.removeEventListener("change", changed);
      window.removeEventListener("resize", changed);
    };
  }, [density]);
  const narrow = size.width > 0 && size.width < 640;
  const wide = size.width >= 1180;
  const dark = useDarkTheme();

  const [camera] = useState(() => new CameraStore({ x: 0, y: 0, z: 1 }));
  const [overlay] = useState(() => new Signal<OverlayState>(EMPTY_OVERLAY));
  const [index] = useState(() => new BoardIndex((item) => paintBox(item, canvasMeasure)));
  const [ids] = useState(() => new IdMap());
  const tilesLayer = useRef<TileLayer | null>(null);
  const [version, setVersion] = useState(0);
  const [ready, setReady] = useState(false);
  const editable = mayEdit && ready && status.ready !== false;

  const [tool, setToolState] = useState<BoardTool>(readTool);
  const [tools, setToolsState] = useState<ToolSettings>(readTools);
  const [styles, setStylesState] = useState<ObjectStyles>(readStyles);
  const [selection, setSelectionState] = useState<readonly string[]>([]);
  const selectionRef = useRef(selection);
  const [editing, setEditing] = useState<Editing | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [notice, setNotice] = useState<Notice | null>(null);
  const history = useMemo(
    () =>
      new UndoHistory({
        onDropped: (result) => {
          if (result.error !== "storage_limit") setNotice({ text: t("whiteboard.undoDropped") });
        },
      }),
    [],
  );
  const canUndo = useSyncExternalStore(
    (n) => history.subscribe(n),
    () => history.canUndo,
  );
  const canRedo = useSyncExternalStore(
    (n) => history.subscribe(n),
    () => history.canRedo,
  );

  const setSelection = useCallback((next: readonly string[]) => {
    selectionRef.current = next;
    setSelectionState(next);
  }, []);
  const setTool = useCallback((next: BoardTool) => {
    setToolState(next);
    try {
      localStorage.setItem(TOOL_KEY, next);
    } catch {
      // Kept for this visit.
    }
  }, []);
  const setTools = useCallback((next: ToolSettings) => {
    setToolsState(next);
    saveTools(next);
  }, []);
  const setStyles = useCallback((next: ObjectStyles) => {
    setStylesState(next);
    saveStyles(next);
  }, []);
  const chooseTool = useCallback(
    (next: BoardTool) => {
      inputRef.current?.cancelStroke();
      setTool(next);
      if (isInkTool(next)) setTools({ ...latest.current.tools, tool: next });
      if (next !== "select") setSelection([]);
    },
    [setTool, setTools, setSelection],
  );

  const items = (): readonly SurfaceItem[] => (boardId ? store.getItems(boardId) : []);
  const selectedItems = (): SurfaceItem[] => selectionRef.current.map((id) => store.getItem(id)).filter((i): i is SurfaceItem => !!i);

  // ---- The board's items, indexed, on the tiles ----

  useLayoutEffect(() => {
    const root = tilesRef.current;
    if (!root) return;
    const onRender = (info: TileRenderInfo) => {
      if (import.meta.env.DEV) performance.measure("whiteboard:tiles", { start: performance.now() - info.ms, duration: info.ms, detail: info });
    };
    const layer = new TileLayer(root, index, onRender);
    tilesLayer.current = layer;
    return () => {
      layer.release();
      tilesLayer.current = null;
    };
  }, [index]);

  useLayoutEffect(() => tilesLayer.current?.setDark(dark), [dark]);

  useLayoutEffect(() => {
    if (!boardId) return;
    store.loadScope(boardId);
    const sync = () => {
      const dirty = index.update(store.getItems(boardId));
      if (dirty.length) {
        tilesLayer.current?.invalidate(dirty);
        setVersion((v) => v + 1);
      }
      if (store.isScopeLoaded(boardId)) setReady(true);
    };
    sync();
    return store.subscribe((change) => {
      if (change.items.has(boardId) || change.scopes) sync();
    });
  }, [store, boardId, index]);

  // Text is measured with the system font, which a late font load can still change.
  useEffect(() => {
    const fonts = document.fonts;
    if (!fonts) return;
    const onLoad = () => {
      resetTextMeasurements();
      const dirty = index.remeasure();
      if (dirty.length) {
        tilesLayer.current?.invalidate();
        setVersion((v) => v + 1);
      }
    };
    fonts.addEventListener("loadingdone", onLoad);
    return () => fonts.removeEventListener("loadingdone", onLoad);
  }, [index]);

  // Items that went away (an undo, someone else's delete, a refused operation) leave the selection.
  useEffect(() => {
    const kept = selectionRef.current.filter((id) => index.get(id));
    if (kept.length !== selectionRef.current.length) setSelection(kept);
  }, [version, index, setSelection]);

  useEffect(() => {
    const off = store.onFailure((failure) => {
      if (failure.result.error === "storage_limit") return;
      if (failure.result.outcome === "conflict" && failure.result.error === "limit_exceeded") setNotice({ text: t("whiteboard.full") });
      else setNotice({ text: t("ink.notSaved") });
    });
    return off;
  }, [store]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // ---- Size and camera ----

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => setSize((s) => (s.width === el.clientWidth && s.height === el.clientHeight ? s : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // The first view: where this device last left the board, or the whole board fitted.
  const placed = useRef(false);
  useLayoutEffect(() => {
    if (placed.current || !ready || !size.width || !size.height) return;
    placed.current = true;
    camera.set(readCamera(pageId, size.width, size.height) ?? fitCamera(index.contentBounds(), size.width, size.height));
  }, [ready, size, pageId, camera, index]);

  const previewDraw = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    let saveTimer = 0;
    const apply = () => {
      const currentDensity = window.devicePixelRatio || 1;
      if (density !== currentDensity) setDensity(currentDensity);
      const cam = camera.get();
      const { width, height } = sizeRef.current;
      tilesLayer.current?.setCamera(cam, width, height);
      previewDraw.current?.();
      if (placed.current) {
        window.clearTimeout(saveTimer);
        saveTimer = window.setTimeout(() => saveCamera(pageId, camera.get(), sizeRef.current.width, sizeRef.current.height), 400);
      }
    };
    apply();
    const off = camera.subscribe(apply);
    return () => {
      off();
      window.clearTimeout(saveTimer);
    };
  }, [camera, pageId, size, density]);

  // The screen-sized canvases (the live stroke, the preview of a drag) follow the viewport's size.
  useLayoutEffect(() => {
    const canvas = previewRef.current;
    if (!canvas || !size.width) return;
    const scale = canvasScale(size.width, size.height);
    canvas.width = Math.floor(size.width * scale);
    canvas.height = Math.floor(size.height * scale);
    previewDraw.current?.();
  }, [size, density]);

  const zoomTo = useCallback(
    (z: number, around?: Point) => {
      const { width, height } = sizeRef.current;
      const [sx, sy] = around ?? [width / 2, height / 2];
      camera.set(zoomAround(camera.get(), z, sx, sy));
    },
    [camera],
  );
  const zoomToFit = useCallback(() => {
    const { width, height } = sizeRef.current;
    camera.set(fitCamera(index.contentBounds(), width, height));
  }, [camera, index]);
  const actualSize = useCallback(() => zoomTo(1), [zoomTo]);

  // ---- What is hidden from the tiles (shown by a preview or the text field instead) ----

  const gestureHidden = useRef<ReadonlySet<string>>(new Set());
  const pushHidden = useCallback(() => {
    const editingId = editingRef.current?.id;
    const all = new Set(gestureHidden.current);
    if (editingId) all.add(editingId);
    tilesLayer.current?.setHidden(all);
  }, []);
  useLayoutEffect(() => pushHidden(), [editing, pushHidden]);

  const clearPreview = useCallback(() => {
    previewDraw.current = null;
    const canvas = previewRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, []);

  /** Shows items as they would be (moved, resized, being made) until the store has them. */
  const showPreview = useCallback(
    (draw: { items: readonly SurfaceItem[]; offset?: Point; transforms?: ReadonlyMap<string, Affine> }) => {
      previewDraw.current = () => {
        const canvas = previewRef.current;
        const ctx = canvas?.getContext("2d");
        if (!canvas || !ctx) return;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const cam = camera.get();
        const [dx, dy] = draw.offset ?? [0, 0];
        const { width, height } = sizeRef.current;
        drawPreview(
          ctx,
          draw.items,
          { scale: cam.z * canvasScale(width, height), originX: cam.x - dx, originY: cam.y - dy },
          dark,
          draw.transforms ?? new Map(),
        );
      };
      previewDraw.current();
    },
    [camera, dark],
  );

  /** After a commit: the tiles take the change, then the preview goes, in the same frame. */
  const settlePreview = useCallback(() => {
    gestureHidden.current = new Set();
    pushHidden();
    const layer = tilesLayer.current;
    const preview = previewDraw.current;
    if (layer)
      layer.whenRendered(() => {
        if (previewDraw.current === preview) clearPreview();
      });
    else clearPreview();
  }, [pushHidden, clearPreview]);

  // ---- The selection's outline ----

  const selectionFrame = useCallback(() => {
    const chosen = selectedItems();
    const boxes = chosen.map((item) => frameBox(item, canvasMeasure));
    const frame = unionAll(boxes);
    let handles: readonly Handle[] = [];
    let ends: OverlayState["ends"] = null;
    const single = chosen.length === 1 ? chosen[0]! : null;
    const p = single?.payload as Partial<ShapePayload> | undefined;
    if (single && single.type === "shape" && canTransform(single) && (p!.shape === "line" || p!.shape === "arrow")) ends = [p!.from!, p!.to!];
    else if (single && single.type === "text" && canTransform(single)) handles = TEXT_HANDLES;
    else if (single && canTransform(single)) handles = ALL_HANDLES;
    else if (chosen.some(canTransform)) handles = CORNERS;
    return { boxes, frame: ends ? null : frame, handles: ends ? [] : handles, ends, single };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);

  useLayoutEffect(() => {
    if (gesture.current && (gesture.current.kind === "move" || gesture.current.kind === "resize" || gesture.current.kind === "end")) return;
    const f = selectionFrame();
    overlay.set({ ...EMPTY_OVERLAY, boxes: f.boxes, frame: f.frame, handles: f.handles, ends: f.ends, marquee: overlay.get().marquee });
  }, [selection, version, selectionFrame, overlay]);

  // ---- Changes ----

  const canRecord = useCallback(
    (action: Action) => {
      // Not "is the board editable right now": a moment of not being ready must not throw away a finished line.
      // The store has the last word, and a write it refuses is reported (onFailure), never dropped in silence.
      if (!boardId || !action.mutations.length) {
        if (action.mutations.length) setNotice({ text: t("ink.notSaved") });
        return false;
      }
      const problem = boardWriteProblem(action.mutations, store.getItems(boardId).length, (id) => store.getItem(id));
      if (problem) {
        setNotice({ text: t(problem === "full" ? "whiteboard.full" : problem === "large" ? "whiteboard.actionTooLarge" : "ink.notSaved") });
        return false;
      }
      return true;
    },
    [boardId, store],
  );
  const invalidGesture = useCallback(() => setNotice({ text: t("ink.notSaved") }), []);
  const record = useCallback(
    (action: Action | null, intent?: SurfaceIntent, freshInk?: ReturnType<NonNullable<SurfaceStore["beginInkRecovery"]>>) => {
      if (!action || !canRecord(action)) return;
      return history.record(store, action.mutations, action.entry, intent, freshInk);
    },
    [canRecord, history, store],
  );

  const lastNudge = useRef<{ entry: ChangeEntry; at: number; key: string; confirmed: boolean } | null>(null);
  const nudge = useCallback(
    (dx: number, dy: number) => {
      const chosen = selectedItems().filter(canTransform);
      const action = moveItems(ids, chosen, dx, dy, invalidGesture);
      if (!action || !canRecord(action)) return;
      const key = chosen.map((i) => i.id).join();
      const last = lastNudge.current;
      // Nudges in a row are one step to undo.
      if (last?.confirmed && last.key === key && performance.now() - last.at < NUDGE_MERGE_MS && history.isLatest(last.entry)) {
        const revert = last.entry.extend(action.changes);
        if (revert) {
          last.confirmed = false;
          last.at = performance.now();
          void store.commit(action.mutations).then((result) => {
            if (result.outcome !== "applied") revert();
            last.confirmed = true;
          });
          return;
        }
      }
      const step = { entry: action.entry, at: performance.now(), key, confirmed: false };
      lastNudge.current = step;
      void history.record(store, action.mutations, action.entry).then((result) => {
        step.confirmed = result.outcome === "applied";
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ids, store, canRecord, history, invalidGesture],
  );

  const removeSelection = useCallback(() => {
    if (record(deleteItems(ids, selectedItems()))) setSelection([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, record, setSelection]);

  const arrange = useCallback(
    (what: "front" | "back" | "duplicate" | "delete") => {
      if (!boardId) return;
      if (what === "delete") return removeSelection();
      if (what === "duplicate") {
        const action = duplicateItems(ids, boardId, items(), selectedItems(), DUPLICATE_OFFSET, DUPLICATE_OFFSET, invalidGesture);
        if (record(action)) setSelection(action.created.map((i) => i.id));
        return;
      }
      record(reorderItems(ids, items(), selectedItems(), what, () => setNotice({ text: t("whiteboard.orderUnavailable") })));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [boardId, ids, record, removeSelection, setSelection, invalidGesture],
  );

  const restyle = useCallback(
    (change: StyleChange) => {
      const updates: { item: SurfaceItem; patch: MergePatch }[] = [];
      for (const item of selectedItems()) {
        if (!canTransform(item)) continue;
        const p = item.payload as Record<string, unknown>;
        const patch: MergePatch = {};
        if (item.type === "text") {
          if (change.color !== undefined && p.color !== change.color) patch.color = change.color;
          if (change.size !== undefined && p.size !== change.size) patch.size = change.size;
        } else if (item.type === "sticky") {
          if (change.color !== undefined && p.color !== change.color) patch.color = change.color;
          if (change.size !== undefined && stickySize(p as StickyPayload) !== change.size) {
            patch.size = change.size;
            const height = stickyFitHeight({ ...(p as StickyPayload), size: change.size }, canvasMeasure);
            const rect = (p as StickyPayload).rect;
            if (height > rect[3]) patch.rect = [rect[0], rect[1], rect[2], round(height)];
          }
        } else if (item.type === "shape") {
          const s = p as ShapePayload;
          const stroke: Record<string, unknown> = {};
          if (change.color !== undefined && s.stroke?.color !== change.color) stroke.color = change.color;
          if (change.width !== undefined && s.stroke?.width !== change.width) stroke.width = change.width;
          if (Object.keys(stroke).length) patch.stroke = stroke;
          if (change.fill !== undefined && (s.shape === "rect" || s.shape === "ellipse") && (s.fill ?? null) !== change.fill) patch.fill = change.fill;
        }
        if (Object.keys(patch).length) updates.push({ item, patch });
      }
      record(updateItems(ids, updates));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ids, record],
  );

  // ---- Text editing ----

  const startEditing = useCallback(
    (item: SurfaceItem) => {
      if (item.type !== "text" && item.type !== "sticky") return;
      if (!canTransform(item)) return;
      const payload = item.payload as TextPayload | StickyPayload;
      setSelection([item.id]);
      setEditing({
        kind: item.type === "text" ? "text" : "sticky",
        id: item.id,
        rev: item.rev,
        payload,
        initial: typeof payload.text === "string" ? payload.text : "",
      });
    },
    [setSelection],
  );

  const finishEditing = useCallback(
    (text: string, focusBoard: boolean) => {
      const e = editingRef.current;
      editingRef.current = null;
      setEditing(null);
      if (focusBoard) viewportRef.current?.focus({ preventScroll: true });
      if (!e || !boardId || !latest.current.editable) return;
      if (e.id === null) {
        if (!text.trim()) return;
        const action = createItems(ids, boardId, items(), [{ type: "text", payload: fitPayloadText(e.payload as TextPayload, text) }]);
        if (record(action)) setSelection(action.created.map((i) => i.id));
        return;
      }
      const current = store.getItem(e.id);
      if (text === e.initial) return;
      const currentText = current ? (current.payload as { text?: unknown }).text : undefined;
      if (text === currentText) return;
      if (!current || (current.rev !== e.rev && currentText !== e.initial)) {
        // Changed or removed by someone else meanwhile: theirs stays, this text is kept beside it as a new item.
        if (!text.trim() || text === currentText) return;
        const base = (current?.payload ?? e.payload) as Record<string, unknown>;
        const payload =
          e.kind === "sticky"
            ? {
                ...base,
                text,
                rect: [(base.rect as number[])[0]! + 24, (base.rect as number[])[1]! + 24, (base.rect as number[])[2]!, (base.rect as number[])[3]!],
              }
            : { ...base, text, x: (base.x as number) + 24, y: (base.y as number) + 24 };
        const action = createItems(ids, boardId, items(), [{ type: e.kind, payload: fitPayloadText(payload, text) }]);
        if (record(action)) {
          setSelection(action.created.map((i) => i.id));
          setNotice({ text: t("whiteboard.textConflict") });
        }
        return;
      }
      if (e.kind === "text" && !text.trim()) {
        record(deleteItems(ids, [current]));
        setSelection([]);
        return;
      }
      const patch: MergePatch = { text: fitPayloadText(current.payload as TextPayload | StickyPayload, text).text };
      if (e.kind === "sticky") {
        const p = current.payload as StickyPayload;
        const height = stickyFitHeight({ ...p, text: patch.text as string }, canvasMeasure);
        if (height > p.rect[3]) {
          const rect = [p.rect[0], p.rect[1], p.rect[2], round(height)] as StickyPayload["rect"];
          patch.rect = rect;
          patch.text = fitPayloadText({ ...p, rect }, text).text;
        }
      }
      record(updateItems(ids, [{ item: current, patch }]));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [boardId, ids, record, setSelection, store],
  );

  /** Ends an editing in progress (a click elsewhere on the board): its text is kept. */
  const commitEditing = useCallback(() => {
    const active = document.activeElement;
    if (editingRef.current && active instanceof HTMLTextAreaElement && active.hasAttribute("data-whiteboard-editor")) active.blur();
  }, []);

  // ---- Pointer input ----

  const latest = useRef({ tools, styles, tool, dark, editable, boardId, setTools });
  latest.current = { tools, styles, tool, dark, editable, boardId, setTools };
  const policy = useMemo(() => new InputPolicy({ fingerDrawing: readTools().fingerDrawing, penSeen: readTools().penSeen }), []);
  policy.fingerDrawing = tools.fingerDrawing;
  const gesture = useRef<Gesture | null>(null);
  const inputRef = useRef<InkInput | null>(null);
  const spaceHeld = useRef(false);
  const shiftHeld = useRef(false);
  const pointerAt = useRef<Point | null>(null);
  const lastClick = useRef<{ at: number; x: number; y: number } | null>(null);
  const [panning, setPanning] = useState(false);

  useLayoutEffect(() => {
    if (editable) return;
    // A line being drawn is finished and offered to the store, which refuses it out loud if editing really ended.
    if (gesture.current?.kind !== "ink") inputRef.current?.cancelStroke();
    editingRef.current = null;
    setEditing(null);
    setSelection([]);
  }, [editable, setSelection]);

  const showCursor = useCallback(
    (clientX: number, clientY: number, radius: number | null) => {
      const el = cursorRef.current;
      if (!el) return;
      if (radius === null) {
        el.style.display = "none";
        return;
      }
      const d = radius * 2 * camera.get().z;
      el.style.display = "block";
      el.style.width = el.style.height = `${d}px`;
      el.style.transform = `translate(${clientX - d / 2}px, ${clientY - d / 2}px)`;
    },
    [camera],
  );

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !boardId) return;
    const live = new LiveInkLayer(liveRef.current!);

    const local = (s: { clientX: number; clientY: number }): Point => {
      const r = el.getBoundingClientRect();
      return [s.clientX - r.left, s.clientY - r.top];
    };
    const world = (s: { clientX: number; clientY: number }): Point => {
      const [sx, sy] = local(s);
      return toWorld(camera.get(), sx, sy);
    };
    const inkSample = (s: RawSample): InkSample => {
      const [x, y] = world(s);
      return { x, y, t: s.t, pressure: s.pressure, altitude: s.altitude, azimuth: s.azimuth };
    };
    let pointerType = "mouse";
    const slop = () => (HIT_SLOP[pointerType] ?? 4) / camera.get().z;

    /** The topmost item at a point. */
    const itemAt = (x: number, y: number): SurfaceItem | null => {
      const tolerance = slop();
      const near = index.query([x - tolerance, y - tolerance, x + tolerance, y + tolerance]);
      for (let i = near.length - 1; i >= 0; i--) if (hitItem(near[i]!, x, y, tolerance, canvasMeasure)) return near[i]!;
      return null;
    };
    /** A handle of the selection at a screen point. */
    const handleAt = (sx: number, sy: number): { handle: Handle } | { end: "from" | "to" } | null => {
      if (!latest.current.editable) return null;
      const f = overlay.get();
      const cam = camera.get();
      const reach = HANDLE / 2 + (HIT_SLOP[pointerType] ?? 4);
      const distance = (p: Point) => {
        const [x, y] = [(p[0] - cam.x) * cam.z, (p[1] - cam.y) * cam.z];
        const dx = x - sx;
        const dy = y - sy;
        return Math.abs(dx) <= reach && Math.abs(dy) <= reach ? dx * dx + dy * dy : Infinity;
      };
      if (f.ends) {
        const from = distance(f.ends[0]);
        const to = distance(f.ends[1]);
        return Number.isFinite(Math.min(from, to)) ? { end: from < to ? "from" : "to" } : null;
      }
      if (!f.frame) return null;
      let nearest: Handle | null = null;
      let best = Infinity;
      for (const h of f.handles) {
        const d = distance(handlePoint(f.frame, h));
        if (d >= best) continue;
        nearest = h;
        best = d;
      }
      return nearest ? { handle: nearest } : null;
    };

    const eraseAt = (g: Extract<Gesture, { kind: "erase" }>, points: Position[]) => {
      const from = g.path[g.path.length - 1];
      g.path.push(...points);
      const span = from ? [from, ...points] : points;
      const box: Bounds = [
        Math.min(...span.map((p) => p.x)) - g.radius,
        Math.min(...span.map((p) => p.y)) - g.radius,
        Math.max(...span.map((p) => p.x)) + g.radius,
        Math.max(...span.map((p) => p.y)) + g.radius,
      ];
      let changed = false;
      for (const item of index.query(box)) {
        if (item.type !== "stroke") continue;
        const target = g.targets.get(item.id);
        if (target && (target.rev !== item.rev || g.mode === "stroke")) continue;
        const entry = inkCache.get(item);
        if (!entry.stroke) continue;
        if (g.mode === "precise" && !supportsPreciseErase(entry.transform)) {
          g.skipped = true;
          continue;
        }
        if (g.mode === "stroke") {
          // Circles along the eraser's way, half a radius apart, so that a quick swipe misses nothing.
          const hit = span.some((p, i) => {
            const q = span[i - 1] ?? p;
            const steps = Math.max(1, Math.ceil(Math.hypot(p.x - q.x, p.y - q.y) / (g.radius / 2)));
            for (let k = 0; k <= steps; k++) {
              const c = { x: q.x + ((p.x - q.x) * k) / steps, y: q.y + ((p.y - q.y) * k) / steps };
              if (strokeTouched(entry.stroke!, entry.transform, c, g.radius)) return true;
            }
            return false;
          });
          if (hit) {
            g.targets.set(item.id, item);
            changed = true;
          }
        } else {
          const pieces = eraseFrom(entry.stroke, entry.transform, g.path, g.radius);
          if (pieces.length === 1 && pieces[0] === entry.stroke) continue;
          g.targets.set(item.id, item);
          g.cuts.set(item.id, pieces);
          changed = true;
        }
      }
      if (changed) {
        if (g.mode === "stroke") {
          gestureHidden.current = new Set(g.targets.keys());
          pushHidden();
        } else tilesLayer.current?.setReplaced(new Map(g.cuts));
      }
    };

    /** The live stroke's canvas covers the viewport, in ink units at the camera's scale. */
    const liveViewport = () => {
      const cam = camera.get();
      const { width, height } = sizeRef.current;
      live.setViewport(visibleBounds(cam, width, height), cam.z * canvasScale(width, height));
    };
    const stopLiveCamera = camera.subscribe(() => {
      if (gesture.current?.kind === "ink") liveViewport();
    });

    const beginMarquee = (g: Extract<Gesture, { kind: "press" }>, end: Point) => {
      gesture.current = { kind: "marquee", start: g.start, end, base: g.shift ? g.before : [] };
      updateMarquee();
    };
    const updateMarquee = () => {
      const g = gesture.current;
      if (g?.kind !== "marquee") return;
      const rect: Bounds = [Math.min(g.start[0], g.end[0]), Math.min(g.start[1], g.end[1]), Math.max(g.start[0], g.end[0]), Math.max(g.start[1], g.end[1])];
      const hits = index.query(rect).filter((item) => marqueeHits(item, rect, canvasMeasure));
      const chosen = [...new Set([...g.base, ...hits.map((i) => i.id)])];
      setSelection(chosen);
      overlay.set({ ...overlay.get(), marquee: rect });
    };

    const beginMove = (ids: string[], start: Point) => {
      const chosen = ids.map((id) => store.getItem(id)).filter((i): i is SurfaceItem => !!i && canTransform(i));
      if (!chosen.length) return;
      if (chosen.length > SURFACE_LIMITS.mutationsPerOperation) {
        setNotice({ text: t("whiteboard.actionTooLarge") });
        gesture.current = null;
        return;
      }
      gesture.current = { kind: "move", items: chosen, start, dx: 0, dy: 0 };
      gestureHidden.current = new Set(chosen.map((i) => i.id));
      pushHidden();
      showPreview({ items: chosen, offset: [0, 0] });
    };

    const resizePreview = (g: Extract<Gesture, { kind: "resize" }>, chosen: SurfaceItem[]) => {
      const transforms = new Map<string, Affine>();
      const shown = chosen.map((item) => {
        if (item.type === "stroke") {
          transforms.set(item.id, compose(g.m, (item.payload as { transform?: Affine }).transform ?? IDENTITY));
          return item;
        }
        const patch = resizePatch(g, item);
        return patch ? patched(item, patch) : item;
      });
      showPreview({ items: shown, transforms });
      overlay.set({ ...overlay.get(), transform: g.m });
    };

    const resizePatch = (g: Extract<Gesture, { kind: "resize" }>, item: SurfaceItem): MergePatch | null => {
      if (g.mode === "textWidth") {
        const p = item.payload as TextPayload;
        const box = [g.box[0] * g.m[0] + g.m[4], g.box[2] * g.m[0] + g.m[4]];
        return { x: round(box[0]!), width: round(Math.max(p.size, box[1]! - box[0]!)) };
      }
      if (g.mode === "multi" || g.mode === "textScale") return transformPatch(item, g.m, g.m[0]);
      return transformPatch(item, g.m);
    };

    const createPreview = (g: Extract<Gesture, { kind: "create" }>) => {
      const { styles } = latest.current;
      const fake = (type: string, payload: Record<string, unknown>): SurfaceItem => ({
        id: "preview",
        scopeId: boardId,
        type,
        order: "a0",
        rev: 0,
        payload,
        bounds: [0, 0, 0, 0],
        createdAt: "",
        updatedAt: "",
      });
      if (g.what === "shape") {
        const geometry = shapeFromDrag(styles.shape.kind, g.start, g.end, shiftHeld.current);
        showPreview({ items: [fake("shape", { shape: styles.shape.kind, ...geometry, ...shapeStyle(styles) })] });
      } else if (g.what === "sticky") {
        const geometry = shapeFromDrag("rect", g.start, g.end, shiftHeld.current) as { rect: [number, number, number, number] };
        showPreview({ items: [fake("sticky", { rect: geometry.rect, text: "", color: styles.sticky.color })] });
      } else {
        // A text box dragged out: its wrapping width.
        const x0 = Math.min(g.start[0], g.end[0]);
        const x1 = Math.max(g.start[0], g.end[0]);
        overlay.set({ ...EMPTY_OVERLAY, marquee: [x0, g.start[1], x1, g.start[1] + styles.text.size * 1.2] });
      }
    };

    const input = attachInkInput(el, policy, {
      start(sample, info) {
        pointerType = info.pointerType;
        const { tools, dark, editable, tool } = latest.current;
        commitEditing();
        // Keys go to the board after a press on it (the pointer's default, which would focus it, is prevented).
        if (document.activeElement !== el) el.focus({ preventScroll: true });
        const [sx, sy] = local(sample);
        const point = toWorld(camera.get(), sx, sy);
        if (!editable || tool === "hand" || spaceHeld.current) {
          gesture.current = { kind: "pan", last: [sample.clientX, sample.clientY] };
          setPanning(true);
          return true;
        }
        if (info.pointerType === "pen" && !tools.penSeen) latest.current.setTools({ ...tools, penSeen: true });
        if (tool === "eraser" || info.eraser) {
          const g: Gesture = {
            kind: "erase",
            mode: tools.eraser.mode,
            radius: tools.eraser.size,
            path: [],
            targets: new Map(),
            cuts: new Map(),
            skipped: false,
          };
          gesture.current = g;
          eraseAt(g, [{ x: point[0], y: point[1] }]);
          showCursor(sample.clientX, sample.clientY, g.radius);
          return true;
        }
        if (tool === "pen" || tool === "highlighter") {
          const style: StrokeStyle = { ink: tool, color: tools[tool].color, width: tools[tool].width, pressure: tool === "pen" && info.pointerType === "pen" };
          const t0 = Math.round(performance.timeOrigin + sample.t);
          const stroke = {
            ink: style.ink,
            color: style.color,
            width: style.width,
            blend: tool === "highlighter" ? ("multiply" as const) : ("normal" as const),
            t0,
          };
          liveViewport();
          live.begin(stroke, dark);
          const g: Gesture = { kind: "ink", samples: [inkSample(sample)], style, t0, stroke, recovery: store.beginInkRecovery?.() };
          gesture.current = g;
          const preview = finishStroke(g.samples, style, { tolerance: 0, t0 });
          if (preview) live.draw(preview.points);
          return true;
        }
        if (tool === "text" || tool === "sticky" || tool === "shape") {
          const hit = tool === "shape" ? null : itemAt(point[0], point[1]);
          if (hit && (hit.type === "text" || hit.type === "sticky")) {
            startEditing(hit);
            return false;
          }
          setSelection([]);
          gesture.current = { kind: "create", what: tool, start: point, end: point, moved: false };
          return true;
        }
        // The select tool.
        const handle = handleAt(sx, sy);
        if (handle) {
          const chosen = selectedItems();
          if ("end" in handle) {
            const item = chosen[0];
            if (!item) return false;
            const p = item.payload as Ends;
            gesture.current = { kind: "end", item, end: handle.end, start: point, point: p[handle.end] };
            gestureHidden.current = new Set([item.id]);
            pushHidden();
            showPreview({ items: [item] });
            return true;
          }
          const movable = chosen.filter(canTransform);
          if (movable.length > SURFACE_LIMITS.mutationsPerOperation) {
            setNotice({ text: t("whiteboard.actionTooLarge") });
            return false;
          }
          const box = unionAll(movable.map((i) => frameBox(i, canvasMeasure)));
          if (!box) return false;
          const single = movable.length === 1 ? movable[0]! : null;
          const corner = handle.handle.length === 2;
          const mode: Extract<Gesture, { kind: "resize" }>["mode"] = !single
            ? "multi"
            : single.type === "text"
              ? corner
                ? "textScale"
                : "textWidth"
              : single.type === "stroke" && corner
                ? "aspect"
                : "free";
          gesture.current = { kind: "resize", handle: handle.handle, box, items: movable, start: point, mode, m: IDENTITY };
          gestureHidden.current = new Set(movable.map((i) => i.id));
          pushHidden();
          resizePreview(gesture.current, movable);
          return true;
        }
        const hit = itemAt(point[0], point[1]);
        const before = selectionRef.current;
        const frame = overlay.get().frame;
        const inFrame = !hit && before.length > 1 && !!frame && point[0] >= frame[0] && point[0] <= frame[2] && point[1] >= frame[1] && point[1] <= frame[3];
        const shift = shiftHeld.current;
        if (hit) {
          if (shift) {
            if (!before.includes(hit.id)) setSelection([...before, hit.id]);
          } else if (!before.includes(hit.id)) setSelection([hit.id]);
        } else if (!shift && !inFrame) setSelection([]);
        gesture.current = { kind: "press", start: point, screen: [sx, sy], hit: hit?.id ?? null, shift, before, inFrame };
        return true;
      },
      move(samples) {
        const g = gesture.current;
        if (!g) return;
        const last = samples[samples.length - 1]!;
        if (g.kind === "pan") {
          camera.set({
            ...camera.get(),
            x: camera.get().x - (last.clientX - g.last[0]) / camera.get().z,
            y: camera.get().y - (last.clientY - g.last[1]) / camera.get().z,
          });
          g.last = [last.clientX, last.clientY];
          return;
        }
        if (g.kind === "erase") {
          eraseAt(
            g,
            samples.map((s) => {
              const [x, y] = world(s);
              return { x, y };
            }),
          );
          showCursor(last.clientX, last.clientY, g.radius);
          return;
        }
        if (g.kind === "ink") {
          g.samples.push(...samples.map(inkSample));
          const preview = finishStroke(g.samples, g.style, { tolerance: 0, t0: g.t0 });
          if (preview) live.draw(preview.points);
          return;
        }
        const point = world(last);
        if (g.kind === "press") {
          const [sx, sy] = local(last);
          if (Math.hypot(sx - g.screen[0], sy - g.screen[1]) <= (DRAG_SLOP[pointerType] ?? 4)) return;
          if (g.hit || g.inFrame) beginMove([...selectionRef.current], g.start);
          else beginMarquee(g, point);
          const next = gesture.current;
          if (next?.kind === "move") {
            next.dx = point[0] - next.start[0];
            next.dy = point[1] - next.start[1];
            showPreview({ items: next.items, offset: [next.dx, next.dy] });
            overlay.set({ ...overlay.get(), transform: [1, 0, 0, 1, next.dx, next.dy] });
          }
          return;
        }
        if (g.kind === "move") {
          g.dx = point[0] - g.start[0];
          g.dy = point[1] - g.start[1];
          showPreview({ items: g.items, offset: [g.dx, g.dy] });
          overlay.set({ ...overlay.get(), transform: [1, 0, 0, 1, g.dx, g.dy] });
          return;
        }
        if (g.kind === "marquee") {
          g.end = point;
          updateMarquee();
          return;
        }
        if (g.kind === "resize") {
          const dx = point[0] - g.start[0];
          const dy = point[1] - g.start[1];
          if (g.m === IDENTITY && Math.hypot(dx, dy) * camera.get().z <= (DRAG_SLOP[pointerType] ?? 4)) return;
          const keepAspect = g.mode === "multi" || g.mode === "textScale" || g.mode === "aspect" ? g.handle.length === 2 : shiftHeld.current;
          const min = Math.max(MIN_SIZE / camera.get().z, 1);
          const [hx, hy] = handlePoint(g.box, g.handle);
          let next = resizeBox(g.box, g.handle, hx + dx, hy + dy, { keepAspect, min });
          if ((g.mode === "multi" || g.mode === "textScale") && g.handle.length !== 2) next = g.box;
          g.m = boxToBox(g.box, next);
          resizePreview(g, g.items);
          return;
        }
        if (g.kind === "end") {
          const item = g.item;
          const p = item.payload as Ends;
          const dx = point[0] - g.start[0];
          const dy = point[1] - g.start[1];
          if (g.point === p[g.end] && Math.hypot(dx, dy) * camera.get().z <= (DRAG_SLOP[pointerType] ?? 4)) return;
          const anchor = g.end === "from" ? p.to : p.from;
          const [x, y] = p[g.end];
          const moved = shapeFromDrag("line", anchor, [x + dx, y + dy], shiftHeld.current) as { to: Point };
          g.point = moved.to;
          const shown = patched(item, { [g.end]: g.point });
          showPreview({ items: [shown] });
          const q = shown.payload as Ends;
          overlay.set({ ...overlay.get(), ends: [q.from, q.to] });
          return;
        }
        if (g.kind === "create") {
          const [sx, sy] = local(last);
          const [ax, ay] = [(g.start[0] - camera.get().x) * camera.get().z, (g.start[1] - camera.get().y) * camera.get().z];
          if (!g.moved && Math.hypot(sx - ax, sy - ay) <= (DRAG_SLOP[pointerType] ?? 4)) return;
          g.moved = true;
          g.end = point;
          createPreview(g);
        }
      },
      end() {
        const g = gesture.current;
        gesture.current = null;
        setPanning(false);
        if (!g) return;
        const scopeId = latest.current.boardId;
        if (!scopeId) {
          if (g.kind === "ink") {
            setNotice({ text: t("ink.notSaved") });
            live.release();
          }
          return;
        }
        const { styles } = latest.current;
        switch (g.kind) {
          case "pan":
            return;
          case "erase": {
            const all = store.getItems(scopeId);
            const targets = [...g.targets.values()];
            const op =
              g.mode === "stroke"
                ? eraseWhole(targets)
                : erasePart(
                    all,
                    targets.map((item) => ({ item, pieces: g.cuts.get(item.id)! })),
                  );
            if (g.skipped) setNotice({ text: t("whiteboard.preciseEraseScaled") });
            if (op) {
              record(
                { mutations: op.mutations, entry: entryOfMutations(ids, op.mutations, (id) => g.targets.get(id)) },
                { kind: "erase", scopeId, mode: g.mode, radius: g.radius, path: g.path },
              );
            }
            gestureHidden.current = new Set();
            pushHidden();
            tilesLayer.current?.setReplaced(new Map());
            return;
          }
          case "ink": {
            const started = performance.now();
            const stroke = finishStroke(g.samples, g.style, { tolerance: simplifyTolerance(camera.get().z), t0: g.t0 });
            if (!stroke) return live.release();
            const all = store.getItems(scopeId);
            try {
              record(createItems(ids, scopeId, all, [{ type: "stroke", payload: strokePayload(stroke) }]), undefined, g.recovery);
            } catch {
              setNotice({ text: t("ink.notSaved") });
              return live.release();
            }
            const layer = tilesLayer.current;
            const done = () => {
              if (gesture.current?.kind !== "ink") live.release();
              if (import.meta.env.DEV) performance.measure("whiteboard:commit", { start: started, duration: performance.now() - started });
            };
            if (layer) layer.whenRendered(done);
            else done();
            return;
          }
          case "press": {
            const hit = g.hit ? store.getItem(g.hit) : null;
            const now = performance.now();
            const click = lastClick.current;
            const double = !!click && now - click.at < DOUBLE_MS && Math.hypot(click.x - g.screen[0], click.y - g.screen[1]) < 12;
            lastClick.current = { at: now, x: g.screen[0], y: g.screen[1] };
            if (hit) {
              const wasAlone = g.before.length === 1 && g.before[0] === hit.id;
              if (g.shift) {
                if (g.before.includes(hit.id)) setSelection(g.before.filter((id) => id !== hit.id));
              } else if (wasAlone && (hit.type === "text" || hit.type === "sticky")) {
                // A click (or tap) on the note or text already selected alone writes in it.
                startEditing(hit);
              } else if (g.before.includes(hit.id) && g.before.length > 1) setSelection([hit.id]);
              else if (double && (hit.type === "text" || hit.type === "sticky")) startEditing(hit);
              return;
            }
            if (double && !g.shift && !g.inFrame) {
              // A double click on the empty board starts a text box there.
              lastClick.current = null;
              const size = styles.text.size;
              setEditing({
                kind: "text",
                id: null,
                rev: 0,
                payload: { x: round(g.start[0]), y: round(g.start[1] - (size * 1.2) / 2), text: "", size, color: styles.text.color },
                initial: "",
              });
            }
            return;
          }
          case "marquee":
            overlay.set({ ...overlay.get(), marquee: null });
            return;
          case "move": {
            const dx = round(g.dx);
            const dy = round(g.dy);
            if (dx || dy) record(moveItems(ids, g.items, dx, dy, invalidGesture));
            overlay.set({ ...overlay.get(), transform: null });
            settlePreview();
            return;
          }
          case "resize": {
            if (g.m.some((v, i) => v !== IDENTITY[i])) {
              const updates = g.items.map((item) => ({ item, patch: resizePatch(g, item) }));
              if (updates.some(({ patch }) => !patch)) invalidGesture();
              else
                record(
                  updateItems(
                    ids,
                    updates.map(({ item, patch }) => ({ item, patch: patch! })),
                  ),
                );
            }
            overlay.set({ ...overlay.get(), transform: null });
            settlePreview();
            return;
          }
          case "end": {
            const original = (g.item.payload as Ends)[g.end];
            if (original[0] !== g.point[0] || original[1] !== g.point[1]) record(updateItems(ids, [{ item: g.item, patch: { [g.end]: g.point } }]));
            settlePreview();
            return;
          }
          case "create": {
            overlay.set({ ...overlay.get(), marquee: null });
            if (g.what === "text") {
              clearPreview();
              const size = styles.text.size;
              const width = g.moved ? round(Math.max(size, Math.abs(g.end[0] - g.start[0]))) : undefined;
              const payload: TextPayload = {
                x: round(g.moved ? Math.min(g.start[0], g.end[0]) : g.start[0]),
                y: round(g.start[1] - (g.moved ? 0 : (size * 1.2) / 2)),
                text: "",
                size,
                color: styles.text.color,
              };
              if (width) payload.width = width;
              setEditing({ kind: "text", id: null, rev: 0, payload, initial: "" });
              setTool("select");
              return;
            }
            let payload: Record<string, unknown>;
            if (g.what === "sticky") {
              const side = STICKY_DEFAULT_SIDE;
              const rect = g.moved
                ? (shapeFromDrag("rect", g.start, g.end, shiftHeld.current) as { rect: number[] }).rect
                : [round(g.start[0] - side / 2), round(g.start[1] - side / 2), side, side];
              if (rect[2]! < 40) rect[2] = 40;
              if (rect[3]! < 40) rect[3] = 40;
              payload = { rect, text: "", color: styles.sticky.color };
              if (styles.sticky.size !== 20) payload.size = styles.sticky.size;
            } else {
              const kind = styles.shape.kind;
              const [w, h] = SHAPE_DEFAULT;
              const end: Point = g.moved
                ? g.end
                : kind === "line" || kind === "arrow"
                  ? [g.start[0] + w, g.start[1]]
                  : [g.start[0] + w / 2, g.start[1] + h / 2];
              const start: Point = g.moved || kind === "line" || kind === "arrow" ? g.start : [g.start[0] - w / 2, g.start[1] - h / 2];
              payload = { shape: kind, ...shapeFromDrag(kind, start, end, shiftHeld.current), ...shapeStyle(styles) };
            }
            const action = createItems(ids, scopeId, store.getItems(scopeId), [{ type: g.what, payload }]);
            if (!record(action)) {
              clearPreview();
              return;
            }
            const created = action.created[0]!;
            setSelection([created.id]);
            setTool("select");
            settlePreview();
            if (g.what === "sticky") {
              const made = store.getItem(created.id);
              if (made) startEditing(made);
            }
            return;
          }
        }
      },
      cancel() {
        const g = gesture.current;
        gesture.current = null;
        setPanning(false);
        if (!g) return;
        if (g.kind === "ink") live.release();
        if (g.kind === "erase") tilesLayer.current?.setReplaced(new Map());
        if (g.kind === "marquee" || g.kind === "move" || g.kind === "resize" || g.kind === "end" || g.kind === "create") {
          overlay.set({ ...overlay.get(), marquee: null, transform: null });
          clearPreview();
          setVersion((v) => v + 1);
        }
        gestureHidden.current = new Set();
        pushHidden();
      },
      pan(dx, dy) {
        const cam = camera.get();
        camera.set({ ...cam, x: cam.x - dx / cam.z, y: cam.y - dy / cam.z });
      },
      zoom(factor, clientX, clientY) {
        const [sx, sy] = local({ clientX, clientY });
        camera.set(zoomAround(camera.get(), camera.get().z * factor, sx, sy));
      },
      hover(clientX, clientY) {
        const [sx, sy] = local({ clientX, clientY });
        pointerAt.current = toWorld(camera.get(), sx, sy);
        const { tools, tool, editable } = latest.current;
        showCursor(clientX, clientY, editable && tool === "eraser" && !spaceHeld.current ? tools.eraser.size : null);
        if (!editable || tool !== "select" || spaceHeld.current) return;
        const handle = handleAt(sx, sy);
        el.style.cursor = handle ? ("handle" in handle ? RESIZE_CURSORS[handle.handle] : "move") : itemAt(...pointerAt.current) ? "move" : "default";
      },
      hoverEnd() {
        if (!gesture.current) showCursor(0, 0, null);
      },
    });
    inputRef.current = input;

    // Wheel without Ctrl: two-finger scroll on a trackpad, or a mouse wheel, moves the board (Ctrl + wheel and pinch
    // zoom, in the ink input).
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? sizeRef.current.height : 1;
      let dx = e.deltaX * k;
      let dy = e.deltaY * k;
      if (e.shiftKey && !dx) [dx, dy] = [dy, 0];
      const cam = camera.get();
      camera.set({ ...cam, x: cam.x + dx / cam.z, y: cam.y + dy / cam.z });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    // Modifier keys as the pointer saw them.
    const onPointer = (e: PointerEvent) => {
      shiftHeld.current = e.shiftKey;
    };
    el.addEventListener("pointerdown", onPointer, { capture: true });
    el.addEventListener("pointermove", onPointer, { capture: true });
    return () => {
      input.detach();
      stopLiveCamera();
      inputRef.current = null;
      live.release();
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointer, { capture: true });
      el.removeEventListener("pointermove", onPointer, { capture: true });
      showCursor(0, 0, null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, store, policy, index, camera, overlay, ids]);

  // The eraser's cursor goes with the eraser; a tool change drops a drawing in progress.
  useEffect(() => {
    if (tool !== "eraser") showCursor(0, 0, null);
    const el = viewportRef.current;
    if (el && tool !== "select") el.style.cursor = "";
  }, [tool, showCursor]);

  // ---- Keyboard ----

  const [spaceDown, setSpaceDown] = useState(false);
  useEffect(() => {
    const isOurs = () => {
      const root = rootRef.current;
      const active = document.activeElement;
      // Only the surface in use answers (a split view can show two).
      return !!root && !!active && root.contains(active) && !document.querySelector(".nt-pop");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || isTyping(e.target) || !isOurs()) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const { tools, editable } = latest.current;
      if (e.target instanceof Element && e.target.closest("button, a[href]") && (key === " " || key === "enter" || key.startsWith("arrow"))) return;
      if (key === " ") {
        e.preventDefault();
        if (!spaceHeld.current) {
          spaceHeld.current = true;
          setSpaceDown(true);
        }
        return;
      }
      if (mod && key === "z" && editable) {
        e.preventDefault();
        void (e.shiftKey ? history.redo(store) : history.undo(store));
        return;
      }
      if (mod && key === "y" && editable) {
        e.preventDefault();
        void history.redo(store);
        return;
      }
      if (mod && key === "a" && editable) {
        e.preventDefault();
        setTool("select");
        setSelection(index.list.map((i) => i.id));
        return;
      }
      if (mod && key === "d" && editable) {
        e.preventDefault();
        if (selectionRef.current.length) arrange("duplicate");
        return;
      }
      if (mod || e.altKey) return;
      if (e.shiftKey && e.code === "Digit1") return (e.preventDefault(), zoomToFit());
      if (e.shiftKey && e.code === "Digit0") return (e.preventDefault(), actualSize());
      if (key === "escape") {
        if (gesture.current) inputRef.current?.cancelStroke();
        else setSelection([]);
        return;
      }
      if (key === "+" || key === "=") return (e.preventDefault(), zoomTo(zoomStep(camera.get().z, 1)));
      if (key === "-") return (e.preventDefault(), zoomTo(zoomStep(camera.get().z, -1)));
      if (!editable) return;
      const hasSelection = selectionRef.current.length > 0;
      if (hasSelection && (key === "delete" || key === "backspace")) removeSelection();
      else if (hasSelection && key.startsWith("arrow")) {
        const step = e.shiftKey ? 10 : 1;
        nudge(key === "arrowleft" ? -step : key === "arrowright" ? step : 0, key === "arrowup" ? -step : key === "arrowdown" ? step : 0);
      } else if (hasSelection && key === "]") arrange("front");
      else if (hasSelection && key === "[") arrange("back");
      else if (hasSelection && key === "enter" && selectionRef.current.length === 1) {
        const item = store.getItem(selectionRef.current[0]!);
        if (item) startEditing(item);
      } else if (key === "v") chooseTool("select");
      else if (key === "p") chooseTool("pen");
      else if (key === "h") chooseTool("highlighter");
      else if (key === "e") {
        // E again switches between erasing whole strokes and parts of them, as in the Notebook.
        if (latest.current.tool === "eraser") setTools({ ...tools, eraser: { ...tools.eraser, mode: tools.eraser.mode === "stroke" ? "precise" : "stroke" } });
        else chooseTool("eraser");
      } else if (key === "t") chooseTool("text");
      else if (key === "s") chooseTool("sticky");
      else if (key === "r" || key === "o" || key === "l" || key === "a") {
        const kind = key === "r" ? "rect" : key === "o" ? "ellipse" : key === "l" ? "line" : "arrow";
        setStyles({ ...latest.current.styles, shape: { ...latest.current.styles.shape, kind } });
        chooseTool("shape");
      } else if (/^[1-4]$/.test(key) && isInkTool(latest.current.tool)) {
        const inkTool = latest.current.tool as "pen" | "highlighter" | "eraser";
        const value = widthsOf(inkTool)[Number(key) - 1];
        if (value === undefined) return;
        if (inkTool === "eraser") setTools({ ...tools, eraser: { ...tools.eraser, size: value } });
        else setTools({ ...tools, [inkTool]: { ...tools[inkTool], width: value } });
      } else return;
      e.preventDefault();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " " && spaceHeld.current) {
        spaceHeld.current = false;
        setSpaceDown(false);
      }
    };
    const onBlur = () => {
      spaceHeld.current = false;
      setSpaceDown(false);
    };

    // Copy, cut and paste: the browser's own events, for the system clipboard (and so that a text field keeps its own).
    const onCopy = (e: ClipboardEvent, cut: boolean) => {
      if (isTyping(e.target) || !isOurs() || !e.clipboardData) return;
      const chosen = selectedItems();
      const clip = makeClip(chosen, (item) => itemBox(item, canvasMeasure));
      if (!clip) return;
      e.preventDefault();
      const text = clipText(chosen, (item) => itemBox(item, canvasMeasure));
      e.clipboardData.setData(CLIP_TYPE, clipJson(clip));
      e.clipboardData.setData("text/html", clipHtml(clip, text));
      e.clipboardData.setData("text/plain", text);
      if (cut && latest.current.editable) removeSelection();
    };
    const onPaste = (e: ClipboardEvent) => {
      if (isTyping(e.target) || !isOurs() || !e.clipboardData || !latest.current.editable || !boardId) return;
      const data = e.clipboardData;
      const clip = parseClip(data.getData(CLIP_TYPE)) ?? clipFromHtml(data.getData("text/html"));
      const { width, height } = sizeRef.current;
      const [cx, cy] = pointerAt.current ?? toWorld(camera.get(), width / 2, height / 2);
      let made: { type: string; payload: SurfaceItem["payload"] }[] = [];
      if (clip) {
        made = placeClip(clip, cx, cy);
        if (made.length !== clip.items.length) return invalidGesture();
      } else {
        const text = data.getData("text/plain");
        const payload = text ? textFromPaste(text, cx, cy, canvasMeasure, latest.current.styles.text) : null;
        if (payload) made = [{ type: "text", payload }];
      }
      if (!made.length) return;
      e.preventDefault();
      const action = createItems(ids, boardId, items(), made);
      if (!record(action)) return;
      setTool("select");
      setSelection(action.created.map((i) => i.id));
    };
    const copy = (e: ClipboardEvent) => onCopy(e, false);
    const cut = (e: ClipboardEvent) => onCopy(e, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    document.addEventListener("copy", copy);
    document.addEventListener("cut", cut);
    document.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("copy", copy);
      document.removeEventListener("cut", cut);
      document.removeEventListener("paste", onPaste);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    history,
    store,
    index,
    ids,
    boardId,
    camera,
    arrange,
    removeSelection,
    nudge,
    chooseTool,
    setTools,
    setStyles,
    setTool,
    setSelection,
    startEditing,
    zoomTo,
    zoomToFit,
    actualSize,
    record,
    invalidGesture,
  ]);

  // ---- Printing ----

  const printing = useRef<(() => void) | null>(null);
  useEffect(() => {
    // The browser's own Print (Ctrl+P) gets the board too, made on the spot.
    const before = () => {
      if (!printing.current) printing.current = preparePrint(index.list, index.contentBounds());
    };
    const after = () => {
      printing.current?.();
      printing.current = null;
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
      after();
    };
  }, [index]);
  const print = useCallback(() => {
    printing.current?.();
    printing.current = preparePrint(index.list, index.contentBounds());
    window.print();
  }, [index]);

  // ---- View ----

  const selectionStyle = useMemo((): SelectionStyle | null => {
    if (!selection.length) return null;
    const chosen = selection.map((id) => store.getItem(id)).filter((i): i is SurfaceItem => !!i);
    const s: SelectionStyle = { count: chosen.length, texts: 0, stickies: 0, closed: 0, lines: 0 };
    const colors = new Set<string>();
    const sizes = new Set<number>();
    const widths = new Set<number>();
    const fills = new Set<string | null>();
    for (const item of chosen) {
      if (!canTransform(item)) continue;
      const p = item.payload as Record<string, unknown>;
      if (item.type === "text") {
        s.texts++;
        colors.add(String(p.color));
        sizes.add(p.size as number);
      } else if (item.type === "sticky") {
        s.stickies++;
        colors.add(String(p.color));
        sizes.add(stickySize(p as StickyPayload));
      } else if (item.type === "shape") {
        const q = p as ShapePayload;
        if (q.shape === "rect" || q.shape === "ellipse") {
          s.closed++;
          fills.add(q.fill ?? null);
        } else s.lines++;
        colors.add(String(q.stroke?.color));
        widths.add(q.stroke?.width);
      }
    }
    const only = <T,>(set: Set<T>) => (set.size === 1 ? [...set][0] : undefined);
    s.color = only(colors);
    s.size = only(sizes);
    s.width = only(widths);
    s.fill = only(fills);
    return s;
    // `version`: the selected items' styles change with the store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, version, store]);

  const toolbar = (
    <WhiteboardToolbar
      editable={editable}
      narrow={narrow}
      wide={wide}
      tool={tool}
      onTool={chooseTool}
      tools={tools}
      onTools={setTools}
      styles={styles}
      onStyles={setStyles}
      selection={tool === "select" ? selectionStyle : null}
      onSelectionStyle={restyle}
      onArrange={arrange}
      canUndo={canUndo}
      canRedo={canRedo}
      onUndo={() => void history.undo(store)}
      onRedo={() => void history.redo(store)}
      camera={camera}
      onZoom={(z) => zoomTo(z)}
      onFit={zoomToFit}
      onActualSize={actualSize}
      status={status}
      onPrint={print}
    />
  );

  const readOnlyText = !mayEdit
    ? status.readOnlyReason === "locked"
      ? t("whiteboard.readOnlyLocked")
      : publicView || status.readOnlyReason === "public"
        ? t("whiteboard.readOnlyPublic")
        : t("whiteboard.readOnlyRole")
    : null;

  const cursor =
    !editable || tool === "hand" || spaceDown
      ? panning
        ? "grabbing"
        : "grab"
      : tool === "eraser"
        ? "none"
        : tool === "text"
          ? "text"
          : tool === "select"
            ? "default"
            : "crosshair";

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 w-full flex-col bg-white dark:bg-zinc-900" data-whiteboard={pageId}>
      {mayEdit && <StorageLimitNotice store={store} status={status} workspaceId={workspaceId} />}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div
          ref={viewportRef}
          className="absolute inset-0 overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-neutral-400/60 print:hidden"
          style={{
            touchAction: "none",
            WebkitTouchCallout: "none",
            userSelect: "none",
            cursor,
            overscrollBehavior: "contain",
            background: dark ? "#18181b" : "#ffffff",
          }}
          tabIndex={0}
          role="region"
          aria-label={t("whiteboard.label", { count: index.size })}
          aria-roledescription={t("whiteboard.board")}
          data-whiteboard-viewport
        >
          <div ref={tilesRef} className="absolute inset-0" />
          <canvas ref={previewRef} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden />
          <canvas ref={liveRef} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden />
          <SelectionOverlay camera={camera} state={overlay} />
        </div>
        {editable && editing && <TextEditor key={editing.id ?? "new"} editing={editing} camera={camera} dark={dark} onDone={finishEditing} />}
        {(!boardId || !ready) && (
          <div className="absolute inset-0 flex items-center justify-center p-8 text-sm text-neutral-500" role="status">
            {boardId || !store.isReady() ? t("whiteboard.loading") : t("whiteboard.missing")}
          </div>
        )}
        {ready && editable && index.size === 0 && !editing && (
          <div className="pointer-events-none absolute inset-x-0 top-1/3 flex justify-center px-6 text-center text-sm text-neutral-400 dark:text-neutral-500 print:hidden">
            {t("whiteboard.empty")}
          </div>
        )}
        {toolbar}
        {readOnlyText && (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center print:hidden">
            <div className="flex w-fit max-w-[90%] items-center gap-2 rounded-full bg-white/90 px-3 py-1 text-xs text-neutral-600 shadow-sm ring-1 ring-black/5 dark:bg-neutral-900/90 dark:text-neutral-300 dark:ring-white/10">
              {readOnlyText}
            </div>
          </div>
        )}
        <span className="sr-only" role="status" aria-live="polite">
          {selection.length ? t("whiteboard.selected", { count: selection.length }) : ""}
        </span>
      </div>
      <div
        ref={cursorRef}
        className="pointer-events-none fixed top-0 left-0 z-30 rounded-full border border-neutral-500/80 bg-white/30 shadow-[0_0_0_1px_rgba(255,255,255,0.7)]"
        style={{ display: "none" }}
        aria-hidden
      />
      {notice && (
        <div className="pointer-events-none absolute inset-x-0 bottom-16 z-30 flex justify-center px-4 print:hidden" role="status" aria-live="polite">
          <div className="pointer-events-auto flex max-w-md items-center gap-3 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm shadow-lg dark:border-neutral-700 dark:bg-neutral-900">
            <span>{notice.text}</span>
          </div>
        </div>
      )}
    </div>
  );
}

const shapeStyle = (styles: ObjectStyles) => {
  const { kind, color, width, fill } = styles.shape;
  return { stroke: { color, width }, ...(fill && (kind === "rect" || kind === "ellipse") ? { fill } : {}) };
};
