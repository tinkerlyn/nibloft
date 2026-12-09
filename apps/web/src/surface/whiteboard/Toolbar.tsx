import { useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import {
  ArrowUpRight,
  BringToFront,
  Circle,
  Copy,
  Ellipsis,
  Eraser,
  Hand,
  Highlighter,
  Minus,
  MousePointer2,
  PenLine,
  Plus,
  Printer,
  Redo2,
  ScanSearch,
  SendToBack,
  Shapes,
  Slash,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
} from "lucide-react";
import { t } from "@nibloft/shared";
import { Popover } from "../../database/Popover";
import type { FingerDrawing } from "../ink/policy";
import type { ToolSettings } from "../ink/tools";
import { iconBtn, isMac, menuRow, SaveStatus, StyleGlyph, ToolStyle } from "../notebook/Toolbar";
import type { SurfaceStatus } from "../store";
import type { SurfaceColor } from "../types";
import { zoomStep, type Camera, type Signal } from "./camera";
import {
  colorKey,
  FILL_COLORS,
  SHAPE_COLORS,
  SHAPE_KINDS,
  SHAPE_WIDTHS,
  STICKY_COLORS,
  STICKY_SIZES,
  swatchColor,
  TEXT_COLORS,
  TEXT_SIZES,
  type ObjectStyles,
  type ShapeKind,
} from "./style";

export type BoardTool = "select" | "hand" | "pen" | "highlighter" | "eraser" | "text" | "sticky" | "shape";
export const INK_TOOLS = ["pen", "highlighter", "eraser"] as const;
export const isInkTool = (tool: BoardTool): tool is (typeof INK_TOOLS)[number] => (INK_TOOLS as readonly string[]).includes(tool);

/** What the selection holds, for the style it can take. */
export interface SelectionStyle {
  count: number;
  texts: number;
  stickies: number;
  /** Rectangles and ellipses (they take a fill). */
  closed: number;
  lines: number;
  color?: SurfaceColor;
  size?: number;
  width?: number;
  fill?: SurfaceColor | null;
}

export interface StyleChange {
  color?: SurfaceColor;
  size?: number;
  width?: number;
  fill?: SurfaceColor | null;
}

export interface WhiteboardToolbarProps {
  editable: boolean;
  /** Phone width: fewer tools on the bar, the rest in menus. */
  narrow: boolean;
  /** Room for the style of the tool on the bar itself (otherwise it opens from a button). */
  wide: boolean;
  tool: BoardTool;
  onTool: (tool: BoardTool) => void;
  tools: ToolSettings;
  onTools: (next: ToolSettings) => void;
  styles: ObjectStyles;
  onStyles: (next: ObjectStyles) => void;
  selection: SelectionStyle | null;
  onSelectionStyle: (change: StyleChange) => void;
  onArrange: (action: "front" | "back" | "duplicate" | "delete") => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  /** The camera, which the zoom controls follow by themselves. */
  camera: Pick<Signal<Camera>, "get" | "subscribe">;
  onZoom: (z: number) => void;
  onFit: () => void;
  onActualSize: () => void;
  status: SurfaceStatus;
  onPrint: () => void;
}

const percent = (z: number) => `${Math.round(z * 100)}%`;

const SHAPE_ICONS: Record<ShapeKind, ReactNode> = {
  rect: <Square size={15} />,
  ellipse: <Circle size={15} />,
  line: <Slash size={15} />,
  arrow: <ArrowUpRight size={15} />,
};
const SHAPE_NAMES = { rect: "whiteboard.rect", ellipse: "whiteboard.ellipse", line: "whiteboard.line", arrow: "whiteboard.arrow" } as const;
const SHAPE_KEYS: Record<ShapeKind, string> = { rect: "R", ellipse: "O", line: "L", arrow: "A" };

const segmented = "flex items-center rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800/80";
const segment = (on: boolean) =>
  `flex h-7 min-w-7 items-center justify-center rounded-md px-1 outline-none transition focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
    on
      ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-950 dark:text-neutral-100"
      : "text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
  }`;
const divider = <span className="mx-1 h-5 w-px shrink-0 bg-neutral-200 dark:bg-neutral-700" aria-hidden />;
const floatingBar =
  "pointer-events-auto flex items-center gap-1 rounded-xl border border-neutral-200 bg-white/95 p-1 shadow-md backdrop-blur-sm dark:border-neutral-700 dark:bg-neutral-900/95";

function moveRadioFocus(e: KeyboardEvent) {
  const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
  if (!step || !(e.target instanceof HTMLElement) || e.target.getAttribute("role") !== "radio") return;
  const radios = [...(e.target.closest('[role="radiogroup"]')?.querySelectorAll<HTMLButtonElement>('button[role="radio"]') ?? [])];
  if (!radios.length) return;
  const next = radios[(radios.indexOf(e.target as HTMLButtonElement) + radios.length + step) % radios.length]!;
  e.preventDefault();
  next.focus();
  next.click();
}

function ToolbarPopup({
  anchor,
  onClose,
  label,
  width,
  children,
}: {
  anchor: HTMLElement;
  onClose: () => void;
  label: string;
  width: number;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>("button:not(:disabled), input:checked")?.focus({ preventScroll: true });
  }, []);
  return (
    <Popover anchor={anchor} onClose={onClose} width={width}>
      <div
        ref={ref}
        role="dialog"
        aria-label={label}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          anchor.focus({ preventScroll: true });
          onClose();
        }}
      >
        {children}
      </div>
    </Popover>
  );
}

