import { useState, type ReactNode } from "react";
import { Ellipsis, Eraser, FilePlus2, Highlighter, Minus, PanelLeft, PenLine, Plus, Printer } from "lucide-react";
import { t } from "@nibloft/shared";
import { Popover } from "../../database/Popover";
import type { SurfaceStatus } from "../store";
import type { ToolId, ToolSettings } from "../ink/tools";
import { REAL_SIZE, zoomStep, type ZoomMode } from "./layout";
import { FingerDrawingChoice, HistoryButtons, iconBtn, menuRow, SaveStatus, StyleGlyph, ToolStyle } from "../ToolbarParts";

interface ToolbarProps {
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
