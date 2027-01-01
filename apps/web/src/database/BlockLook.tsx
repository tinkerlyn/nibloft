import { useState, type CSSProperties, type ReactNode } from "react";
import { Ban, Bold, ChevronRight, Heading1, Heading2, Heading3, Italic, MoreHorizontal, Strikethrough, Type, Underline } from "lucide-react";
import { OPTION_COLORS, t, type MessageKey, type OptionColor } from "@nibloft/shared";
import { Popover } from "./Popover";

export const TITLE_STYLES = ["text", "h1", "h2", "h3"] as const;
/** The title's size, as the page's own text: a paragraph or a heading. Null keeps the database block's own look. */
export type TitleStyle = (typeof TITLE_STYLES)[number];
export const TITLE_MARKS = ["bold", "italic", "underline", "strike"] as const;
export type TitleMark = (typeof TITLE_MARKS)[number];

/** How a database block is shown, as kept on the block (databaseBlock attrs). */
export interface BlockLook {
  /** The view tabs and their +. */
  hideViews: boolean;
  /** Filter, Sort, Group, Properties… and the filter chips. */
  hideTools: boolean;
  /** No title, where the page says itself what the rows are. */
  hideTitle: boolean;
  /** The title as plain text, not a link to the database (and no open button). */
  hideLink: boolean;
  /** No database icon, and no linked-view marker. */
  hideIcon: boolean;
  titleStyle: TitleStyle | null;
  titleFormat: TitleMark[];
  titleColor: OptionColor | null;
  /** A chevron before the title folds the rows away, like a toggle heading. */
  collapsible: boolean;
}

const isStyle = (v: unknown): v is TitleStyle => (TITLE_STYLES as readonly unknown[]).includes(v);
const isColor = (v: unknown): v is OptionColor => (OPTION_COLORS as readonly unknown[]).includes(v);

/** The block's look from its attributes, ignoring values it doesn't know. */
export function blockLook(attrs: Record<string, unknown>): BlockLook {
  const format = Array.isArray(attrs.titleFormat) ? attrs.titleFormat : [];
  return {
    hideViews: !!attrs.hideViews,
    hideTools: !!attrs.hideTools,
    hideTitle: !!attrs.hideTitle,
    hideLink: !!attrs.hideLink,
    hideIcon: !!attrs.hideIcon,
    titleStyle: isStyle(attrs.titleStyle) ? attrs.titleStyle : null,
    titleFormat: TITLE_MARKS.filter((m) => format.includes(m)),
    titleColor: isColor(attrs.titleColor) ? attrs.titleColor : null,
    collapsible: !!attrs.collapsible,
  };
}

// The sizes of the page's paragraphs and headings (index.css, .nibloft-content h1…h3).
const SIZE: Record<TitleStyle | "default", string> = { default: "text-lg", text: "text-base", h1: "text-3xl", h2: "text-2xl", h3: "text-xl" };
const WEIGHT: Record<TitleStyle | "default", string> = { default: "font-semibold", text: "font-normal", h1: "font-bold", h2: "font-semibold", h3: "font-semibold" };

/** The size and weight of the title's line: its icons follow it. */
export function titleLineClass(look: BlockLook) {
  const style = look.titleStyle ?? "default";
  return `${SIZE[style]} ${look.titleFormat.includes("bold") ? "font-bold" : WEIGHT[style]}`;
}

/** Italic, underline, strikethrough and color of the title's text. */
export function titleTextProps(look: BlockLook): { className: string; style: CSSProperties; "data-color"?: OptionColor } {
  const lines = [look.titleFormat.includes("underline") && "underline", look.titleFormat.includes("strike") && "line-through"].filter(Boolean);
  return {
    className: look.titleFormat.includes("italic") ? "italic" : "",
    style: lines.length ? { textDecorationLine: lines.join(" ") } : {},
    ...(look.titleColor ? { "data-color": look.titleColor } : {}),
  };
}