/** The Whiteboard's controls, of the Notebook's family: tools and their style, undo, zoom, and a menu with the rest. */
export function WhiteboardToolbar(props: WhiteboardToolbarProps) {
  const { editable, narrow, tool, onTool, tools, styles } = props;
  const [styleMenu, setStyleMenu] = useState<HTMLElement | null>(null);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const mod = isMac() ? "⌘" : "Ctrl+";

  const toolButtons: { id: BoardTool; icon: ReactNode; label: string; key: string; wide?: boolean }[] = [
    { id: "select", icon: <MousePointer2 size={15} />, label: t("whiteboard.select"), key: "V" },
    { id: "hand", icon: <Hand size={15} />, label: t("whiteboard.hand"), key: "Space", wide: true },
    { id: "pen", icon: <PenLine size={15} />, label: t("ink.pen"), key: "P" },
    { id: "highlighter", icon: <Highlighter size={15} />, label: t("ink.highlighter"), key: "H" },
    { id: "eraser", icon: <Eraser size={15} />, label: t("ink.eraser"), key: "E" },
    { id: "text", icon: <Type size={15} />, label: t("whiteboard.text"), key: "T" },
    { id: "sticky", icon: <StickyNote size={15} />, label: t("whiteboard.sticky"), key: "S" },
    {
      id: "shape",
      icon: SHAPE_ICONS[styles.shape.kind] ?? <Shapes size={15} />,
      label: `${t("whiteboard.shape")}: ${t(SHAPE_NAMES[styles.shape.kind])}`,
      key: SHAPE_KEYS[styles.shape.kind],
    },
  ];
  const shown = narrow ? toolButtons.filter((b) => !b.wide) : toolButtons;

  const style = <StylePanel {...props} />;
  const hasStyle = editable && (tool !== "select" || !!props.selection) && tool !== "hand";

  const zoomButtons = <ZoomButtons camera={props.camera} onZoom={props.onZoom} onFit={props.onFit} onActualSize={props.onActualSize} />;

  // Two short bars floating over the board's bottom corners, so that the row at the top always belongs to the page:
  // what to draw with on the left, how the board is shown on the right. A bar that runs out of room wraps upwards.
  return (
    <div className="pointer-events-none absolute inset-x-2 bottom-2 z-20 flex flex-wrap-reverse items-end gap-2 text-sm print:hidden" data-whiteboard-toolbar>
      {editable && (
        <div className={`${floatingBar} min-w-0 flex-wrap`} role="toolbar" aria-label={t("whiteboard.toolbar")} onKeyDown={moveRadioFocus}>
          <div className={`${segmented} shrink-0`} role="radiogroup" aria-label={t("whiteboard.tools")}>
            {shown.map((b) => (
              <button
                key={b.id}
                type="button"
                role="radio"
                aria-checked={tool === b.id}
                title={`${b.label} (${b.key})`}
                aria-label={b.label}
                aria-keyshortcuts={b.key === "Space" ? undefined : b.key}
                onClick={(e) => (tool === b.id && !props.wide && hasStyle ? setStyleMenu(e.currentTarget) : onTool(b.id))}
                className={segment(tool === b.id)}
                data-tool={b.id}
              >
                {b.icon}
              </button>
            ))}
          </div>
          {hasStyle &&
            (!props.wide ? (
              <button
                type="button"
                className={iconBtn}
                onClick={(e) => setStyleMenu(e.currentTarget)}
                title={t("whiteboard.style")}
                aria-label={t("whiteboard.style")}
                aria-haspopup="dialog"
              >
                {tool === "pen" || tool === "highlighter" || tool === "eraser" ? (
                  tool !== "eraser" && tools[tool].color === "default" ? (
                    <span className="block h-4 w-4 rounded-full bg-neutral-900 dark:bg-neutral-100" />
                  ) : (
                    <StyleGlyph tools={{ ...tools, tool }} />
                  )
                ) : (
                  <Ellipsis size={15} className="rotate-90" />
                )}
              </button>
            ) : (
              <div className="flex min-w-0 items-center">{style}</div>
            ))}
          {divider}
          <button
            type="button"
            className={iconBtn}
            onClick={props.onUndo}
            disabled={!props.canUndo}
            title={`${t("ink.undo")} (${mod}Z)`}
            aria-label={t("ink.undo")}
            aria-keyshortcuts="Control+Z Meta+Z"
          >
            <Undo2 size={15} />
          </button>
          <button
            type="button"
            className={iconBtn}
            onClick={props.onRedo}
            disabled={!props.canRedo}
            title={`${t("ink.redo")} (${isMac() ? "⇧⌘Z" : "Ctrl+Y"})`}
            aria-label={t("ink.redo")}
            aria-keyshortcuts="Shift+Meta+Z Control+Y"
          >
            <Redo2 size={15} />
          </button>
        </div>
      )}

      <div className={`${floatingBar} ml-auto shrink-0`} role="toolbar" aria-label={t("whiteboard.viewBar")}>
        <SaveStatus status={props.status} compact={narrow} />
        {!narrow && (
          <div className="flex shrink-0 items-center" role="group" aria-label={t("whiteboard.zoom")}>
            {zoomButtons}
          </div>
        )}
        <button
          type="button"
          className={iconBtn}
          onClick={(e) => setMore(e.currentTarget)}
          title={t("whiteboard.more")}
          aria-label={t("whiteboard.more")}
          aria-haspopup="dialog"
        >
          <Ellipsis size={16} />
        </button>
      </div>

      {editable && styleMenu && (
        <ToolbarPopup anchor={styleMenu} onClose={() => setStyleMenu(null)} label={t("whiteboard.style")} width={300}>
          <div className="p-1">{style}</div>
        </ToolbarPopup>
      )}
      {more && (
        <ToolbarPopup anchor={more} onClose={() => setMore(null)} label={t("whiteboard.more")} width={270}>
          <div>
            {narrow && (
              <div className="flex items-center gap-0.5 px-1 py-1" role="group" aria-label={t("whiteboard.zoom")}>
                {zoomButtons}
              </div>
            )}
            {narrow && editable && (
              <button type="button" aria-pressed={tool === "hand"} className={menuRow} onClick={() => (onTool("hand"), more.focus(), setMore(null))}>
                <Hand size={14} /> {t("whiteboard.hand")}
              </button>
            )}
            {editable && (
              <fieldset className="px-2 py-1">
                <legend className="pb-1 text-xs text-neutral-500">{t("ink.fingerDrawing")}</legend>
                {(["auto", "on", "off"] as FingerDrawing[]).map((value) => (
                  <label key={value} className={`${menuRow} cursor-pointer`}>
                    <input
                      type="radio"
                      name="board-finger-drawing"
                      checked={tools.fingerDrawing === value}
                      onChange={() => props.onTools({ ...tools, fingerDrawing: value })}
                      className="accent-neutral-700"
                    />
                    {t(value === "auto" ? "ink.fingerAuto" : value === "on" ? "ink.fingerOn" : "whiteboard.fingerPan")}
                  </label>
                ))}
              </fieldset>
            )}
            <button type="button" className={menuRow} onClick={() => (more.focus(), setMore(null), props.onPrint())}>
              <Printer size={14} /> {t("whiteboard.print")}
            </button>
          </div>
        </ToolbarPopup>
      )}
    </div>
  );
}

