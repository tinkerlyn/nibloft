import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { t } from "@nibloft/shared";
import { canonicalJson, derivedItemId, type Position, type Stroke } from "@nibloft/surface";
import { boundsIntersect, supportsPreciseErase } from "../bounds";
import { sheetAddedEntry, sheetChangedEntry, sheetDeletedEntry, itemsEntry, replacePatch, UndoHistory } from "../history";
import { uuidv7 } from "../ids";
import { inkCache } from "../ink/cache";
import { finishStroke, simplifyTolerance, strokePayload, type InkSample, type StrokeStyle } from "../ink/capture";
import { erasePart, eraseFrom, eraseWhole, strokeTouched } from "../ink/erase";
import { attachInkInput, type InkInput, type RawSample } from "../ink/input";
import type { LayerRenderInfo } from "../ink/layer";
import { InputPolicy } from "../ink/policy";
import { readTools, saveTools, widthsOf, type ToolSettings } from "../ink/tools";
import { keyAfter, keyBetweenLoose } from "../order";
import { liveSheets, sameSheets, useSurfaceScopes, useSurfaceStatus, type CommitFailure, type SurfaceStore } from "../store";
import { StorageLimitNotice } from "../StorageLimitNotice";
import type { Bounds, NewItem, SurfaceItem, SurfaceMutation, SurfaceScope } from "../types";
import { columnLayout, currentSheet, nearSheets, scaleFor, SHEET_HEADER, clampScale, zoomStep, sheetHeight, type ZoomMode } from "./layout";
import { DEFAULT_PAPER, paperOf, SHEET_SIZES, SHEET_WIDTH, type PaperKind } from "./paper";
import { preparePrint, preparePrintMessage, whenLoaded } from "./print";
import { Sheet, type SheetHandle } from "./Sheet";
import type { SheetActions } from "./SheetMenu";
import { SheetStrip } from "./Thumbnails";
import { NotebookToolbar } from "./Toolbar";

export interface NotebookSurfaceProps {
  pageId: string;
  /** The page's space, to show the person's storage next to a refusal. */
  workspaceId?: string;
  store: SurfaceStore;
  /** Whether the person may write (the page's role and lock). */
  canEdit: boolean;
  /**
   * Where a host frame wants the toolbar, such as an element of its title bar: the toolbar is portalled into it.
   * Absent, the surface shows its toolbar above the sheets; null means the host's element is not mounted yet, and no
   * toolbar shows until it is.
   */
  toolbarSlot?: HTMLElement | null;
  /** A public link: read-only, with nothing that needs an account. */
  publicView?: boolean;
}

type Gesture =
  | { kind: "ink"; handle: SheetHandle; samples: InkSample[]; style: StrokeStyle; t0: number; stroke: Omit<Stroke, "points">; recovery?: ReturnType<NonNullable<SurfaceStore["beginInkRecovery"]>> }
  | {
      kind: "erase";
      handle: SheetHandle;
      mode: "stroke" | "precise";
      radius: number;
      path: Position[];
      touched: Map<string, SurfaceItem>;
      cuts: Map<string, Stroke[]>;
    };

interface Notice {
  text: string;
  action?: { label: string; run: () => void };
}

/** Room under the last sheet for its "Add a sheet" button. */
const ADD_SPACE = 64;
const STRIP_KEY = "nibloft-notebook-strip";
const DARK_PAPER_KEY = "nibloft-notebook-dark-paper";

const NO_PERMISSION = new Set(["read_only", "forbidden", "role", "locked", "read_only_token", "token_read_only", "public", "access", "session"]);
const INVALID = new Set(["invalid_input", "invalid_stroke", "unsupported_item_type", "bad_origin", "request_error", "operation_id_reused"]);
const NOT_READY = new Set(["scope_not_ready", "not_ready"]);

/** Why a change (or an undo) did not apply, in the person's words: each reason asks for something different. */
function failureText(result: CommitFailure["result"], undo = false): string {
  const { error } = result;
  if (error === "limit_exceeded") return t("notebook.full");
  if (error === "too_large" || error === "payload_too_large") return t("surfaceSync.tooLarge");
  if (NO_PERMISSION.has(error)) return t("surfaceSync.noPermission");
  if (INVALID.has(error)) return t("surfaceSync.invalid");
  if (NOT_READY.has(error)) return t("surfaceSync.notReady");
  if (result.outcome === "conflict" || error === "dependency_failed" || error === "not_found") {
    if (!undo) return t("ink.notSaved");
    return error.startsWith("scope_") ? t("surfaceSync.undoSheetChanged") : t("ink.undoDropped");
  }
  return t("surfaceSync.keptForReview");
}

