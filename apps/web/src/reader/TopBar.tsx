import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  ChevronRight,
  Columns2,
  Download,
  Ellipsis,
  Eraser,
  ExternalLink,
  Highlighter,
  Minus,
  MousePointer2,
  PanelRight,
  PenLine,
  Plus,
  Redo2,
  Search,
  Settings2,
  SquareDashed,
  Undo2,
} from "lucide-react";
import { t, type FileInfo } from "@nibloft/shared";
import { MenuButton } from "../components/SidebarLayout";
import { Popover } from "../database/Popover";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { captureContentAccess, contentLinkEvents } from "../lib/content-access";
import { attachmentAccessId } from "../lib/resource-authorization";
import { hasSplitRoom, openInSidePane } from "../lib/panes";
import { isMac } from "../components/QuickCapture";
import { ColorDot } from "../components/AnnotationColors";
import { ANNOTATION_HEX } from "../lib/reader";
import type { Tool } from "./context";
import { HIGHLIGHTER_COLORS, PEN_COLORS, type PenState } from "./interactions";
import { INK_WIDTHS } from "./ink";
import { zoomStep } from "./layout";

const iconBtn =
  "flex h-8 min-w-8 items-center justify-center rounded-md px-1.5 text-neutral-600 outline-none transition hover:bg-neutral-100 hover:text-neutral-900 focus-visible:ring-2 focus-visible:ring-neutral-400/60 disabled:opacity-40 disabled:hover:bg-transparent dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100";
const menuRow = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800";

/** The zoom as people read it: 100% is the size on paper. */
export const percent = (scale: number) => `${Math.round(scale * 100)}%`;

/**
 * The reader's one slim bar, in the style of a page's header: where the file is (its page as a quiet link), the page
 * shown, the zoom, the tools, the side panel and a menu with the rest. On a narrow screen it keeps the essentials.
 */