/** Zoom out, the zoom (100 % when pressed), zoom in, fit: alone following the camera, so a zoom re-renders only this. */
function ZoomButtons({ camera, onZoom, onFit, onActualSize }: Pick<WhiteboardToolbarProps, "camera" | "onZoom" | "onFit" | "onActualSize">) {
  const z = useSyncExternalStore(camera.subscribe, () => camera.get().z);
  return (
    <>
      <button
        type="button"
        className={iconBtn}
        onClick={() => onZoom(zoomStep(z, -1))}
        title={`${t("whiteboard.zoomOut")} (−)`}
        aria-label={t("whiteboard.zoomOut")}
        aria-keyshortcuts="-"
      >
        <Minus size={14} />
      </button>
      <button
        type="button"
        className={`${iconBtn} w-14 text-xs tabular-nums`}
        onClick={onActualSize}
        title={`${t("whiteboard.actualSize")} (Shift+0)`}
        aria-label={`${t("whiteboard.zoom")}: ${percent(z)}. ${t("whiteboard.actualSize")}`}
        aria-keyshortcuts="Shift+0"
        data-whiteboard-zoom
      >
        {percent(z)}
      </button>
      <button
        type="button"
        className={iconBtn}
        onClick={() => onZoom(zoomStep(z, 1))}
        title={`${t("whiteboard.zoomIn")} (+)`}
        aria-label={t("whiteboard.zoomIn")}
        aria-keyshortcuts="+"
      >
        <Plus size={14} />
      </button>
      <button
        type="button"
        className={iconBtn}
        onClick={onFit}
        title={`${t("whiteboard.zoomToFit")} (Shift+1)`}
        aria-label={t("whiteboard.zoomToFit")}
        aria-keyshortcuts="Shift+1"
      >
        <ScanSearch size={14} />
      </button>
    </>
  );
}

