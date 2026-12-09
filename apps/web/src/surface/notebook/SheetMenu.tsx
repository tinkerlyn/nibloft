import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Copy, Ellipsis, FilePlus2, Trash2 } from "lucide-react";
import { t } from "@nibloft/shared";
import { Popover } from "../../database/Popover";
import type { SurfaceScope } from "../types";
import { PAPER_KINDS, paperKind, type PaperKind } from "./paper";

const menuRow =
  "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm outline-none hover:bg-neutral-100 focus-visible:bg-neutral-100 disabled:opacity-40 disabled:hover:bg-transparent dark:hover:bg-neutral-800 dark:focus-visible:bg-neutral-800";

export interface SheetActions {
  insertAfter: (index: number) => void;
  duplicate: (index: number) => void;
  remove: (index: number) => void;
  move: (from: number, to: number) => void;
  setPaper: (index: number, kind: PaperKind) => void;
}

const PAPER_LABELS = { blank: "notebook.paperBlank", ruled: "notebook.paperRuled", grid: "notebook.paperGrid", dotted: "notebook.paperDotted" } as const;

/** A sheet's own menu: insert after it, duplicate, paper, move, delete. Every item is a button, reachable by keyboard. */
export function SheetMenu({
  sheet,
  index,
  count,
  actions,
  small,
}: {
  sheet: SurfaceScope;
  index: number;
  count: number;
  actions: SheetActions;
  small?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const paperId = useId();
  const entries = () => [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)') ?? [])];
  useLayoutEffect(() => {
    if (anchor) entries()[0]?.focus({ preventScroll: true });
  }, [anchor]);
  const close = () => setAnchor(null);
  const run = (action: () => void) => () => {
    anchor?.focus({ preventScroll: true });
    close();
    action();
  };
  const kind = paperKind(sheet.paper);
  return (
    <>
      <button
        type="button"
        onClick={(e) => setAnchor(e.currentTarget)}
        className={`flex items-center justify-center rounded text-neutral-400 outline-none hover:bg-neutral-200/70 hover:text-neutral-700 focus-visible:ring-2 focus-visible:ring-neutral-400/60 dark:hover:bg-neutral-800 dark:hover:text-neutral-200 ${small ? "h-5 w-5" : "h-6 w-6"}`}
        title={t("notebook.sheetMenu", { index: index + 1 })}
        aria-label={t("notebook.sheetMenu", { index: index + 1 })}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        aria-controls={anchor ? menuId : undefined}
        data-sheet-menu={index}
      >
        <Ellipsis size={small ? 12 : 15} />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={close} width={230}>
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label={t("notebook.sheetMenu", { index: index + 1 })}
            onKeyDown={(e) => {
              if (e.key === "Escape" || e.key === "Tab") {
                if (e.key === "Escape") e.preventDefault();
                anchor.focus({ preventScroll: true });
                close();
                return;
              }
              const items = entries();
              const at = items.findIndex((item) => item === document.activeElement);
              const next =
                e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? items.length - 1
                    : e.key === "ArrowDown"
                      ? (at + 1) % items.length
                      : e.key === "ArrowUp"
                        ? (at + items.length - 1) % items.length
                        : -1;
              if (next < 0) return;
              e.preventDefault();
              items[next]?.focus();
            }}
          >
            <button type="button" role="menuitem" className={menuRow} onClick={run(() => actions.insertAfter(index))}>
              <FilePlus2 size={14} /> {t("notebook.insertAfter")}
            </button>
            <button type="button" role="menuitem" className={menuRow} onClick={run(() => actions.duplicate(index))}>
              <Copy size={14} /> {t("notebook.duplicate")}
            </button>
            <div className="my-1 border-t border-neutral-100 dark:border-neutral-800" />
            <div className="px-2 pt-1 pb-0.5 text-xs text-neutral-500" id={paperId}>
              {t("notebook.paper")}
            </div>
            <div role="group" aria-labelledby={paperId}>
              {PAPER_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="menuitemradio"
                  aria-checked={kind === k}
                  className={menuRow}
                  onClick={run(() => actions.setPaper(index, k))}
                >
                  <PaperGlyph kind={k} />
                  <span className="flex-1">{t(PAPER_LABELS[k])}</span>
                  {kind === k && <span aria-hidden>✓</span>}
                </button>
              ))}
            </div>
            <div className="my-1 border-t border-neutral-100 dark:border-neutral-800" />
            <button type="button" role="menuitem" className={menuRow} disabled={index === 0} onClick={run(() => actions.move(index, index - 1))}>
              <ArrowUp size={14} /> {t("notebook.moveUp")}
            </button>
            <button type="button" role="menuitem" className={menuRow} disabled={index >= count - 1} onClick={run(() => actions.move(index, index + 1))}>
              <ArrowDown size={14} /> {t("notebook.moveDown")}
            </button>
            <div className="my-1 border-t border-neutral-100 dark:border-neutral-800" />
            <button
              type="button"
              role="menuitem"
              className={`${menuRow} text-red-600 dark:text-red-400`}
              disabled={count <= 1}
              title={count <= 1 ? t("notebook.lastSheet") : undefined}
              onClick={run(() => actions.remove(index))}
            >
              <Trash2 size={14} /> {t("notebook.deleteSheet")}
            </button>
          </div>
        </Popover>
      )}
    </>
  );
}

/** A tiny drawing of a paper kind for its menu item. */
function PaperGlyph({ kind }: { kind: PaperKind }) {
  return (
    <svg width="14" height="16" viewBox="0 0 14 16" aria-hidden className="shrink-0 text-neutral-400">
      <rect x="0.5" y="0.5" width="13" height="15" rx="1.5" fill="none" stroke="currentColor" />
      {kind === "ruled" && [5, 8, 11].map((y) => <line key={y} x1="2.5" x2="11.5" y1={y} y2={y} stroke="currentColor" strokeWidth="0.8" />)}
      {kind === "grid" && (
        <>
          {[4.5, 8, 11.5].map((y) => (
            <line key={`h${y}`} x1="1" x2="13" y1={y} y2={y} stroke="currentColor" strokeWidth="0.6" />
          ))}
          {[4, 7, 10].map((x) => (
            <line key={`v${x}`} y1="1" y2="15" x1={x} x2={x} stroke="currentColor" strokeWidth="0.6" />
          ))}
        </>
      )}
      {kind === "dotted" && [4.5, 8, 11.5].flatMap((y) => [4, 7, 10].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="0.7" fill="currentColor" />))}
    </svg>
  );
}
