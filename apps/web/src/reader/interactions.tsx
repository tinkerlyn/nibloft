import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  t,
  type AnnotationColor,
  type FileAnnotation,
  type FileInfo,
  type InkAnchor,
  type ReaderSettings,
  type TextAnchor,
  type TEXT_ANNOTATION_KINDS,
} from "@nibloft/shared";

type TextAnnotationKind = (typeof TEXT_ANNOTATION_KINDS)[number];
import { copyText, randomId } from "../lib/browser";
import { whenHidden } from "../lib/hidden";
import { toast } from "../components/Toasts";
import { canChange, type AnnotationStore, type Author } from "./annotations";
import type { Tool } from "./context";
import { rectFromCorners, rectToStored, round, roundRect, type Rotation } from "./geometry";
import { addRelease, centerPath, INK_WIDTHS, LiveOutline, penPressure, strokeNear, toStroke, type DrawnPoint, type InkStroke, type PenTool } from "./ink";
import type { PageSize } from "./layout";
import { annotationAt, annotationOffset, annotationRect, pointOnPage, rangeText, readSelection } from "./selection";
import { cleanQuote } from "./text";
import { Floating } from "./Floating";
import { SelectionToolbar } from "./SelectionToolbar";
import { AnnotationPopover } from "./AnnotationPopover";
import { useQuoteToPage } from "./quote";

/** Pen settings, shown in the top bar while the pen is chosen. */
export interface PenState {
  tool: PenTool;
  color: string;
  width: 0 | 1 | 2;
  set: (change: Partial<Pick<PenState, "tool" | "color" | "width">>) => void;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
}

/** The pen's colors, and the annotation color each one is listed with. */
export const PEN_COLORS: { color: string; annotation: AnnotationColor }[] = [
  { color: "#1f2937", annotation: "gray" },
  { color: "#2563eb", annotation: "blue" },
  { color: "#dc2626", annotation: "red" },
  { color: "#16a34a", annotation: "green" },
  { color: "#ca8a04", annotation: "orange" },
];
/** The highlighter's colors are the palette's. */
export const HIGHLIGHTER_COLORS: AnnotationColor[] = ["yellow", "green", "blue", "pink", "orange"];

/** Ink saved after this much time without drawing. */
const INK_IDLE_MS = 1200;
const STROKE_CHECKPOINT_MS = 250;

interface InkChange {
  id: string;
  before: FileAnnotation | null;
  after: FileAnnotation | null;
}

type Active = { id: string; fresh?: boolean; focusComment?: boolean };

/**
 * What the hands do on the pages: select text (and its toolbar), click a mark (its popover), draw a region, pin a note
 * (double click or long press in an empty place), write with the pen. Returns the handlers for the pages' container,
 * and what to draw over the reader.
 */