/** The style of the current tool, or of the selection with what can be done to it. */
function StylePanel(props: WhiteboardToolbarProps) {
  const { tool, tools, onTools, styles, onStyles, selection } = props;
  if (tool === "pen" || tool === "highlighter" || tool === "eraser") return <ToolStyle tools={{ ...tools, tool }} onTools={onTools} />;
  if (tool === "text")
    return (
      <Row>
        <Swatches colors={TEXT_COLORS} current={styles.text.color} onPick={(color) => onStyles({ ...styles, text: { ...styles.text, color } })} />
        <Sizes values={TEXT_SIZES} current={styles.text.size} onPick={(size) => onStyles({ ...styles, text: { ...styles.text, size } })} />
      </Row>
    );
  if (tool === "sticky")
    return (
      <Row>
        <Swatches colors={STICKY_COLORS} current={styles.sticky.color} onPick={(color) => onStyles({ ...styles, sticky: { ...styles.sticky, color } })} />
        <Sizes values={STICKY_SIZES} current={styles.sticky.size} onPick={(size) => onStyles({ ...styles, sticky: { ...styles.sticky, size } })} />
      </Row>
    );
  if (tool === "shape") {
    const shape = styles.shape;
    const set = (next: Partial<ObjectStyles["shape"]>) => onStyles({ ...styles, shape: { ...shape, ...next } });
    return (
      <Row>
        <div className={segmented} role="radiogroup" aria-label={t("whiteboard.shapes")}>
          {SHAPE_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              role="radio"
              aria-checked={shape.kind === kind}
              title={`${t(SHAPE_NAMES[kind])} (${SHAPE_KEYS[kind]})`}
              aria-label={t(SHAPE_NAMES[kind])}
              onClick={() => set({ kind })}
              className={segment(shape.kind === kind)}
            >
              {SHAPE_ICONS[kind]}
            </button>
          ))}
        </div>
        <Swatches colors={SHAPE_COLORS} current={shape.color} onPick={(color) => set({ color })} />
        <Thickness values={SHAPE_WIDTHS} current={shape.width} onPick={(width) => set({ width })} />
        {(shape.kind === "rect" || shape.kind === "ellipse") && <Fills current={shape.fill} onPick={(fill) => set({ fill })} />}
      </Row>
    );
  }
  if (!selection) return null;
  const styled = selection.texts + selection.stickies + selection.closed + selection.lines;
  const onlyStickies = selection.stickies > 0 && styled === selection.stickies;
  const change = props.onSelectionStyle;
  return (
    <Row>
      {styled > 0 && <Swatches colors={onlyStickies ? STICKY_COLORS : TEXT_COLORS} current={selection.color} onPick={(color) => change({ color })} />}
      {selection.texts + selection.stickies > 0 && (
        <Sizes values={selection.texts ? TEXT_SIZES : STICKY_SIZES} current={selection.size} onPick={(size) => change({ size })} />
      )}
      {selection.closed + selection.lines > 0 && <Thickness values={SHAPE_WIDTHS} current={selection.width} onPick={(width) => change({ width })} />}
      {selection.closed > 0 && <Fills current={selection.fill} onPick={(fill) => change({ fill })} />}
      <div className="flex items-center" role="group" aria-label={t("whiteboard.arrange")}>
        <button
          type="button"
          className={iconBtn}
          onClick={() => props.onArrange("front")}
          title={`${t("whiteboard.bringToFront")} (])`}
          aria-label={t("whiteboard.bringToFront")}
          aria-keyshortcuts="]"
        >
          <BringToFront size={15} />
        </button>
        <button
          type="button"
          className={iconBtn}
          onClick={() => props.onArrange("back")}
          title={`${t("whiteboard.sendToBack")} ([)`}
          aria-label={t("whiteboard.sendToBack")}
          aria-keyshortcuts="["
        >
          <SendToBack size={15} />
        </button>
        <button
          type="button"
          className={iconBtn}
          onClick={() => props.onArrange("duplicate")}
          title={`${t("whiteboard.duplicate")} (${isMac() ? "⌘" : "Ctrl+"}D)`}
          aria-label={t("whiteboard.duplicate")}
          aria-keyshortcuts="Control+D Meta+D"
        >
          <Copy size={15} />
        </button>
        <button
          type="button"
          className={iconBtn}
          onClick={() => props.onArrange("delete")}
          title={`${t("whiteboard.delete")} (Del)`}
          aria-label={t("whiteboard.delete")}
          aria-keyshortcuts="Delete"
        >
          <Trash2 size={15} />
        </button>
      </div>
    </Row>
  );
}