export function TopBar({
  info,
  narrow = false,
  embedded = false,
  page,
  pageCount,
  onPage,
  scale,
  zoomMode,
  onZoom,
  tool,
  onTool,
  editable = false,
  pen,
  panel,
  onPanel,
  onFind,
}: {
  info: FileInfo;
  narrow?: boolean;
  embedded?: boolean;
  page?: number;
  pageCount?: number;
  onPage?: (page: number) => void;
  scale?: number;
  zoomMode?: "fit-width" | "fit-page" | "custom";
  onZoom?: (next: number | "fit-width" | "fit-page") => void;
  tool?: Tool;
  onTool?: (tool: Tool) => void;
  /** Whether the file can be drawn on now: not while it is checked whose drafts may show, although the person may annotate. */
  editable?: boolean;
  pen?: PenState;
  panel?: boolean;
  onPanel?: () => void;
  onFind?: () => void;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [zoomMenu, setZoomMenu] = useState<HTMLElement | null>(null);
  const [penMenu, setPenMenu] = useState<HTMLElement | null>(null);
  const ready = page !== undefined && pageCount !== undefined;
  const downloadEvents = contentLinkEvents(captureContentAccess(attachmentAccessId(info.file.id), info.workspace.id));
  const canAnnotate = info.permissions.canAnnotate;
  const mod = isMac() ? "⌘" : "Ctrl+";

  const tools: { id: Tool; icon: ReactNode; label: string; key?: string }[] = [
    { id: "select", icon: <MousePointer2 size={15} />, label: t("reader.toolSelect"), key: "Esc" },
    { id: "highlight", icon: <Highlighter size={15} />, label: t("reader.toolHighlight") },
    { id: "pen", icon: <PenLine size={15} />, label: t("reader.toolPen") },
    { id: "region", icon: <SquareDashed size={15} />, label: t("reader.toolRegion") },
  ];

  return (
    <header
      className="print:hidden relative z-20 flex h-11 shrink-0 items-center gap-1 border-b border-neutral-200 bg-white px-(--nt-bar-gutter) text-sm dark:border-neutral-800 dark:bg-neutral-900 [[data-surface-focused]_&]:pr-12"
      data-reader-bar
    >
      <nav className="flex min-w-0 flex-1 items-center gap-1 text-neutral-500" aria-label={t("reader.where")}>
        {!embedded && <MenuButton />}
        {!embedded && !narrow && (
          <span className="flex min-w-0 shrink items-center gap-1">
            <Link
              to={`/page/${info.page.id}`}
              className="truncate rounded px-1 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              title={pageTitle(info.page.title)}
              data-reader-page-link
            >
              <PageGlyph icon={info.page.icon} kind={info.page.kind as "page"} pageType={info.page.pageType} generic={false} /> {pageTitle(info.page.title)}
            </Link>
            <ChevronRight size={14} className="shrink-0" />
          </span>
        )}
        {!embedded && (
          <span className="min-w-0 truncate px-1 text-neutral-800 dark:text-neutral-200" title={info.file.filename} data-reader-title>
            {info.file.filename}
          </span>
        )}
      </nav>

      {ready && <PageIndicator page={page} count={pageCount} onPage={onPage!} />}

      {ready && !narrow && scale !== undefined && (
        <div className="flex items-center" role="group" aria-label={t("reader.zoom")}>
          <button
            type="button"
            className={iconBtn}
            onClick={() => onZoom?.(zoomStep(scale, -1))}
            title={`${t("reader.zoomOut")} (−)`}
            aria-label={t("reader.zoomOut")}
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className={`${iconBtn} w-14 text-xs tabular-nums`}
            onClick={(e) => setZoomMenu(e.currentTarget)}
            title={t("reader.zoom")}
            aria-haspopup="menu"
            data-reader-zoom
          >
            {zoomMode === "fit-width" ? t("reader.fitWidthShort") : zoomMode === "fit-page" ? t("reader.fitPageShort") : percent(scale)}
          </button>
          <button
            type="button"
            className={iconBtn}
            onClick={() => onZoom?.(zoomStep(scale, 1))}
            title={`${t("reader.zoomIn")} (+)`}
            aria-label={t("reader.zoomIn")}
          >
            <Plus size={14} />
          </button>
        </div>
      )}

      {ready && canAnnotate && tool && (
        <div
          className="ml-1 flex items-center rounded-lg bg-neutral-100 p-0.5 dark:bg-neutral-800/80"
          role="radiogroup"
          aria-label={t("reader.tools")}
          data-reader-tools
        >
          {/* Greyed only after a moment, so that nothing flickers when the checks are quick. */}
          {tools.map((x) => (
            <button
              key={x.id}
              type="button"
              role="radio"
              aria-checked={tool === x.id}
              title={x.key ? `${x.label} (${x.key})` : x.label}
              aria-label={x.label}
              disabled={!editable && x.id !== "select"}
              onClick={(e) => {
                if (x.id === "pen" && tool === "pen") return setPenMenu(e.currentTarget);
                onTool?.(x.id);
                if (x.id === "pen") setPenMenu(e.currentTarget);
              }}
              className={`flex h-7 w-7 items-center justify-center rounded-md outline-none transition focus-visible:ring-2 focus-visible:ring-neutral-400/60 disabled:pointer-events-none disabled:opacity-40 disabled:delay-300 disabled:starting:opacity-100 ${
                tool === x.id
                  ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-950 dark:text-neutral-100"
                  : "text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
              }`}
              data-tool={x.id}
            >
              {x.id === "pen" && tool === "pen" && pen ? <PenGlyph pen={pen} /> : x.icon}
            </button>
          ))}
        </div>
      )}

      {ready && (
        <button
          type="button"
          className={`${iconBtn} ${panel ? "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : ""}`}
          onClick={onPanel}
          title={t("reader.panel")}
          aria-label={t("reader.panel")}
          aria-pressed={!!panel}
          data-reader-panel-toggle
        >
          <PanelRight size={16} />
        </button>
      )}
      <button
        type="button"
        className={iconBtn}
        onClick={(e) => setMenu(e.currentTarget)}
        title={t("reader.more")}
        aria-label={t("reader.more")}
        aria-haspopup="menu"
        data-reader-menu
      >
        <Ellipsis size={16} />
      </button>

      {zoomMenu && onZoom && (
        <Popover anchor={zoomMenu} onClose={() => setZoomMenu(null)} width={170}>
          <div role="menu">
            {(["fit-width", "fit-page"] as const).map((m) => (
              <button key={m} type="button" role="menuitem" className={menuRow} onClick={() => (onZoom(m), setZoomMenu(null))}>
                {t(m === "fit-width" ? "reader.fitWidth" : "reader.fitPage")}
                {m === "fit-width" && <kbd className="ml-auto text-xs text-neutral-400">0</kbd>}
              </button>
            ))}
            <div className="my-1 h-px bg-neutral-100 dark:bg-neutral-800" />
            {[0.5, 0.75, 1, 1.25, 1.5, 2, 3].map((z) => (
              <button key={z} type="button" role="menuitem" className={`${menuRow} tabular-nums`} onClick={() => (onZoom(z), setZoomMenu(null))}>
                {percent(z)}
              </button>
            ))}
          </div>
        </Popover>
      )}

      {penMenu && pen && tool === "pen" && <PenOptions anchor={penMenu} pen={pen} onClose={() => setPenMenu(null)} />}

      {menu && (
        <Popover anchor={menu} onClose={() => setMenu(null)} width={250}>
          <div role="menu" onClick={() => setMenu(null)}>
            {onFind && (
              <button type="button" role="menuitem" className={menuRow} onClick={onFind}>
                <Search size={15} className="text-neutral-500" /> {t("reader.find")} <kbd className="ml-auto text-xs text-neutral-400">{mod}F</kbd>
              </button>
            )}
            {onZoom && narrow && (
              <>
                <button type="button" role="menuitem" className={menuRow} onClick={() => onZoom(zoomStep(scale ?? 1, 1))}>
                  <Plus size={15} className="text-neutral-500" /> {t("reader.zoomIn")}
                </button>
                <button type="button" role="menuitem" className={menuRow} onClick={() => onZoom(zoomStep(scale ?? 1, -1))}>
                  <Minus size={15} className="text-neutral-500" /> {t("reader.zoomOut")}
                </button>
              </>
            )}
            {onZoom && (
              <>
                <button type="button" role="menuitem" className={menuRow} onClick={() => onZoom("fit-width")}>
                  <span className="w-[15px]" /> {t("reader.fitWidth")}
                </button>
                <button type="button" role="menuitem" className={menuRow} onClick={() => onZoom("fit-page")}>
                  <span className="w-[15px]" /> {t("reader.fitPage")}
                </button>
                <div className="my-1 h-px bg-neutral-100 dark:bg-neutral-800" />
              </>
            )}
            <a role="menuitem" className={menuRow} href={`${info.file.url}?download`} download={info.file.filename} {...downloadEvents}>
              <Download size={15} className="text-neutral-500" /> {t("reader.download")}
            </a>
            <a role="menuitem" className={menuRow} href={info.file.url} target="_blank" rel="noopener" {...downloadEvents}>
              <ExternalLink size={15} className="text-neutral-500" /> {t("reader.openOriginal")}
            </a>
            {!embedded && hasSplitRoom() && (
              <button
                type="button"
                role="menuitem"
                className={menuRow}
                onClick={() => openInSidePane(`/page/${info.page.id}`)}
                data-prefetch={`/page/${info.page.id}`}
              >
                <Columns2 size={15} className="text-neutral-500" />{" "}
                <span className="truncate">{t("reader.openPageToSide", { page: pageTitle(info.page.title) })}</span>
              </button>
            )}
            <div className="my-1 h-px bg-neutral-100 dark:bg-neutral-800" />
            <Link role="menuitem" className={menuRow} to="/account/reading">
              <Settings2 size={15} className="text-neutral-500" /> {t("reader.settings")}
            </Link>
          </div>
        </Popover>
      )}
    </header>
  );
}

/** "12 / 240"; a click lets one type the page to go to. */
function PageIndicator({ page, count, onPage }: { page: number; count: number; onPage: (page: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  if (editing)
    return (
      <form
        className="flex items-center gap-1 text-xs text-neutral-500 tabular-nums"
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(value);
          if (Number.isFinite(n) && n >= 1) onPage(Math.min(count, Math.round(n)) - 1);
          setEditing(false);
        }}
      >
        <input
          autoFocus
          inputMode="numeric"
          value={value}
          onChange={(e) => setValue(e.target.value.replace(/\D/g, ""))}
          onBlur={() => setEditing(false)}
          onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), setEditing(false))}
          aria-label={t("reader.goToPage")}
          className="h-7 w-12 rounded-md border border-neutral-300 bg-white px-1.5 text-center text-xs outline-none focus:border-neutral-500 dark:border-neutral-700 dark:bg-neutral-900"
          data-reader-page-input
        />
        <span>/ {count}</span>
      </form>
    );
  return (
    <button
      type="button"
      onClick={() => (setValue(String(page + 1)), setEditing(true))}
      className="h-8 shrink-0 rounded-md px-2 text-xs whitespace-nowrap text-neutral-500 tabular-nums hover:bg-neutral-100 dark:hover:bg-neutral-800"
      title={t("reader.goToPage")}
      data-reader-page-indicator
    >
      {page + 1} / {count}
    </button>
  );
}

