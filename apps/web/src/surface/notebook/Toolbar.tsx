import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import {
  AlertTriangle,
  Check,
  CloudOff,
  Ellipsis,
  Eraser,
  FilePlus2,
  Highlighter,
  Loader2,
  Lock,
  Minus,
  PanelLeft,
  PenLine,
  Plus,
  Printer,
  Redo2,
  Undo2,
} from "lucide-react";
import { t, type MessageKey } from "@nibloft/shared";
import { resolveStrokeColor, type StrokeColor } from "@nibloft/surface";
import { Popover } from "../../database/Popover";
import type { SurfaceStatus } from "../store";
import { HIGHLIGHTER_COLORS, PEN_COLORS, widthsOf, type ToolId, type ToolSettings } from "../ink/tools";
import type { FingerDrawing } from "../ink/policy";
import { REAL_SIZE, zoomStep, type ZoomMode } from "./layout";

export const iconBtn =
  "flex h-8 min-w-8 shrink-0 items-center justify-center rounded-md px-1.5 text-neutral-600 outline-none transition hover:bg-neutral-100 hover:text-neutral-900 focus-visible:ring-2 focus-visible:ring-neutral-400/60 disabled:opacity-40 disabled:hover:bg-transparent dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100";
export const menuRow =
  "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 focus-visible:bg-neutral-100 outline-none dark:hover:bg-neutral-800 dark:focus-visible:bg-neutral-800";

export const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The names of the swatches, for their tooltips and labels (colour is never the only cue). */
const COLOR_NAMES: Record<string, MessageKey> = {
  default: "ink.colorBlack",
  blue: "ink.colorBlue",
  red: "ink.colorRed",
  green: "ink.colorGreen",
  yellow: "ink.colorYellow",
  "#7c3aedff": "ink.colorPurple",
  "#c2410cff": "ink.colorOrange",
  "#4ade8066": "ink.colorGreen",
  "#f472b666": "ink.colorPink",
  "#60a5fa66": "ink.colorBlue",
};

export const colorName = (color: StrokeColor) => t(COLOR_NAMES[color] ?? "ink.colorCustom");

export interface ToolbarProps {
  editable: boolean;
  narrow: boolean;
  tools: ToolSettings;
  onTools: (next: ToolSettings) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onAddSheet: () => void;
  scale: number;
  zoomMode: ZoomMode;
  onZoom: (next: number | "fit-width") => void;
  stripOpen: boolean;
  onStrip: () => void;
  status: SurfaceStatus;
  onPrint: () => void;
  darkTheme: boolean;
  darkPaper: boolean;
  onDarkPaper: (dark: boolean) => void;
}

const percent = (scale: number) => `${Math.round((scale / REAL_SIZE) * 100)}%`;