export function useInteractions(o: {
  info: FileInfo;
  canAnnotate: boolean;
  content: RefObject<HTMLDivElement | null>;
  scroller: RefObject<HTMLDivElement | null>;
  store: AnnotationStore;
  me: Author;
  settings: ReaderSettings;
  color: AnnotationColor;
  setColor: (c: AnnotationColor) => void;
  byPage: Map<number, FileAnnotation[]>;
  rotations: Rotation[];
  tool: Tool;
  setTool: (t: Tool) => void;
  sizes: PageSize[];
  scale: number;
  flash: (id: string) => void;
  /** Scrolls to a place of a page, a little below the top of the screen. */
  goTo: (page: number, offset: number) => void;
}) {
  const { info, content, scroller, store, me, settings, color, setColor, byPage, rotations, tool, sizes } = o;
  const perms = { ...info.permissions, canAnnotate: o.canAnnotate, canEditAll: o.canAnnotate && info.permissions.canEditAll };
  const latest = useRef(o);
  latest.current = o;

  const [selection, setSelection] = useState<TextAnchor | null>(null);
  const [active, setActive] = useState<Active | null>(null);
  const { quote, dialog } = useQuoteToPage(info, settings, store.readable);

  const readSel = useCallback(() => (content.current ? readSelection(content.current, latest.current.rotations) : null), [content]);

  // The selection's toolbar follows the selection (read once the mouse is up, or when a touch selection settles).
  const pointerDown = useRef(false);
  useEffect(() => {
    let timer = 0;
    const onChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (pointerDown.current) return;
        const sel = readSel();
        setSelection(sel && latest.current.tool !== "highlight" ? sel.anchor : null);
      }, 150);
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [readSel]);

  const clearSelection = () => {
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  const createText = (kind: TextAnnotationKind, c: AnnotationColor, anchor: TextAnchor) => {
    const a = store.create({ kind, color: c, anchor });
    clearSelection();
    return a;
  };

  const quoteAnnotation = (a: FileAnnotation | null, fallback?: { page: number; quote: string; color: AnnotationColor }) => {
    if (!store.readable()) return;
    if (a) {
      a = store.get(a.id);
      if (!a) return;
    }
    const text = a ? ((a.anchor as TextAnchor).text?.quote ?? a.comment ?? "") : (fallback?.quote ?? "");
    quote({
      attachmentId: info.file.id,
      annotationId: a?.id ?? null,
      page: a?.page ?? fallback?.page ?? 0,
      quote: text,
      color: a?.color ?? fallback?.color ?? color,
    });
  };

  /** "H", and the highlighter tool: the selection becomes a highlight. */
  const highlightSelection = useCallback(() => {
    const sel = readSel();
    if (!sel || !perms.canAnnotate) return;
    const a = store.create({ kind: "highlight", color: latest.current.color, anchor: sel.anchor });
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    return a;
  }, [readSel, perms.canAnnotate, store]);

  // Clicks, double clicks and long presses on the pages.
  const down = useRef<{ x: number; y: number; id: number; time: number } | null>(null);
  const longPress = useRef(0);
  const createNoteAt = (x: number, y: number) => {
    const root = content.current;
    if (!root || !perms.canAnnotate) return;
    const p = pointOnPage(root, x, y, rotations);
    if (!p) return;
    const a = store.create({ kind: "note", color, anchor: { v: 1, pages: [{ page: p.page, point: [round(p.stored[0]), round(p.stored[1])] }] } });
    setActive({ id: a.id, fresh: true, focusComment: true });
  };
  const onText = (target: EventTarget | null) => !!(target as Element | null)?.closest?.(".textLayer span, .nt-reader-links a, [data-note]");

  // The region being drawn, and the pen's stroke.
  const drag = useRef<{ page: number; el: HTMLElement; box: DOMRect; start: [number, number]; rect: HTMLDivElement } | null>(null);
  const ink = useInk({ attachmentId: info.file.id, content, scroller, store, me, perms, rotations, sizes, byPage });

  const handlers = {
    // Copying from the pages keeps a space between lines (each line is its own piece of text).
    onCopy: (e: React.ClipboardEvent) => {
      if (!store.readable()) {
        e.preventDefault();
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const text = cleanQuote(rangeText(sel.getRangeAt(0)));
      if (!text) return;
      e.preventDefault();
      e.clipboardData.setData("text/plain", text);
    },
    onPointerDown: (e: React.PointerEvent) => {
      if (tool === "pen") return ink.down(e);
      pointerDown.current = true;
      down.current = { x: e.clientX, y: e.clientY, id: e.pointerId, time: e.timeStamp };
      if (tool === "region") {
        if (e.button !== 0 || !perms.canAnnotate) return;
        const p = pointOnPage(content.current!, e.clientX, e.clientY, rotations);
        if (!p) return;
        e.preventDefault();
        capture(content.current, e.pointerId);
        const rect = document.createElement("div");
        rect.className = "nt-reader-drag";
        rect.style.setProperty("--c", `var(--nt-mark-${color})`);
        p.el.append(rect);
        drag.current = { page: p.page, el: p.el, box: p.box, start: p.shown, rect };
        return;
      }
      // Pages being selected keep their selection steady (as in PDF.js's viewer).
      content.current?.querySelectorAll(".textLayer").forEach((l) => l.classList.add("selecting"));
      if (e.pointerType === "touch" && tool === "select" && !onText(e.target)) {
        const { clientX, clientY } = e;
        longPress.current = window.setTimeout(() => {
          longPress.current = 0;
          down.current = null;
          createNoteAt(clientX, clientY);
        }, 550);
      }
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (tool === "pen") return ink.move(e);
      const d = down.current;
      if (longPress.current && d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 8) {
        window.clearTimeout(longPress.current);
        longPress.current = 0;
      }
      const g = drag.current;
      if (g) {
        const end: [number, number] = [(e.clientX - g.box.left) / g.box.width, (e.clientY - g.box.top) / g.box.height];
        const r = rectFromCorners(g.start, end);
        Object.assign(g.rect.style, { left: `${r[0] * 100}%`, top: `${r[1] * 100}%`, width: `${r[2] * 100}%`, height: `${r[3] * 100}%` });
      }
    },
    onPointerUp: (e: React.PointerEvent) => {
      if (tool === "pen") return ink.up(e);
      pointerDown.current = false;
      window.clearTimeout(longPress.current);
      longPress.current = 0;
      content.current?.querySelectorAll(".textLayer.selecting").forEach((l) => l.classList.remove("selecting"));
      const g = drag.current;
      if (g) {
        drag.current = null;
        g.rect.remove();
        const end: [number, number] = [(e.clientX - g.box.left) / g.box.width, (e.clientY - g.box.top) / g.box.height];
        const r = rectFromCorners(g.start, end);
        if (r[2] * g.box.width < 6 || r[3] * g.box.height < 6) return;
        const a = store.create({
          kind: "region",
          color,
          anchor: { v: 1, pages: [{ page: g.page, rects: [roundRect(rectToStored(r, rotations[g.page] ?? 0))] }] },
        });
        setActive({ id: a.id });
        return;
      }
      const d = down.current;
      down.current = null;
      if (!d || e.button !== 0) return;
      const sel = readSel();
      if (sel) {
        if (tool === "highlight") highlightSelection();
        else setSelection(sel.anchor);
        return;
      }
      // A click (not a drag): the annotation under it opens.
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5 || (e.target as Element).closest?.(".nt-reader-links a")) return;
      const p = pointOnPage(content.current!, e.clientX, e.clientY, rotations);
      const a = p ? annotationAt(byPage.get(p.page) ?? [], p.page, p.stored, p.box, p.rotation) : null;
      setActive(a ? { id: a.id } : null);
    },
    onLostPointerCapture: (e: React.PointerEvent) => {
      if (tool === "pen") ink.lost(e);
    },
    onPointerCancel: (e: React.PointerEvent) => {
      if (tool === "pen") return ink.up(e, true);
      pointerDown.current = false;
      window.clearTimeout(longPress.current);
      longPress.current = 0;
      drag.current?.rect.remove();
      drag.current = null;
    },
    onDoubleClick: (e: React.MouseEvent) => {
      if (tool !== "select" || onText(e.target)) return;
      createNoteAt(e.clientX, e.clientY);
    },
  };

  // A note left empty when its popover closes was a mistake: it goes.
  const closeActive = () => {
    const a = active && store.get(active.id);
    if (active?.fresh && a && a.kind === "note" && !a.comment?.trim()) store.remove(a.id);
    setActive(null);
  };

  // Changing tool ends a pen session (its ink is sent now).
  useEffect(() => {
    if (tool !== "pen") ink.endSession();
    setSelection(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool]);

  const activeAnnotation = active ? store.get(active.id) : null;
  const readerBounds = () => scroller.current?.getBoundingClientRect() ?? null;
  const rootRect = () => (content.current && activeAnnotation ? annotationRect(content.current, activeAnnotation, rotations) : null);

  const overlays = (
    <>
      {selection && !active && (
        <Floating
          label={t("reader.selectionTools")}
          getRect={() => {
            const sel = window.getSelection();
            return sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0).getBoundingClientRect() : null;
          }}
          onClose={() => setSelection(null)}
          getBounds={readerBounds}
        >
          <SelectionToolbar
            settings={settings}
            canAnnotate={perms.canAnnotate}
            onHighlight={(c) => {
              setColor(c);
              createText("highlight", c, selection);
            }}
            onMark={(kind) => createText(kind, color, selection)}
            onComment={() => {
              const a = createText("highlight", color, selection);
              setActive({ id: a.id, focusComment: true });
            }}
            onCopy={() => {
              if (!store.readable()) return;
              void copyText(selection.text.quote).then((ok) => ok && toast({ text: t("common.copied") }));
              clearSelection();
            }}
            onQuote={() => {
              const page = selection.pages[0]!.page;
              if (perms.canAnnotate) quoteAnnotation(createText("highlight", color, selection));
              else {
                quoteAnnotation(null, { page, quote: selection.text.quote, color });
                clearSelection();
              }
            }}
          />
        </Floating>
      )}
      {active && activeAnnotation && (
        <Floating label={t("reader.annotation")} getRect={rootRect} getBounds={readerBounds} onClose={closeActive} prefer="below" className="w-72">
          <AnnotationPopover
            annotation={activeAnnotation}
            settings={settings}
            me={me}
            editable={canChange(activeAnnotation, me.id, perms)}
            focusComment={!!active.focusComment}
            onColor={(c) => store.update(activeAnnotation.id, { color: c })}
            canRead={() => !!store.get(activeAnnotation.id)}
            onDraft={(comment) => {
              const before = store.get(activeAnnotation.id);
              return !!before && store.stage(before.id, { ...before, comment }, { comment });
            }}
            onComment={(previous, comment) => store.flushComment(activeAnnotation.id, previous, comment)}
            onDelete={() => {
              store.remove(activeAnnotation.id);
              setActive(null);
            }}
            onQuote={() => quoteAnnotation(activeAnnotation)}
            onClose={closeActive}
          />
        </Floating>
      )}
      {dialog}
    </>
  );

  return {
    handlers,
    overlays,
    activeId: active?.id ?? null,
    pen: ink.pen,
    highlightSelection,
    undo: (redo: boolean) => (redo ? ink.redo() : ink.undo()),
    /** Escape: closes what is open, true when something was. */
    escape: () => {
      if (active) return (closeActive(), true);
      if (selection || !window.getSelection()?.isCollapsed) return (clearSelection(), true);
      return false;
    },
    /** Shows an annotation (from the list): scrolled to, and flashed. */
    reveal: (a: FileAnnotation) => {
      const { page, offset } = annotationOffset(a, rotations);
      latest.current.goTo(page, offset);
      latest.current.flash(a.id);
    },
  };
}