const readFlag = (key: string): boolean | null => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? null : v === "1";
  } catch {
    return null;
  }
};
const writeFlag = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Kept for this visit.
  }
};

const subscribeTheme = (notify: () => void) => {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
};
const useDarkTheme = () => useSyncExternalStore(subscribeTheme, () => document.documentElement.classList.contains("dark"));

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");

const sameEraseTarget = (before: SurfaceItem, current: SurfaceItem | undefined) =>
  current?.rev === before.rev &&
  current.order === before.order &&
  (current.payload === before.payload || canonicalJson(current.payload) === canonicalJson(before.payload));

/**
 * A Notebook page's surface: fixed-size sheets one under the other, written on with a pen, a finger or a mouse.
 * Everything it changes goes through the store as the sync contract's operations; it holds no content of its own.
 */
export default function NotebookSurface({ pageId, workspaceId, store, canEdit, toolbarSlot, publicView = false }: NotebookSurfaceProps) {
  const scopes = useSurfaceScopes(store);
  const status = useSurfaceStatus(store);
  const ready = useSyncExternalStore(
    (notify) => store.subscribe(notify),
    () => store.isReady(),
  );
  const sheetsRef = useRef<readonly SurfaceScope[]>([]);
  const sheets = useMemo(() => {
    const next = liveSheets(scopes);
    if (!sameSheets(sheetsRef.current, next)) sheetsRef.current = next;
    return sheetsRef.current;
  }, [scopes]);
  const editable = canEdit && !publicView && status.state !== "readOnly";

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [tools, setToolsState] = useState<ToolSettings>(readTools);
  const [zoom, setZoom] = useState<{ mode: ZoomMode; custom: number }>({ mode: "auto", custom: 1 });
  const narrow = size.width > 0 && size.width < 640;
  const [stripPref, setStripPref] = useState<boolean | null>(() => readFlag(STRIP_KEY));
  const stripOpen = stripPref ?? !narrow;
  const darkTheme = useDarkTheme();
  const [darkPaperPref, setDarkPaperPref] = useState(() => readFlag(DARK_PAPER_KEY) ?? false);
  const dark = darkTheme && darkPaperPref;
  const [notice, setNotice] = useState<Notice | null>(null);
  const history = useMemo(
    () =>
      new UndoHistory({
        onDropped: (result) => {
          if (result.error !== "storage_limit") setNotice({ text: failureText(result, true) });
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

  const columnWidth = size.width;
  const scale = scaleFor(zoom.mode, zoom.custom, columnWidth || 800);
  // The bitmaps follow the zoom a moment after it settles; meanwhile they are stretched, which a gesture hides.
  const [renderScale, setRenderScale] = useState(scale);
  // The first measurement of the column is no gesture: the sheets are drawn at its scale at once, not stretched
  // from the guess made before it and then drawn twice.
  const [measured, setMeasured] = useState(false);
  if (!measured && columnWidth > 0) {
    setMeasured(true);
    setRenderScale(scale);
  }
  useEffect(() => {
    if (renderScale === scale) return;
    const timer = window.setTimeout(() => setRenderScale(scale), 160);
    return () => window.clearTimeout(timer);
  }, [scale, renderScale]);

  const layout = useMemo(() => columnLayout(sheets, scale, columnWidth || 800), [sheets, scale, columnWidth]);
  const near = nearSheets(layout.boxes, scroll.top, size.height || 800);
  const current = Math.min(currentSheet(layout.boxes, scroll.top, size.height || 800), Math.max(0, sheets.length - 1));

  const inputRef = useRef<InkInput | null>(null);
  const setTools = useCallback((next: ToolSettings) => {
    if (latest.current.tools.tool !== next.tool || latest.current.tools.eraser.mode !== next.eraser.mode) inputRef.current?.cancelStroke();
    setToolsState(next);
    saveTools(next);
  }, []);

  // The notebook always has a sheet. The server makes the first one with the page (docs/SURFACE_SYNC.md, "Pages,
  // scopes and items"); a store without any (the memory store, a page made before that rule) gets it from here.
  const creatingFirst = useRef(false);
  useEffect(() => {
    if (!ready || sheets.length || !editable || creatingFirst.current) return;
    if (scopes.some((s) => s.kind === "sheet" && s.deletedAt)) return;
    creatingFirst.current = true;
    void store.commit([{ op: "addScope", scope: { id: uuidv7(), kind: "sheet", order: keyAfter(null), height: SHEET_SIZES.a4, paper: DEFAULT_PAPER } }]);
  }, [store, ready, sheets.length, scopes, editable]);

  // Size of the column, and where it is scrolled (once per frame).
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const measure = () => setSize((s) => (s.width === el.clientWidth && s.height === el.clientHeight ? s : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        setScroll((s) => (s.top === el.scrollTop && s.left === el.scrollLeft ? s : { top: el.scrollTop, left: el.scrollLeft }));
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, []);

  useEffect(() => {
    const off = store.onFailure((failure) => {
      if (failure.result.error !== "closed" && failure.result.error !== "storage_limit") setNotice({ text: failureText(failure.result) });
    });
    return off;
  }, [store]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), notice.action ? 7000 : 4500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // ---- Sheets on screen ----

  const handles = useRef(new Map<string, SheetHandle>());
  const register = useCallback((id: string, handle: SheetHandle | null) => {
    if (handle) handles.current.set(id, handle);
    else handles.current.delete(id);
  }, []);

  const visibleOf = (index: number): Bounds | null => {
    const box = layout.boxes[index];
    if (!box) return null;
    const grid = 25;
    const v: Bounds = [
      Math.floor((scroll.left - box.left) / scale / grid) * grid,
      Math.floor((scroll.top - box.top) / scale / grid) * grid,
      Math.ceil((scroll.left + size.width - box.left) / scale / grid) * grid,
      Math.ceil((scroll.top + size.height - box.top) / scale / grid) * grid,
    ];
    const clipped: Bounds = [Math.max(0, v[0]), Math.max(0, v[1]), Math.min(SHEET_WIDTH, v[2]), Math.min(sheetHeight(sheets[index]!), v[3])];
    return clipped[0] < clipped[2] && clipped[1] < clipped[3] ? clipped : null;
  };

  const onRender = useCallback((_id: string, info: LayerRenderInfo) => {
    if (import.meta.env.DEV) performance.measure(`notebook:${info.kind}`, { start: performance.now() - info.ms, duration: info.ms, detail: info });
  }, []);

  // ---- Zoom, kept around a point ----

  const anchor = useRef<{ index: number; u: number; v: number; dx: number; dy: number } | null>(null);
  const pendingScale = useRef<number | null>(null);
  const zoomTo = useCallback(
    (next: number | "fit-width", around?: { clientX: number; clientY: number }) => {
      const el = scrollerRef.current;
      if (!el) return;
      pendingScale.current = next === "fit-width" ? null : clampScale(next);
      const rect = el.getBoundingClientRect();
      const dx = (around?.clientX ?? rect.left + rect.width / 2) - rect.left;
      const dy = (around?.clientY ?? rect.top + rect.height / 3) - rect.top;
      const y = el.scrollTop + dy;
      const x = el.scrollLeft + dx;
      let index = layout.boxes.findIndex((b) => y < b.top + b.height + SHEET_HEADER);
      if (index < 0) index = layout.boxes.length - 1;
      const box = layout.boxes[index];
      if (box) anchor.current = { index, u: (x - box.left) / scale, v: (y - box.top) / scale, dx, dy };
      setZoom((z) => (next === "fit-width" ? { mode: "fit-width", custom: z.custom } : { mode: "custom", custom: clampScale(next) }));
    },
    [layout, scale],
  );
  useLayoutEffect(() => {
    const a = anchor.current;
    const el = scrollerRef.current;
    pendingScale.current = null;
    if (!a || !el) return;
    anchor.current = null;
    const box = layout.boxes[a.index];
    if (!box) return;
    el.scrollLeft = box.left + a.u * scale - a.dx;
    el.scrollTop = box.top + a.v * scale - a.dy;
  }, [layout, scale, zoom]);

  // ---- Sheet operations ----

  const scrollToSheet = useCallback(
    (index: number) => {
      const box = layout.boxes[index];
      scrollerRef.current?.scrollTo({ top: Math.max(0, box ? box.top - SHEET_HEADER - 8 : 0), behavior: reducedMotion() ? "auto" : "smooth" });
    },
    [layout],
  );
  const pendingJump = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!pendingJump.current) return;
    const index = sheets.findIndex((s) => s.id === pendingJump.current);
    if (index < 0) return;
    pendingJump.current = null;
    scrollToSheet(index);
  }, [sheets, scrollToSheet]);

  const actions: SheetActions = useMemo(() => {
    const record = (mutations: SurfaceMutation[], entry: Parameters<UndoHistory["record"]>[2]) => void history.record(store, mutations, entry);
    return {
      insertAfter(index) {
        const before = sheets[index];
        const after = sheets[index + 1];
        const id = uuidv7();
        const paper = before?.paper ?? DEFAULT_PAPER;
        record(
          [
            {
              op: "addScope",
              scope: {
                id,
                kind: "sheet",
                order: keyBetweenLoose(before?.order ?? null, after?.order ?? null),
                height: before ? sheetHeight(before) : SHEET_SIZES.a4,
                paper,
              },
            },
          ],
          sheetAddedEntry(id),
        );
        pendingJump.current = id;
      },
      duplicate(index) {
        const source = sheets[index]!;
        if (!store.isScopeLoaded(source.id)) {
          store.loadScope(source.id);
          setNotice({ text: t("notebook.loading") });
          return;
        }
        const id = uuidv7();
        record(
          [
            {
              op: "duplicateScope",
              sourceId: source.id,
              id,
              order: keyBetweenLoose(source.order, sheets[index + 1]?.order ?? null),
              baseItemSeq: store.getScope(source.id)?.itemSeq ?? source.itemSeq,
            },
          ],
          sheetAddedEntry(
            id,
            store.getItems(source.id).map((item) => derivedItemId(id, item.id)),
          ),
        );
        pendingJump.current = id;
      },
      remove(index) {
        const sheet = sheets[index] && store.getScope(sheets[index].id);
        if (!sheet || sheets.length <= 1) return;
        const entry = sheetDeletedEntry(
          sheet.id,
          store.getItems(sheet.id).map((item) => item.id),
        );
        record([{ op: "deleteScope", id: sheet.id, baseRev: sheet.rev, baseItemSeq: sheet.itemSeq }], entry);
        setNotice({
          text: t("notebook.deleted", { index: index + 1 }),
          // The same step as Ctrl+Z: undoing one of them leaves nothing for the other to undo.
          action: { label: t("ink.undo"), run: () => void history.undoEntry(store, entry) },
        });
      },
      move(from, to) {
        const sheet = sheets[from];
        if (!sheet || to < 0 || to >= sheets.length || from === to) return;
        const others = sheets.filter((_, i) => i !== from);
        const order = keyBetweenLoose(others[to - 1]?.order ?? null, others[to]?.order ?? null);
        record([{ op: "updateScope", id: sheet.id, baseRev: sheet.rev, order }], sheetChangedEntry(sheet.id, { order: sheet.order }, { order }));
      },
      setPaper(index, kind: PaperKind) {
        const sheet = sheets[index];
        if (!sheet) return;
        const { kind: _kind, spacing: _spacing, margin, ...extensions } = sheet.paper ?? DEFAULT_PAPER;
        const paper = { ...extensions, ...paperOf(kind), ...(kind === "ruled" && margin !== undefined ? { margin } : {}) };
        if (canonicalJson(paper) === canonicalJson(sheet.paper)) return;
        record(
          [{ op: "updateScope", id: sheet.id, baseRev: sheet.rev, paper: replacePatch(sheet.paper, paper) }],
          sheetChangedEntry(sheet.id, { paper: sheet.paper }, { paper }),
        );
      },
    };
  }, [history, sheets, store]);

  const closeStrip = useCallback(() => {
    setStripPref(false);
    writeFlag(STRIP_KEY, false);
  }, []);
  const addSheet = useCallback(() => actions.insertAfter(sheets.length - 1), [actions, sheets.length]);

  // ---- Drawing ----

  const latest = useRef({ tools, scale, dark, editable, setTools });
  latest.current = { tools, scale, dark, editable, setTools };
  const policy = useMemo(() => new InputPolicy({ fingerDrawing: readTools().fingerDrawing, penSeen: readTools().penSeen }), []);
  policy.fingerDrawing = tools.fingerDrawing;
  const gesture = useRef<Gesture | null>(null);

  const showCursor = useCallback((clientX: number, clientY: number, radius: number | null) => {
    const el = cursorRef.current;
    if (!el) return;
    if (radius === null) {
      el.style.display = "none";
      return;
    }
    const d = radius * 2 * latest.current.scale;
    el.style.display = "block";
    el.style.width = el.style.height = `${d}px`;
    el.style.transform = `translate(${clientX - d / 2}px, ${clientY - d / 2}px)`;
  }, []);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || !editable) return;

    const sheetAt = (x: number, y: number): SheetHandle | null => {
      for (const handle of handles.current.values()) {
        const r = handle.paper.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return handle;
      }
      return null;
    };
    const toInk = (handle: SheetHandle, s: RawSample): InkSample => {
      const r = handle.paper.getBoundingClientRect();
      const k = SHEET_WIDTH / r.width;
      return { x: (s.clientX - r.left) * k, y: (s.clientY - r.top) * k, t: s.t, pressure: s.pressure, altitude: s.altitude, azimuth: s.azimuth };
    };

    const eraseAt = (g: Extract<Gesture, { kind: "erase" }>, points: Position[]) => {
      const scopeId = g.handle.id;
      const items = store.getItems(scopeId);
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
      for (const item of items) {
        if (item.type !== "stroke" || !boundsIntersect(item.bounds, box)) continue;
        const previous = g.touched.get(item.id);
        if (previous && (g.mode === "stroke" || !sameEraseTarget(previous, item))) continue;
        const entry = inkCache.get(item);
        if (!entry.stroke) continue;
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
            g.touched.set(item.id, item);
            changed = true;
          }
        } else {
          if (!supportsPreciseErase(entry.transform)) {
            setNotice({ text: t("surfaceSync.wholeErase") });
            continue;
          }
          const pieces = eraseFrom(entry.stroke, entry.transform, g.path, g.radius);
          if (pieces.length === 1 && pieces[0] === entry.stroke) continue;
          g.touched.set(item.id, item);
          g.cuts.set(item.id, pieces);
          changed = true;
        }
      }
      if (changed) {
        if (g.mode === "stroke") g.handle.layer.setHidden(new Set(g.touched.keys()));
        else g.handle.layer.setReplaced(new Map(g.cuts));
      }
    };

    const input = attachInkInput(el, policy, {
      start(sample, info) {
        const handle = sheetAt(sample.clientX, sample.clientY);
        if (!handle || !store.isScopeLoaded(handle.id)) return false;
        el.focus({ preventScroll: true });
        const { tools, dark } = latest.current;
        if (info.pointerType === "pen" && !tools.penSeen) latest.current.setTools({ ...tools, penSeen: true });
        const point = toInk(handle, sample);
        if (tools.tool === "eraser" || info.eraser) {
          const g: Gesture = { kind: "erase", handle, mode: tools.eraser.mode, radius: tools.eraser.size, path: [], touched: new Map(), cuts: new Map() };
          gesture.current = g;
          eraseAt(g, [point]);
          showCursor(sample.clientX, sample.clientY, g.radius);
          return true;
        }
        const tool = tools.tool;
        const style: StrokeStyle = { ink: tool, color: tools[tool].color, width: tools[tool].width, pressure: tool === "pen" && info.pointerType === "pen" };
        const t0 = Math.round(performance.timeOrigin + sample.t);
        const stroke = {
          ink: style.ink,
          color: style.color,
          width: style.width,
          blend: tool === "highlighter" ? ("multiply" as const) : ("normal" as const),
          t0,
        };
        handle.live.setViewport(handle.region, handle.pixelsPerUnit);
        handle.live.begin(stroke, dark);
        const g: Gesture = { kind: "ink", handle, samples: [point], style, t0, stroke, recovery: store.beginInkRecovery?.() };
        gesture.current = g;
        const preview = finishStroke(g.samples, style, { tolerance: 0, t0 });
        if (preview) handle.live.draw(preview.points);
        return true;
      },
      move(samples) {
        const g = gesture.current;
        if (!g) return;
        const handle = handles.current.get(g.handle.id);
        if (!handle) return inputRef.current?.cancelStroke();
        g.handle = handle;
        const points = samples.map((s) => toInk(g.handle, s));
        if (g.kind === "erase") {
          eraseAt(g, points);
          const last = samples[samples.length - 1]!;
          showCursor(last.clientX, last.clientY, g.radius);
          return;
        }
        g.samples.push(...points);
        const preview = finishStroke(g.samples, g.style, { tolerance: 0, t0: g.t0 });
        if (preview) g.handle.live.draw(preview.points);
      },
      end() {
        const g = gesture.current;
        gesture.current = null;
        if (!g) return;
        const scopeId = g.handle.id;
        const layer = g.handle.layer;
        if (g.kind === "erase") {
          const items = store.getItems(scopeId);
          const touched = [...g.touched.values()];
          // A remote change can land between the last preview and pointerup. One stale target invalidates the whole gesture.
          const sameTargets = touched.every((item) => sameEraseTarget(item, store.getItem(item.id)));
          const op = sameTargets
            ? g.mode === "stroke"
              ? eraseWhole(touched)
              : erasePart(
                  items,
                  touched.map((item) => ({ item, pieces: g.cuts.get(item.id)! })),
                )
            : null;
          if (!sameTargets) setNotice({ text: t("ink.notSaved") });
          if (op) void history.record(store, op.mutations, op.entry, { kind: "erase", scopeId, mode: g.mode, radius: g.radius, path: g.path });
          // The layer takes the new items before the preview goes, so that no frame shows the erased strokes again.
          layer.setItems(store.getItems(scopeId));
          layer.setHidden(new Set());
          layer.setReplaced(new Map());
          return;
        }
        const started = performance.now();
        const stroke = finishStroke(g.samples, g.style, { tolerance: simplifyTolerance(latest.current.scale), t0: g.t0 });
        const live = g.handle.live;
        if (!stroke) return live.clear();
        const items = store.getItems(scopeId);
        const item: NewItem = {
          id: uuidv7(),
          scopeId,
          type: "stroke",
          order: "",
          payload: { data: "" },
        };
        try {
          item.order = keyAfter(items[items.length - 1]?.order ?? null);
          item.payload = strokePayload(stroke);
        } catch {
          setNotice({ text: t("ink.notSaved") });
          return live.release();
        }
        void history.record(store, [{ op: "create", item }], itemsEntry([], [{ item, rev: 1 }]), undefined, g.recovery);
        layer.setItems(store.getItems(scopeId));
        layer.whenRendered(() => {
          if (gesture.current?.handle.live !== live || gesture.current.kind !== "ink") live.release();
          if (import.meta.env.DEV) performance.measure("notebook:commit", { start: started, duration: performance.now() - started });
        });
      },
      cancel() {
        const g = gesture.current;
        gesture.current = null;
        if (!g) return;
        if (g.kind === "ink") g.handle.live.release();
        else {
          g.handle.layer.setHidden(new Set());
          g.handle.layer.setReplaced(new Map());
        }
      },
      pan(dx, dy) {
        el.scrollLeft -= dx;
        el.scrollTop -= dy;
      },
      zoom(factor, clientX, clientY) {
        zoomRef.current((pendingScale.current ?? latest.current.scale) * factor, { clientX, clientY });
      },
      hover(clientX, clientY) {
        const { tools } = latest.current;
        showCursor(clientX, clientY, tools.tool === "eraser" && sheetAt(clientX, clientY) ? tools.eraser.size : null);
      },
      hoverEnd() {
        if (!gesture.current) showCursor(0, 0, null);
      },
    });
    inputRef.current = input;
    return () => {
      input.detach();
      inputRef.current = null;
      showCursor(0, 0, null);
    };
  }, [editable, store, policy, history, showCursor]);

  const zoomRef = useRef(zoomTo);
  zoomRef.current = zoomTo;

  // A tool change mid-stroke drops the stroke; the eraser's cursor goes with the eraser.
  useEffect(() => {
    if (tools.tool !== "eraser") showCursor(0, 0, null);
  }, [tools.tool, showCursor]);

  // ---- Keyboard ----

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTyping(e.target)) return;
      const root = rootRef.current;
      const active = document.activeElement;
      // Only the surface in use answers (a split view can show two).
      if (!root || !active || (!root.contains(active) && !toolbarSlot?.contains(active))) return;
      if (document.querySelector(".nt-pop")) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const { tools, editable } = latest.current;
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
      if (mod || e.altKey) return;
      if (key === "escape") return inputRef.current?.cancelStroke();
      if (key === "+" || key === "=") return zoomRef.current(zoomStep(latest.current.scale, 1));
      if (key === "-") return zoomRef.current(zoomStep(latest.current.scale, -1));
      if (key === "0") return zoomRef.current("fit-width");
      if (!editable) return;
      if (key === "p") setTools({ ...tools, tool: "pen" });
      else if (key === "h") setTools({ ...tools, tool: "highlighter" });
      else if (key === "e")
        // E again switches between erasing whole strokes and parts of them.
        setTools(
          tools.tool === "eraser"
            ? { ...tools, eraser: { ...tools.eraser, mode: tools.eraser.mode === "stroke" ? "precise" : "stroke" } }
            : { ...tools, tool: "eraser" },
        );
      else if (key === "n") addSheetRef.current();
      else if (/^[1-4]$/.test(key)) {
        const value = widthsOf(tools.tool)[Number(key) - 1];
        if (value === undefined) return;
        if (tools.tool === "eraser") setTools({ ...tools, eraser: { ...tools.eraser, size: value } });
        else setTools({ ...tools, [tools.tool]: { ...tools[tools.tool], width: value } });
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [history, store, setTools, toolbarSlot]);
  const addSheetRef = useRef(addSheet);
  addSheetRef.current = addSheet;

  // ---- Printing ----

  const printing = useRef<(() => void) | null>(null);
  useEffect(() => {
    // The browser's own Print (Ctrl+P) gets the sheets too, made on the spot.
    const before = () => {
      if (printing.current) return;
      const sheets = sheetsRef.current;
      // The browser's Print cannot wait for sheets still to be read: it prints a note rather than part of the notebook.
      printing.current = sheets.every((s) => store.isScopeLoaded(s.id)) ? preparePrint(sheets, store) : preparePrintMessage(t("notebook.printIncomplete"));
      for (const s of sheets) store.loadScope(s.id);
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
  }, [store]);
  const print = useCallback(async () => {
    setNotice({ text: t("notebook.preparingPrint") });
    await whenLoaded(
      store,
      sheets.map((s) => s.id),
    );
    if (!sheets.every((s) => store.isScopeLoaded(s.id))) {
      setNotice({ text: t("notebook.printIncomplete") });
      return;
    }
    printing.current?.();
    printing.current = preparePrint(sheets, store);
    setNotice(null);
    window.print();
  }, [sheets, store]);

  // ---- View ----

  // Made again only when what it shows changes: the column re-renders on every scrolled frame, the toolbar need not.
  const toolbar = useMemo(
    () => (
      <NotebookToolbar
        editable={editable}
        narrow={narrow}
        tools={tools}
        onTools={setTools}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={() => void history.undo(store)}
        onRedo={() => void history.redo(store)}
        onAddSheet={addSheet}
        scale={scale}
        zoomMode={zoom.mode}
        onZoom={(next) => zoomTo(next)}
        stripOpen={stripOpen}
        onStrip={() => {
          setStripPref(!stripOpen);
          writeFlag(STRIP_KEY, !stripOpen);
        }}
        status={status}
        onPrint={() => void print()}
        darkTheme={darkTheme}
        darkPaper={darkPaperPref}
        onDarkPaper={(value) => {
          setDarkPaperPref(value);
          writeFlag(DARK_PAPER_KEY, value);
        }}
      />
    ),
    [
      editable,
      narrow,
      tools,
      setTools,
      canUndo,
      canRedo,
      history,
      store,
      addSheet,
      scale,
      zoom.mode,
      zoomTo,
      stripOpen,
      status,
      print,
      darkTheme,
      darkPaperPref,
    ],
  );

  const readOnlyText =
    !editable && (publicView || !canEdit || status.state === "readOnly")
      ? status.readOnlyReason === "locked"
        ? t("notebook.readOnlyLocked")
        : publicView || status.readOnlyReason === "public"
          ? t("notebook.readOnlyPublic")
          : t("notebook.readOnlyRole")
      : null;

  const cursor = !editable ? "auto" : tools.tool === "eraser" ? "none" : "crosshair";

  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 w-full flex-col bg-neutral-100 dark:bg-neutral-950" data-notebook={pageId}>
      {toolbarSlot === undefined ? toolbar : toolbarSlot ? createPortal(toolbar, toolbarSlot) : null}
      {editable && <StorageLimitNotice store={store} status={status} workspaceId={workspaceId} />}
      <div className="relative flex min-h-0 flex-1">
        {stripOpen && sheets.length > 0 && (
          <SheetStrip
            sheets={sheets}
            current={current}
            store={store}
            dark={dark}
            editable={editable}
            narrow={narrow}
            onJump={scrollToSheet}
            onMove={actions.move}
            onClose={closeStrip}
            actions={editable ? actions : null}
          />
        )}
        <div
          ref={scrollerRef}
          className="relative min-h-0 min-w-0 flex-1 overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-neutral-400/60"
          style={{ touchAction: editable ? "none" : "auto", cursor, overscrollBehavior: "contain" }}
          tabIndex={0}
          role="region"
          aria-label={t("notebook.label", { count: sheets.length })}
          data-notebook-scroller
        >
          {!ready ? (
            <div className="p-8 text-center text-sm text-neutral-500" role="status">
              {t("notebook.loading")}
            </div>
          ) : (
            <div className="relative" style={{ width: layout.width, height: layout.height + (editable ? ADD_SPACE : 0) }}>
              {readOnlyText && (
                <div className="sticky top-2 z-10 mx-auto flex w-fit max-w-[90%] items-center gap-2 rounded-full bg-white/90 px-3 py-1 text-xs text-neutral-600 shadow-sm ring-1 ring-black/5 dark:bg-neutral-900/90 dark:text-neutral-300 dark:ring-white/10">
                  {readOnlyText}
                </div>
              )}
              {sheets.map((sheet, index) => (
                <Sheet
                  key={sheet.id}
                  scope={sheet}
                  index={index}
                  count={sheets.length}
                  box={layout.boxes[index]!}
                  near={index >= near.first && index <= near.last}
                  visible={index >= near.first && index <= near.last ? visibleOf(index) : null}
                  scale={scale}
                  renderScale={renderScale}
                  dark={dark}
                  store={store}
                  register={register}
                  onRender={onRender}
                  current={index === current}
                  actions={editable ? actions : null}
                />
              ))}
              {editable && sheets.length > 0 && (
                <button
                  type="button"
                  onClick={addSheet}
                  className="absolute flex items-center justify-center rounded-md border border-dashed border-neutral-300 text-sm text-neutral-500 outline-none hover:border-neutral-400 hover:bg-white/60 hover:text-neutral-800 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:border-neutral-700 dark:hover:bg-neutral-900 dark:hover:text-neutral-200 print:hidden"
                  style={{
                    top: layout.height - 8,
                    left: layout.boxes[0]!.left,
                    width: layout.boxes[0]!.width,
                    height: 44,
                  }}
                >
                  + {t("notebook.addSheet")}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      <div
        ref={cursorRef}
        className="pointer-events-none fixed top-0 left-0 z-30 rounded-full border border-neutral-500/80 bg-white/30 shadow-[0_0_0_1px_rgba(255,255,255,0.7)]"
        style={{ display: "none" }}
        aria-hidden
      />
      {notice && (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center px-4 print:hidden" role="status" aria-live="polite">
          <div className="pointer-events-auto flex max-w-md items-center gap-3 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm shadow-lg dark:border-neutral-700 dark:bg-neutral-900">
            <span>{notice.text}</span>
            {notice.action && (
              <button
                type="button"
                className="rounded px-1.5 py-0.5 font-medium text-blue-600 outline-none hover:bg-blue-50 focus-visible:ring-2 focus-visible:ring-blue-400 dark:text-blue-400 dark:hover:bg-blue-950"
                onClick={() => {
                  notice.action!.run();
                  setNotice(null);
                }}
              >
                {notice.action.label}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