/** The Notebook's one slim bar: tools and their style, undo, sheets, zoom, and a menu with the rest. */
export function NotebookToolbar(props: ToolbarProps) {
  const { editable, narrow, tools, onTools, scale, zoomMode, onZoom } = props;
  const [styleMenu, setStyleMenu] = useState<HTMLElement | null>(null);
  const [more, setMore] = useState<HTMLElement | null>(null);
  const setTool = (tool: ToolId) => onTools({ ...tools, tool });

  const toolButtons: { id: ToolId; icon: ReactNode; label: string; key: string }[] = [
    { id: "pen", icon: <PenLine size={15} />, label: t("ink.pen"), key: "P" },
    { id: "highlighter", icon: <Highlighter size={15} />, label: t("ink.highlighter"), key: "H" },
    { id: "eraser", icon: <Eraser size={15} />, label: t("ink.eraser"), key: "E" },
  ];

  const style = <ToolStyle tools={tools} onTools={onTools} />;

  return (
    <div
      className="flex h-11 min-w-0 shrink-0 items-center gap-1 border-b border-neutral-200 bg-white px-(--nt-bar-gutter) text-sm dark:border-neutral-800 dark:bg-neutral-900 print:hidden [[data-surface-focused]_&]:pr-12"
      role="toolbar"
      aria-label={t("notebook.toolbar")}
      data-notebook-toolbar
    >
      <button
        type="button"
        className={`${iconBtn} ${props.stripOpen ? "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : ""}`}
        onClick={props.onStrip}
        aria-pressed={props.stripOpen}
        title={props.stripOpen ? t("notebook.hideSheets") : t("notebook.showSheets")}
        aria-label={props.stripOpen ? t("notebook.hideSheets") : t("notebook.showSheets")}
      >
        <PanelLeft size={16} />
      </button>

      {editable && (
        <>
          <div className="ml-1 flex items-center rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800/80" role="radiogroup" aria-label={t("ink.tools")}>
            {toolButtons.map((b) => (
              <button
                key={b.id}
                type="button"
                role="radio"
                aria-checked={tools.tool === b.id}
                title={`${b.label} (${b.key})`}
                aria-label={b.label}
                aria-keyshortcuts={b.key}
                onClick={(e) => (tools.tool === b.id && narrow ? setStyleMenu(e.currentTarget) : setTool(b.id))}
                className={`flex h-7 w-7 items-center justify-center rounded-md outline-none transition focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
                  tools.tool === b.id
                    ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-950 dark:text-neutral-100"
                    : "text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
                }`}
                data-tool={b.id}
              >
                {b.icon}
              </button>
            ))}
          </div>
          {narrow ? (
            <button
              type="button"
              className={iconBtn}
              onClick={(e) => setStyleMenu(e.currentTarget)}
              title={t("ink.style")}
              aria-label={t("ink.style")}
              aria-haspopup="dialog"
            >
              <StyleGlyph tools={tools} />
            </button>
          ) : (
            style
          )}
          <HistoryButtons {...props} />
          {!narrow && (
            <button
              type="button"
              className={iconBtn}
              onClick={props.onAddSheet}
              title={`${t("notebook.addSheet")} (N)`}
              aria-label={t("notebook.addSheet")}
              aria-keyshortcuts="N"
            >
              <FilePlus2 size={15} />
            </button>
          )}
        </>
      )}

      <div className="min-w-0 flex-1" />
      <SaveStatus status={props.status} compact={narrow} />

      {!narrow && (
        <div className="flex items-center" role="group" aria-label={t("notebook.zoom")}>
          <button
            type="button"
            className={iconBtn}
            onClick={() => onZoom(zoomStep(scale, -1))}
            title={`${t("notebook.zoomOut")} (−)`}
            aria-label={t("notebook.zoomOut")}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className={`${iconBtn} w-14 text-xs tabular-nums`}
            onClick={() => onZoom("fit-width")}
            title={`${t("notebook.fitWidth")} (0)`}
            aria-label={`${t("notebook.zoom")}: ${percent(scale)}. ${t("notebook.fitWidth")}`}
            data-notebook-zoom
          >
            {zoomMode === "fit-width" ? t("notebook.fitWidthShort") : percent(scale)}
          </button>
          <button
            type="button"
            className={iconBtn}
            onClick={() => onZoom(zoomStep(scale, 1))}
            title={`${t("notebook.zoomIn")} (+)`}
            aria-label={t("notebook.zoomIn")}
          >
            <Plus size={14} />
          </button>
        </div>
      )}

      <button
        type="button"
        className={iconBtn}
        onClick={(e) => setMore(e.currentTarget)}
        title={t("notebook.more")}
        aria-label={t("notebook.more")}
        aria-haspopup="menu"
      >
        <Ellipsis size={16} />
      </button>

      {styleMenu && (
        <Popover anchor={styleMenu} onClose={() => setStyleMenu(null)} width={250}>
          <div className="p-1">{style}</div>
        </Popover>
      )}
      {more && (
        <Popover anchor={more} onClose={() => setMore(null)} width={260}>
          <div role="menu" aria-label={t("notebook.more")}>
            {narrow && editable && (
              <button type="button" role="menuitem" className={menuRow} onClick={() => (props.onAddSheet(), setMore(null))}>
                <FilePlus2 size={14} /> {t("notebook.addSheet")}
              </button>
            )}
            {narrow && (
              <div className="flex items-center gap-1 px-2 py-1" role="group" aria-label={t("notebook.zoom")}>
                <button
                  type="button"
                  className={iconBtn}
                  onClick={() => onZoom(zoomStep(scale, -1))}
                  aria-label={t("notebook.zoomOut")}
                  title={t("notebook.zoomOut")}
                >
                  <Minus size={14} />
                </button>
                <span className="w-12 text-center text-xs tabular-nums">{percent(scale)}</span>
                <button
                  type="button"
                  className={iconBtn}
                  onClick={() => onZoom(zoomStep(scale, 1))}
                  aria-label={t("notebook.zoomIn")}
                  title={t("notebook.zoomIn")}
                >
                  <Plus size={14} />
                </button>
                <button type="button" className={`${iconBtn} ml-auto text-xs`} onClick={() => onZoom("fit-width")}>
                  {t("notebook.fitWidth")}
                </button>
              </div>
            )}
            {editable && <FingerDrawingChoice tools={tools} onTools={onTools} name="finger-drawing" off={t("ink.fingerOff")} />}
            {props.darkTheme && (
              <label className={`${menuRow} cursor-pointer`}>
                <input type="checkbox" checked={props.darkPaper} onChange={(e) => props.onDarkPaper(e.target.checked)} className="accent-neutral-700" />
                {t("notebook.darkPaper")}
              </label>
            )}
            <button type="button" role="menuitem" className={menuRow} onClick={() => (setMore(null), props.onPrint())}>
              <Printer size={14} /> {t("notebook.print")}
            </button>
          </div>
        </Popover>
      )}
    </div>
  );
}