/**
 * The pen: strokes drawn on a page go into one ink annotation per page for the session (until another tool is chosen),
 * shown at once and sent after a moment without drawing. With a pen (Apple Pencil…), fingers only move the pages.
 * The eraser removes whole strokes. Changes can be undone while the session lasts.
 */
function useInk(o: {
  attachmentId: string;
  content: RefObject<HTMLDivElement | null>;
  scroller: RefObject<HTMLDivElement | null>;
  store: AnnotationStore;
  me: Author;
  perms: FileInfo["permissions"];
  rotations: Rotation[];
  sizes: PageSize[];
  byPage: Map<number, FileAnnotation[]>;
}) {
  const latest = useRef(o);
  latest.current = o;
  const [tool, setTool] = useState<PenTool>("pen");
  const [color, setColor] = useState<string>(PEN_COLORS[0]!.color);
  const [highlighterColor, setHighlighterColor] = useState<string>("yellow");
  const [width, setWidth] = useState<0 | 1 | 2>(1);
  const [history, setHistory] = useState({ undo: 0, redo: 0 });
  const undoStack = useRef<InkChange[]>([]);
  const redoStack = useRef<InkChange[]>([]);
  const session = useRef(new Map<number, string>());
  const timers = useRef(new Map<string, number>());
  const base = useRef(new Map<string, FileAnnotation | null>());
  const penSeen = useRef(false);
  const pan = useRef<{ id: number; x: number; y: number } | null>(null);
  const stroke = useRef<{
    id: number;
    draftId: string;
    recoveryPermit?: symbol;
    checkpointAt: number;
    page: number;
    box: DOMRect;
    rotation: Rotation;
    eraser: boolean;
    start: number;
    pen: boolean;
    points: DrawnPoint[];
    path: SVGPathElement | null;
    k: number;
    /** The points as shown (`points` × `k`), added to as they come. */
    shown: DrawnPoint[];
    /** The lowest and highest pressure so far (`hasPressure`). */
    pressure: [number, number] | null;
    /** A pen stroke with pressure: its finished pieces (paths before `path`) and the outline of the rest. */
    outline: LiveOutline | null;
    pieces: SVGPathElement[];
    /** The animation frame the next redraw waits for. */
    frame: number;
  } | null>(null);

  const flushNow = (id: string) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    if (!base.current.has(id)) return;
    const before = base.current.get(id) ?? null;
    base.current.delete(id);
    void latest.current.store.flush(id, before);
  };
  const change = (c: InkChange, record = true, completedInk?: string, recoveryPermit?: symbol) => {
    const { store } = latest.current;
    if (!store.stage(c.id, c.after, null, completedInk, recoveryPermit)) return;
    if (!base.current.has(c.id)) base.current.set(c.id, c.before);
    if (record) {
      undoStack.current.push(c);
      redoStack.current = [];
    }
    setHistory({ undo: undoStack.current.length, redo: redoStack.current.length });
    window.clearTimeout(timers.current.get(c.id));
    timers.current.set(
      c.id,
      window.setTimeout(() => flushNow(c.id), INK_IDLE_MS),
    );
  };

  const inkAnnotation = (id: string, page: number, ink: InkStroke): FileAnnotation => {
    const { attachmentId, me } = latest.current;
    const now = new Date().toISOString();
    const annotationColor = ink.tool === "highlighter" ? (ink.color as AnnotationColor) : (PEN_COLORS.find((p) => p.color === ink.color)?.annotation ?? "gray");
    return {
      id,
      attachmentId,
      kind: "ink",
      color: annotationColor,
      page,
      anchor: { v: 1, pages: [{ page }], strokes: [ink] },
      comment: null,
      fileSha: null,
      rev: 0,
      createdBy: me.id,
      createdByName: me.name,
      updatedBy: me.id,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
  };

  const addStroke = (page: number, ink: InkStroke, draftId: string, recoveryPermit?: symbol) => {
    const { store } = latest.current;
    const id = session.current.get(page);
    const existing = id ? store.get(id) : null;
    if (existing?.kind === "ink") {
      const anchor = existing.anchor as InkAnchor;
      change(
        {
          id: existing.id,
          before: existing,
          after: { ...existing, anchor: { v: 1, pages: anchor.pages, strokes: [...anchor.strokes, ink] }, updatedAt: new Date().toISOString() },
        },
        true,
        draftId,
      );
      return;
    }
    session.current.set(page, draftId);
    change({ id: draftId, before: null, after: inkAnnotation(draftId, page, ink) }, true, draftId, recoveryPermit);
  };

  const storedStroke = (s: NonNullable<typeof stroke.current>) => {
    const w = INK_WIDTHS[tool === "highlighter" ? "highlighter" : "pen"][width] / s.k;
    return toStroke(s.points, { width: s.box.width, height: s.box.height }, s.rotation, {
      tool: tool === "highlighter" ? "highlighter" : "pen",
      color: tool === "highlighter" ? highlighterColor : color,
      width: w,
    });
  };

  const eraseAt = (page: number, point: [number, number], box: DOMRect, rotation: Rotation) => {
    const { byPage, me, perms } = latest.current;
    const w = rotation % 180 ? box.height : box.width;
    const h = rotation % 180 ? box.width : box.height;
    for (const a of byPage.get(page) ?? []) {
      if (a.kind !== "ink" || !canChange(a, me.id, perms)) continue;
      const anchor = a.anchor as InkAnchor;
      const kept = anchor.strokes.filter((s) => !strokeNear(s, point, 8 / w, h / w));
      if (kept.length === anchor.strokes.length) continue;
      // Changed here: a native drawing (an iPad's) would no longer match the strokes.
      change({ id: a.id, before: a, after: kept.length ? { ...a, anchor: { v: 1, pages: anchor.pages, strokes: kept } } : null });
    }
  };

  const pointOf = (e: PointerEvent | React.PointerEvent, s: NonNullable<typeof stroke.current>): DrawnPoint => ({
    x: e.clientX - s.box.left,
    y: e.clientY - s.box.top,
    ...(s.pen ? { pressure: penPressure((e as PointerEvent).pressure, s.points[s.points.length - 1]?.pressure) } : {}),
    t: Math.max(0, e.timeStamp - s.start),
  });

  /**
   * Draws the live stroke as it is now: all its points, every one of them in the line. Pointer moves only add points
   * and ask for a redraw (`drawSoon`), so a stroke is drawn at most once a frame however fast its samples come; a pen
   * stroke with pressure outlines only its unfinished curves (`LiveOutline`), so a long stroke costs no more a frame
   * than a short one.
   */
  const drawLive = (s: NonNullable<typeof stroke.current>) => {
    s.frame = 0;
    if (stroke.current !== s || !latest.current.store.editable()) return;
    const now = performance.now();
    if (now >= s.checkpointAt) {
      s.checkpointAt = now + STROKE_CHECKPOINT_MS;
      const ink = storedStroke(s);
      if (ink) latest.current.store.checkpointInk(inkAnnotation(s.draftId, s.page, ink));
    }
    if (!s.path) return;
    for (let i = s.shown.length; i < s.points.length; i++) {
      const p = s.points[i]!;
      s.shown.push({ ...p, x: p.x * s.k, y: p.y * s.k });
      if (p.pressure !== undefined)
        s.pressure = s.pressure ? [Math.min(s.pressure[0], p.pressure), Math.max(s.pressure[1], p.pressure)] : [p.pressure, p.pressure];
    }
    const pts = s.shown;
    const w = INK_WIDTHS[tool === "highlighter" ? "highlighter" : "pen"][width];
    // `hasPressure`: once a stroke's pressure has varied, it stays an outline.
    const pressured = !!s.pressure && pts.length > 1 && s.pressure[1] - s.pressure[0] > 0.05;
    if (tool !== "highlighter" && pressured) {
      s.outline ??= new LiveOutline(w);
      for (const d of s.outline.finished(pts)) {
        const piece = document.createElementNS("http://www.w3.org/2000/svg", "path");
        piece.setAttribute("d", d);
        piece.setAttribute("fill", color);
        s.path.before(piece);
        s.pieces.push(piece);
      }
      s.path.setAttribute("d", s.outline.rest(pts));
      s.path.setAttribute("fill", color);
      s.path.removeAttribute("stroke");
    } else {
      s.path.setAttribute("d", centerPath(pts));
    }
  };
  const drawSoon = (s: NonNullable<typeof stroke.current>) => {
    if (!s.frame) s.frame = requestAnimationFrame(() => drawLive(s));
  };

  const down = (e: React.PointerEvent) => {
    const { content, rotations, sizes, perms } = latest.current;
    if (e.pointerType === "pen") penSeen.current = true;
    // With a pen around, a finger only moves the pages (the palm resting on the screen draws nothing).
    if (e.pointerType === "touch" && penSeen.current) {
      if (!e.isPrimary) return;
      pan.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
      capture(content.current, e.pointerId);
      return;
    }
    if (!perms.canAnnotate || !latest.current.store.editable() || stroke.current || (e.button !== 0 && !(e.buttons & 32))) return;
    if (e.pointerType === "touch" && !e.isPrimary) return;
    const p = pointOnPage(content.current!, e.clientX, e.clientY, rotations);
    if (!p) return;
    e.preventDefault();
    capture(content.current, e.pointerId);
    const eraser = tool === "eraser" || !!(e.buttons & 32);
    const size = sizes[p.page]!;
    const draftId = randomId();
    const s = {
      id: e.pointerId,
      draftId,
      recoveryPermit: !eraser && e.nativeEvent.isTrusted ? latest.current.store.beginPdfInk(draftId) : undefined,
      checkpointAt: 0,
      page: p.page,
      box: p.box,
      rotation: p.rotation,
      eraser,
      start: e.timeStamp,
      pen: e.pointerType === "pen",
      points: [] as DrawnPoint[],
      path: null as SVGPathElement | null,
      k: size.width / p.box.width,
      shown: [] as DrawnPoint[],
      pressure: null as [number, number] | null,
      outline: null as LiveOutline | null,
      pieces: [] as SVGPathElement[],
      frame: 0,
    };
    stroke.current = s;
    if (eraser) return eraseAt(p.page, p.stored, p.box, p.rotation);
    const live = p.el.querySelector("[data-live-ink]");
    if (live) {
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      const w = INK_WIDTHS[tool === "highlighter" ? "highlighter" : "pen"][width];
      const c = tool === "highlighter" ? `var(--nt-mark-${highlighterColor})` : color;
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", c);
      path.setAttribute("stroke-width", String(w));
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("stroke-linejoin", "round");
      if (tool === "highlighter") path.setAttribute("stroke-opacity", "0.4");
      live.append(path);
      s.path = path;
    }
    s.points.push(pointOf(e, s));
    drawLive(s);
  };

  const move = (e: React.PointerEvent) => {
    const pn = pan.current;
    if (pn && e.pointerId === pn.id) {
      latest.current.scroller.current?.scrollBy(pn.x - e.clientX, pn.y - e.clientY);
      pn.x = e.clientX;
      pn.y = e.clientY;
      return;
    }
    const s = stroke.current;
    if (!s || e.pointerId !== s.id) return;
    if (!e.nativeEvent.isTrusted) s.recoveryPermit = undefined;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
    for (const ev of events.length ? events : [e.nativeEvent]) {
      if (!ev.isTrusted) s.recoveryPermit = undefined;
      if (s.eraser) {
        const x = (ev.clientX - s.box.left) / s.box.width;
        const y = (ev.clientY - s.box.top) / s.box.height;
        const stored = rectToStored([x, y, 0, 0], s.rotation);
        eraseAt(s.page, [stored[0], stored[1]], s.box, s.rotation);
      } else s.points.push(pointOf(ev, s));
    }
    if (!s.eraser) drawSoon(s);
  };

  const up = (e: React.PointerEvent, cancelled = false) => {
    if (pan.current?.id === e.pointerId) {
      pan.current = null;
      return;
    }
    const s = stroke.current;
    if (!s || e.pointerId !== s.id) return;
    // Where the pen lifted is the stroke's last sample: a flick faster than a frame still ends there.
    if (!cancelled && !s.eraser) addRelease(s.points, pointOf(e, s));
    finish(s, !cancelled, e.nativeEvent.isTrusted ? s.recoveryPermit : undefined);
  };

  /**
   * The pages stopped hearing from a pointer without a pointerup or a pointercancel: its capture went, or the tab was
   * hidden mid-stroke (no pointerup comes then). The stroke ends where it got and is kept: it was drawn on purpose and
   * shown as it was drawn, and undo takes it back, where dropping it would lose ink the person saw appear. Only
   * pointercancel (the browser took the pointer for a palm or a system gesture) drops it. No pointer: every one.
   */
  const interrupt = (pointerId?: number) => {
    if (pan.current && (pointerId === undefined || pan.current.id === pointerId)) pan.current = null;
    const s = stroke.current;
    if (s && (pointerId === undefined || s.id === pointerId)) finish(s, true);
  };
  const lost = (e: React.PointerEvent) => {
    // A capture that went with its pointerup, reported late (a mouse has one id for every press), ends nothing now.
    if (latest.current.content.current?.hasPointerCapture(e.pointerId)) return;
    interrupt(e.pointerId);
  };
  const interruptNow = useRef(interrupt);
  interruptNow.current = interrupt;
  useEffect(() => whenHidden(document, () => interruptNow.current()), []);

  /** Ends a stroke: its live ink goes, and a kept one is added in the same task, so no frame shows neither. */
  const finish = (s: NonNullable<typeof stroke.current>, keep: boolean, recoveryPermit?: symbol) => {
    stroke.current = null;
    if (s.frame) cancelAnimationFrame(s.frame);
    s.path?.remove();
    for (const piece of s.pieces) piece.remove();
    if (!keep || s.eraser) {
      latest.current.store.cancelInk(s.draftId);
      return;
    }
    const ink = storedStroke(s);
    if (ink) addStroke(s.page, ink, s.draftId, recoveryPermit);
  };

  const undo = () => {
    if (!latest.current.store.editable()) return false;
    const c = undoStack.current.pop();
    if (!c) return false;
    redoStack.current.push(c);
    change({ id: c.id, before: c.after, after: c.before }, false);
    return true;
  };
  const redo = () => {
    if (!latest.current.store.editable()) return false;
    const c = redoStack.current.pop();
    if (!c) return false;
    undoStack.current.push(c);
    change({ id: c.id, before: c.before, after: c.after }, false);
    return true;
  };

  const endSession = () => {
    for (const id of [...timers.current.keys()]) flushNow(id);
    session.current.clear();
  };
  // Finish the stroke before the reader releases its draft journal.
  useLayoutEffect(
    () => () => {
      interruptNow.current();
      endSession();
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const pen: PenState = useMemo(
    () => ({
      tool,
      color: tool === "highlighter" ? highlighterColor : color,
      width,
      set: (c) => {
        if (c.tool) setTool(c.tool);
        if (c.color) (tool === "highlighter" ? setHighlighterColor : setColor)(c.color);
        if (c.width !== undefined) setWidth(c.width);
      },
      canUndo: history.undo > 0,
      canRedo: history.redo > 0,
      undo: () => void undo(),
      redo: () => void redo(),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tool, color, highlighterColor, width, history],
  );

  return { down, move, up, lost, undo, redo, endSession, pen };
}

/** Keeps a pointer's events coming to the pages, if it is still down (it may already be gone). */
function capture(el: Element | null, pointerId: number) {
  try {
    el?.setPointerCapture(pointerId);
  } catch {
    // Released meanwhile: nothing to keep.
  }
}