const COLLAPSED_KEY = "nibloft.databaseBlock.collapsed";

/** Whether a collapsible block is open: each reader's own, like toggles, kept in this browser. Open at first. */
export function useBlockOpen(key: string): [boolean, (open: boolean) => void] {
  const read = (): string[] => {
    try {
      const list: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
      return Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
    } catch {
      return [];
    }
  };
  const [open, setOpenState] = useState(() => !read().includes(key));
  const setOpen = (next: boolean) => {
    setOpenState(next);
    try {
      // The last 200 folded blocks: enough to remember, never growing without end.
      const list = read().filter((k) => k !== key);
      if (!next) list.push(key);
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify(list.slice(-200)));
    } catch {
      // Private window or full storage: the block still folds, it just won't be remembered.
    }
  };
  return [open, setOpen];
}

export interface Fold {
  open: boolean;
  toggle: () => void;
}

/** What a block's title line needs: its look, its fold (when collapsible) and its options menu (for editors). */
export interface Head {
  look: BlockLook;
  fold: Fold | null;
  menu?: ReactNode;
}

/** The block's title line: the chevron when it folds, the title, the options at the right end. */
export function TitleRow({ head, className = "gap-1", children }: { head: Head; className?: string; children: ReactNode }) {
  const { look, fold, menu } = head;
  // Editors still get at the options, and a list that folds needs something to unfold it with.
  if (look.hideTitle && !fold) return menu ? <div className="flex" data-print-hide>{menu}</div> : null;
  return (
    <div className={`mb-1 flex items-center ${className} ${titleLineClass(look)}`} data-title-style={look.titleStyle ?? undefined}>
      {fold && (
        <button
          data-print-hide
          data-database-block-fold
          aria-expanded={fold.open}
          aria-label={fold.open ? t("toggle.collapse") : t("toggle.expand")}
          title={fold.open ? t("toggle.collapse") : t("toggle.expand")}
          onClick={fold.toggle}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <ChevronRight size={16} className={`transition-transform duration-(--nt-dur-base) ease-(--nt-ease-out) ${fold.open ? "rotate-90" : ""}`} />
        </button>
      )}
      {!look.hideTitle && children}
      {menu}
    </div>
  );
}

const STYLE_ICONS: Record<TitleStyle, typeof Type> = { text: Type, h1: Heading1, h2: Heading2, h3: Heading3 };
const MARK_ICONS: Record<TitleMark, typeof Bold> = { bold: Bold, italic: Italic, underline: Underline, strike: Strikethrough };

/**
 * How the block is shown. Its title: as text or a heading, bold, italic…, in a color, folding the rows away, without
 * link or icon, to read like the rest of the page. Its bar: the view tabs and the filter, sort… buttons can be hidden,
 * for small spaces.
 */