function PenGlyph({ pen }: { pen: PenState }) {
  const icon = pen.tool === "eraser" ? <Eraser size={15} /> : pen.tool === "highlighter" ? <Highlighter size={15} /> : <PenLine size={15} />;
  return (
    <span className="relative flex items-center">
      {icon}
      {pen.tool !== "eraser" && (
        <span className="absolute -right-1 -bottom-1 h-2 w-2 rounded-full ring-1 ring-white dark:ring-neutral-950" style={{ background: inkHex(pen.color) }} />
      )}
    </span>
  );
}

const inkHex = (c: string) => (c.startsWith("#") ? c : ((ANNOTATION_HEX as Record<string, string>)[c] ?? c));

/** The pen's small menu: pen, highlighter or eraser, a color, a width; undo and redo. */
function PenOptions({ anchor, pen, onClose }: { anchor: HTMLElement; pen: PenState; onClose: () => void }) {
  const kinds = [
    { id: "pen" as const, icon: <PenLine size={15} />, label: t("reader.pen") },
    { id: "highlighter" as const, icon: <Highlighter size={15} />, label: t("reader.highlighter") },
    { id: "eraser" as const, icon: <Eraser size={15} />, label: t("reader.eraser") },
  ];
  const colors = pen.tool === "highlighter" ? HIGHLIGHTER_COLORS.map(String) : PEN_COLORS.map((p) => p.color);
  const choice = (on: boolean) =>
    `flex h-8 w-8 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-neutral-400/60 ${on ? "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : "text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"}`;
  return (
    <Popover anchor={anchor} onClose={onClose} width={214}>
      <div className="space-y-1.5 p-1" data-pen-options>
        <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("reader.toolPen")}>
          {kinds.map((k) => (
            <button
              key={k.id}
              type="button"
              role="radio"
              aria-checked={pen.tool === k.id}
              className={choice(pen.tool === k.id)}
              onClick={() => pen.set({ tool: k.id })}
              title={k.label}
              aria-label={k.label}
            >
              {k.icon}
            </button>
          ))}
          <span className="mx-0.5 h-5 w-px bg-neutral-200 dark:bg-neutral-700" />
          <button
            type="button"
            className={choice(false)}
            disabled={!pen.canUndo}
            onClick={pen.undo}
            title={`${t("reader.undo")} (${isMac() ? "⌘" : "Ctrl+"}Z)`}
            aria-label={t("reader.undo")}
          >
            <Undo2 size={15} />
          </button>
          <button type="button" className={choice(false)} disabled={!pen.canRedo} onClick={pen.redo} title={t("reader.redo")} aria-label={t("reader.redo")}>
            <Redo2 size={15} />
          </button>
        </div>
        {pen.tool !== "eraser" && (
          <>
            <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("reader.color")}>
              {colors.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={pen.color === c}
                  className={choice(pen.color === c)}
                  onClick={() => pen.set({ color: c })}
                  aria-label={c}
                >
                  <ColorDot color={inkHex(c)} size={16} className={pen.color === c ? "ring-2 ring-neutral-400" : ""} />
                </button>
              ))}
            </div>
            <div className="flex items-center gap-0.5" role="radiogroup" aria-label={t("reader.width")}>
              {([0, 1, 2] as const).map((w) => {
                // Shown about as wide as it draws, within the button.
                const px = INK_WIDTHS[pen.tool === "highlighter" ? "highlighter" : "pen"][w];
                const dot = Math.min(18, pen.tool === "highlighter" ? 4 + px * 0.5 : 2 + px * 2);
                return (
                  <button
                    key={w}
                    type="button"
                    role="radio"
                    aria-checked={pen.width === w}
                    className={choice(pen.width === w)}
                    onClick={() => pen.set({ width: w })}
                    aria-label={t("reader.widthN", { n: w + 1 })}
                  >
                    <span
                      className="rounded-full"
                      style={{ width: dot, height: dot, background: inkHex(pen.color), opacity: pen.tool === "highlighter" ? 0.6 : 1 }}
                    />
                  </button>
                );
              })}
            </div>
          </>
        )}
        <p className="px-1 text-[11px] leading-snug text-neutral-400">{t("reader.penHint")}</p>
      </div>
    </Popover>
  );
}