/** Undo and redo, after a line that sets them apart from the tools. */
export function HistoryButtons({ canUndo, canRedo, onUndo, onRedo }: Pick<ToolbarProps, "canUndo" | "canRedo" | "onUndo" | "onRedo">) {
  return (
    <>
      <span className="mx-1 h-5 w-px shrink-0 bg-neutral-200 dark:bg-neutral-700" aria-hidden />
      <button
        type="button"
        className={iconBtn}
        onClick={onUndo}
        disabled={!canUndo}
        title={`${t("ink.undo")} (${isMac() ? "⌘" : "Ctrl+"}Z)`}
        aria-label={t("ink.undo")}
        aria-keyshortcuts="Control+Z Meta+Z"
      >
        <Undo2 size={15} />
      </button>
      <button
        type="button"
        className={iconBtn}
        onClick={onRedo}
        disabled={!canRedo}
        title={`${t("ink.redo")} (${isMac() ? "⇧⌘Z" : "Ctrl+Y"})`}
        aria-label={t("ink.redo")}
        aria-keyshortcuts="Shift+Meta+Z Control+Y"
      >
        <Redo2 size={15} />
      </button>
    </>
  );
}

/** The "finger drawing" choice of the menus; `off` says what a finger does instead. */
export function FingerDrawingChoice({ tools, onTools, name, off }: { tools: ToolSettings; onTools: (next: ToolSettings) => void; name: string; off: string }) {
  return (
    <fieldset className="px-2 py-1">
      <legend className="pb-1 text-xs text-neutral-500">{t("ink.fingerDrawing")}</legend>
      {(["auto", "on", "off"] as FingerDrawing[]).map((value) => (
        <label key={value} className={`${menuRow} cursor-pointer`}>
          <input
            type="radio"
            name={name}
            checked={tools.fingerDrawing === value}
            onChange={() => onTools({ ...tools, fingerDrawing: value })}
            className="accent-neutral-700"
          />
          {value === "off" ? off : t(value === "auto" ? "ink.fingerAuto" : "ink.fingerOn")}
        </label>
      ))}
    </fieldset>
  );
}

/** One choice of a row of them: a colour, a fill, a width, a size. `inked`: it is drawn in the text's colour. */
export function Choice({
  on,
  label,
  inked,
  className = "",
  ...button
}: ButtonHTMLAttributes<HTMLButtonElement> & { on: boolean; label: string; inked?: boolean }) {
  const look = on
    ? `bg-neutral-100 dark:bg-neutral-800${inked ? " text-neutral-900 dark:text-neutral-100" : ""}`
    : `hover:bg-neutral-100 dark:hover:bg-neutral-800${inked ? " text-neutral-500 dark:text-neutral-400" : ""}`;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      title={label}
      aria-label={label}
      {...button}
      className={`flex h-7 w-7 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${className} ${look}`}
    />
  );
}

export function ColorSwatches<C extends string>({
  colors,
  current,
  name,
  paint,
  onPick,
}: {
  colors: readonly C[];
  current?: C;
  name: (color: C) => string;
  /** The swatch's paint; none for the colour that follows the theme. */
  paint: (color: C) => string | undefined;
  onPick: (color: C) => void;
}) {
  return (
    <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("ink.color")}>
      {colors.map((color) => {
        const background = paint(color);
        return (
          <Choice key={color} on={current === color} label={name(color)} onClick={() => onPick(color)}>
            <span
              className={`block h-4 w-4 rounded-full ${background === undefined ? "bg-neutral-900 dark:bg-neutral-100" : ""} ${current === color ? "ring-2 ring-neutral-400 ring-offset-1 ring-offset-white dark:ring-offset-neutral-900" : ""}`}
              style={background === undefined ? undefined : { background }}
            />
          </Choice>
        );
      })}
    </div>
  );
}