export function BlockMenu({ look, onChange }: { look: BlockLook; onChange: (patch: Partial<BlockLook>) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const section = (label: string) => <div className="px-2 pt-1.5 pb-1 text-xs font-medium text-neutral-500">{label}</div>;
  const row = (on: boolean, label: string, onToggle: (on: boolean) => void, attr: string) => (
    <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm font-normal hover:bg-neutral-100 dark:hover:bg-neutral-800" {...{ [attr]: "" }}>
      <span className="min-w-0 flex-1">{label}</span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => onToggle(e.target.checked)} className="h-3.5 w-3.5 accent-blue-600" />
    </label>
  );
  const choice = (key: string, on: boolean, label: string, content: ReactNode, onClick: () => void, extra: Record<string, string> = {}) => (
    <button
      key={key}
      type="button"
      aria-pressed={on}
      aria-label={label}
      title={label}
      onClick={onClick}
      {...extra}
      className={`flex h-7 min-w-7 items-center justify-center rounded px-1.5 text-sm font-normal hover:bg-neutral-100 dark:hover:bg-neutral-800 ${
        on ? "bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : "text-neutral-500"
      }`}
    >
      {content}
    </button>
  );
  const toggleMark = (mark: TitleMark) =>
    onChange({ titleFormat: look.titleFormat.includes(mark) ? look.titleFormat.filter((m) => m !== mark) : TITLE_MARKS.filter((m) => m === mark || look.titleFormat.includes(m)) });
  const swatch = (color: OptionColor | null) => {
    const label = color ? t(`color.${color}` as MessageKey) : t("databaseBlock.noColor");
    const on = look.titleColor === color;
    return (
      <button
        key={color ?? "none"}
        type="button"
        role="radio"
        aria-checked={on}
        aria-label={label}
        title={label}
        data-title-color-option={color ?? "none"}
        onClick={() => onChange({ titleColor: color })}
        className="flex h-7 w-7 items-center justify-center rounded hover:bg-neutral-100 dark:hover:bg-neutral-800"
      >
        <span
          data-color={color ?? undefined}
          className={`nt-swatch flex h-5 w-5 items-center justify-center rounded border text-xs font-semibold ${
            on ? "border-blue-500 ring-1 ring-blue-500" : "border-neutral-200 dark:border-neutral-700"
          }`}
        >
          {color ? "A" : <Ban size={11} className="text-neutral-400" />}
        </span>
      </button>
    );
  };
  return (
    <>
      <button
        data-print-hide
        data-database-block-menu
        aria-label={t("databaseBlock.options")}
        title={t("databaseBlock.options")}
        onClick={(e) => setAnchor(e.currentTarget)}
        className="ml-auto shrink-0 rounded p-1 text-base text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800"
      >
        <MoreHorizontal size={16} />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} width={280}>
          {section(t("databaseBlock.title"))}
          <div className="flex flex-wrap gap-0.5 px-1" role="group" aria-label={t("databaseBlock.titleStyle")}>
            {choice("default", look.titleStyle === null, t("databaseBlock.styleDefault"), t("databaseBlock.styleDefault"), () => onChange({ titleStyle: null }), {
              "data-title-style-option": "default",
            })}
            {TITLE_STYLES.map((s) => {
              const Icon = STYLE_ICONS[s];
              const label = t(`databaseBlock.style.${s}` as MessageKey);
              return choice(s, look.titleStyle === s, label, <Icon size={16} />, () => onChange({ titleStyle: s }), { "data-title-style-option": s });
            })}
          </div>
          <div className="mt-0.5 flex flex-wrap gap-0.5 px-1" role="group" aria-label={t("databaseBlock.titleFormat")}>
            {TITLE_MARKS.map((m) => {
              const Icon = MARK_ICONS[m];
              return choice(m, look.titleFormat.includes(m), t(`databaseBlock.format.${m}` as MessageKey), <Icon size={15} />, () => toggleMark(m), { "data-title-format-option": m });
            })}
          </div>
          <div className="mt-0.5 flex flex-wrap px-1" role="radiogroup" aria-label={t("databaseBlock.titleColor")}>
            {swatch(null)}
            {OPTION_COLORS.map(swatch)}
          </div>
          {row(look.hideTitle, t("databaseBlock.hideTitle"), (on) => onChange({ hideTitle: on }), "data-hide-title-option")}
          {row(look.collapsible, t("databaseBlock.collapsible"), (on) => onChange({ collapsible: on }), "data-collapsible-option")}
          {row(look.hideLink, t("databaseBlock.hideLink"), (on) => onChange({ hideLink: on }), "data-hide-link-option")}
          {row(look.hideIcon, t("databaseBlock.hideIcon"), (on) => onChange({ hideIcon: on }), "data-hide-icon-option")}
          <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
          {section(t("databaseBlock.bar"))}
          {row(look.hideViews, t("databaseBlock.hideViews"), (on) => onChange({ hideViews: on }), "data-hide-views-option")}
          {row(look.hideTools, t("databaseBlock.hideTools"), (on) => onChange({ hideTools: on }), "data-hide-tools-option")}
        </Popover>
      )}
    </>
  );
}