const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center gap-1">{children}</div>;

function Swatches({ colors, current, onPick }: { colors: readonly SurfaceColor[]; current?: SurfaceColor; onPick: (color: SurfaceColor) => void }) {
  return (
    <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("ink.color")}>
      {colors.map((color) => (
        <button
          key={color}
          type="button"
          role="radio"
          aria-checked={current === color}
          title={t(colorKey(color))}
          aria-label={t(colorKey(color))}
          onClick={() => onPick(color)}
          className={`flex h-7 w-7 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
            current === color ? "bg-neutral-100 dark:bg-neutral-800" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"
          }`}
        >
          <span
            className={`block h-4 w-4 rounded-full ${color === "default" ? "bg-neutral-900 dark:bg-neutral-100" : ""} ${current === color ? "ring-2 ring-neutral-400 ring-offset-1 ring-offset-white dark:ring-offset-neutral-900" : ""}`}
            style={color === "default" ? undefined : { background: swatchColor(color) }}
          />
        </button>
      ))}
    </div>
  );
}

function Fills({ current, onPick }: { current?: SurfaceColor | null; onPick: (fill: SurfaceColor | null) => void }) {
  return (
    <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("whiteboard.fill")}>
      {FILL_COLORS.map((fill) => (
        <button
          key={fill ?? "none"}
          type="button"
          role="radio"
          aria-checked={current === fill}
          title={`${t("whiteboard.fill")}: ${t(colorKey(fill))}`}
          aria-label={`${t("whiteboard.fill")}: ${t(colorKey(fill))}`}
          onClick={() => onPick(fill)}
          className={`flex h-7 w-7 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
            current === fill ? "bg-neutral-100 dark:bg-neutral-800" : "hover:bg-neutral-100 dark:hover:bg-neutral-800"
          }`}
        >
          <span
            className={`block h-4 w-4 rounded-[4px] border border-neutral-400 dark:border-neutral-500 ${current === fill ? "ring-2 ring-neutral-400 ring-offset-1 ring-offset-white dark:ring-offset-neutral-900" : ""}`}
            style={
              fill
                ? { background: swatchColor(fill) }
                : { background: "linear-gradient(135deg, transparent 45%, rgb(163 163 163) 45%, rgb(163 163 163) 55%, transparent 55%)" }
            }
          />
        </button>
      ))}
    </div>
  );
}

function Sizes({ values, current, onPick }: { values: readonly number[]; current?: number; onPick: (size: number) => void }) {
  return (
    <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("whiteboard.textSize")}>
      {values.map((value, i) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={current === value}
          title={t("whiteboard.size", { n: i + 1 })}
          aria-label={t("whiteboard.size", { n: i + 1 })}
          onClick={() => onPick(value)}
          className={`flex h-7 w-7 items-center justify-center rounded-md font-medium outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
            current === value
              ? "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
              : "text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          }`}
          style={{ fontSize: 10 + i * 2.5 }}
        >
          A
        </button>
      ))}
    </div>
  );
}

function Thickness({ values, current, onPick }: { values: readonly number[]; current?: number; onPick: (width: number) => void }) {
  return (
    <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("ink.thickness")}>
      {values.map((value, i) => (
        <button
          key={value}
          type="button"
          role="radio"
          aria-checked={current === value}
          title={t("ink.width", { n: i + 1 })}
          aria-label={t("ink.width", { n: i + 1 })}
          onClick={() => onPick(value)}
          className={`flex h-7 w-7 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
            current === value
              ? "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
              : "text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800"
          }`}
        >
          <span className="block w-4 rounded-full bg-current" style={{ height: 1 + i * 1.5 }} />
        </button>
      ))}
    </div>
  );
}