/** The colours and widths of the current tool (the eraser: its mode and size). */
export function ToolStyle({ tools, onTools }: { tools: ToolSettings; onTools: (next: ToolSettings) => void }) {
  const tool = tools.tool;
  const widths = widthsOf(tool);
  if (tool === "eraser") {
    return (
      <div className="flex flex-wrap items-center gap-1">
        <div className="flex items-center rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800/80" role="radiogroup" aria-label={t("ink.eraserMode")}>
          {(["stroke", "precise"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={tools.eraser.mode === mode}
              onClick={() => onTools({ ...tools, eraser: { ...tools.eraser, mode } })}
              title={`${t(mode === "stroke" ? "ink.eraserStroke" : "ink.eraserPrecise")}${mode === "stroke" ? "" : " (E)"}`}
              className={`h-7 rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${
                tools.eraser.mode === mode
                  ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-950 dark:text-neutral-100"
                  : "text-neutral-500 dark:text-neutral-400"
              }`}
            >
              {t(mode === "stroke" ? "ink.eraserStrokeShort" : "ink.eraserPreciseShort")}
            </button>
          ))}
        </div>
        <Widths
          values={widths}
          current={tools.eraser.size}
          label={(n) => t("ink.eraserSize", { n })}
          onPick={(size) => onTools({ ...tools, eraser: { ...tools.eraser, size } })}
          eraser
        />
      </div>
    );
  }
  const colors = tool === "pen" ? PEN_COLORS : HIGHLIGHTER_COLORS;
  const current = tools[tool];
  return (
    <div className="flex flex-wrap items-center gap-1">
      <ColorSwatches
        colors={colors}
        current={current.color}
        name={colorName}
        paint={swatch}
        onPick={(color) => onTools({ ...tools, [tool]: { ...current, color } })}
      />
      <Widths
        values={widths}
        current={current.width}
        label={(n) => t("ink.width", { n })}
        onPick={(width) => onTools({ ...tools, [tool]: { ...current, width } })}
      />
    </div>
  );
}

/** A swatch shows the colour as it looks on light paper, opaque enough to be seen. */
const swatch = (color: StrokeColor) => {
  const hex = resolveStrokeColor(color, false);
  return hex.length === 9 && hex.slice(7) !== "ff" ? `${hex.slice(0, 7)}cc` : hex.slice(0, 7);
};

export function Widths({
  values,
  current,
  onPick,
  label,
  eraser,
}: {
  values: readonly number[];
  current: number;
  onPick: (v: number) => void;
  label: (n: number) => string;
  eraser?: boolean;
}) {
  return (
    <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("ink.thickness")}>
      {values.map((value, i) => (
        <Choice
          key={value}
          on={current === value}
          inked
          label={label(i + 1)}
          title={`${label(i + 1)} (${i + 1})`}
          aria-keyshortcuts={String(i + 1)}
          onClick={() => onPick(value)}
        >
          <span
            className={`block rounded-full ${eraser ? "border border-current" : "bg-current"}`}
            style={{ width: 3 + i * (eraser ? 4 : 3), height: 3 + i * (eraser ? 4 : 3) }}
          />
        </Choice>
      ))}
    </div>
  );
}

export function StyleGlyph({ tools }: { tools: ToolSettings }) {
  if (tools.tool === "eraser") return <span className="block h-3.5 w-3.5 rounded-full border-2 border-current" />;
  const current = tools[tools.tool];
  return <span className="block h-4 w-4 rounded-full ring-1 ring-black/10 dark:ring-white/40" style={{ background: swatch(current.color) }} />;
}

/** Where the notebook's changes are: saved, on their way, kept on this device, refused, or not possible. */
export function SaveStatus({ status, compact }: { status: SurfaceStatus; compact?: boolean }) {
  const view: Record<SurfaceStatus["state"], { icon: ReactNode; text: string; tone: string }> = {
    saved: { icon: <Check size={13} />, text: t("notebook.saved"), tone: "text-neutral-400 dark:text-neutral-500" },
    saving: { icon: <Loader2 size={13} className="motion-safe:animate-spin" />, text: t("notebook.saving"), tone: "text-neutral-500" },
    offline: {
      icon: <CloudOff size={13} />,
      text: t(status.durable === false || !status.pending ? "surfaceSync.offline" : "notebook.offline"),
      tone: "text-amber-700 dark:text-amber-400",
    },
    conflict: { icon: <AlertTriangle size={13} />, text: t("notebook.conflict"), tone: "text-amber-700 dark:text-amber-400" },
    readOnly: {
      icon: <Lock size={13} />,
      text: status.readOnlyReason === "locked" ? t("notebook.locked") : t("notebook.viewOnly"),
      tone: "text-neutral-500",
    },
  };
  const v = view[status.state];
  return (
    <span className={`flex shrink-0 items-center gap-1 px-1 text-xs ${v.tone}`} role="status" aria-live="polite" title={v.text} data-save-status={status.state}>
      {v.icon}
      <span className={compact ? "sr-only" : ""}>{v.text}</span>
    </span>
  );
}
