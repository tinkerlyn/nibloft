import { memo, type DragEvent, type MouseEvent, type RefObject } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, ChevronRight, GripVertical, Maximize2, Plus } from "lucide-react";
import { t, type CellInput, type DatabaseData, type DatabaseProperty, type DatabaseRow, type ViewColumn } from "@nibloft/shared";
import { isTypedBody, pageIcon, TypeGlyph } from "../lib/icons";
import { Cell, type CellProps } from "./Cell";
import { BlockedMark } from "./blocked";
import { offeredIn, type ChangeOptions } from "./offers";
import { SelectBox } from "./selection";

export interface ShownColumn {
  prop: DatabaseProperty;
  col: ViewColumn;
}

const DEFAULT_WIDTH = 180;
const TITLE_WIDTH = 260;
/** `widths`: the columns resized since the table was opened. */
export const columnWidth = ({ prop, col }: ShownColumn, widths: Record<string, number>) =>
  widths[prop.id] ?? col.width ?? (prop.type === "title" ? TITLE_WIDTH : DEFAULT_WIDTH);

export const gutterClass = (editable: boolean) => (editable ? "w-8 shrink-0" : "w-0 shrink-0");

/** What a row does, by the table that shows it. */
export interface RowHandlers {
  /** `group`: the key of the group the row is shown in; with several values, a row is in several. */
  openMenu: (e: MouseEvent, rowId: string, group?: string) => void;
  addBelow: (row: DatabaseRow) => void;
  /** `range`: with all from the one picked before. */
  pick: (rowId: string, group: string | undefined, range: boolean) => void;
  clearSelection: () => void;
  toggleFold: (rowId: string) => void;
  /** The row being dragged, or null at the end. */
  drag: (rowId: string | null, group?: string, handle?: HTMLElement) => void;
  dragOver: (e: DragEvent, row: DatabaseRow, group?: string) => void;
  drop: (e: DragEvent, row: DatabaseRow, group?: string) => void;
  change: (rowId: string, propId: string, value: CellInput, pluginId?: string) => void;
  changeOptions: (prop: DatabaseProperty, change: Parameters<ChangeOptions>[0]) => Promise<unknown>;
}

/** A row's place among its sub-items (absent: a flat table). */
export interface RowLead {
  depth: number;
  childCount: number;
  /** Shown for its sub-items, without matching the filters itself. */
  context: boolean;
  open: boolean;
  /** Sub-items done, and all of them; null when that is not known. */
  done: number | null;
  total: number;
}

/** What is the same for all the rows of a table. */
export interface RowsProps extends Pick<DatabaseData, "properties" | "people" | "related" | "rollupTargets"> {
  databaseId: string;
  columns: ShownColumn[];
  widths: Record<string, number>;
  /** Rows can be added below others. */
  adds: boolean;
  /** There is a column with the boxes that select rows. */
  gutter: boolean;
  /** Whether the columns can be changed (new options). */
  structure: boolean;
  /** Whether there is a menu, with the buttons in the margin. */
  menu: boolean;
  rowHref: (row: DatabaseRow) => string;
  fileUrl?: (id: string) => string;
  /** Rows can be blocked by others: there is a place for the mark, so that its coming and going leaves the title's cell as it is. */
  dependencies: boolean;
  /**
   * Changes when access to something was lost: what a cell drew before that no longer opens (lib/content-access.ts), so it
   * is drawn again with the table.
   */
  fence: string;
  /** The language and the order of dates: the session can bring others, chosen in another tab or on another device. */
  locale: string;
  /** Always the latest, without drawing the rows again when they change. */
  on: RefObject<RowHandlers>;
}

interface RowProps extends RowsProps, Partial<RowLead> {
  row: DatabaseRow;
  group?: string;
  /** Its cells can be changed. */
  editable: boolean;
  /** It can be dragged: to another place, or in a sorted view to another group. */
  movable: boolean;
  selected: boolean;
  /** The open menu acts on it. */
  highlighted: boolean;
  /** Just added: its title is typed at once. */
  naming: boolean;
  dropLine?: "before" | "after";
}

type TableCellProps = Omit<CellProps, "onChange" | "onOptions" | "rowHref"> & Pick<RowsProps, "structure" | "rowHref" | "fence" | "locale" | "on">;

const TableCell = memo(function TableCell({ structure, rowHref, fence: _fence, locale: _locale, on, ...cell }: TableCellProps) {
  const { prop, rowId } = cell;
  return (
    <Cell
      {...cell}
      rowHref={(id) => rowHref({ id } as DatabaseRow)}
      onChange={(value, pluginId) => on.current.change(rowId, prop.id, value, pluginId)}
      onOptions={structure ? (change) => on.current.changeOptions(prop, change) : undefined}
    />
  );
});

/**
 * A row of a table. It is drawn again only when one of its own props changed, and so are its cells: pass values that
 * stay the same objects from one drawing of the table to the next, and what only a handler needs through `on`.
 */
export const TableRow = memo(function TableRow(props: RowProps) {
  const { row, columns, widths, editable, structure, menu, rowHref, on, group, selected, highlighted, dropLine, depth, context } = props;
  // One that is only there for its sub-items has the place of the first of them here, not its own.
  const movable = props.movable && !context;
  const cell = ({ prop }: ShownColumn) => (
    <TableCell
      prop={prop}
      value={prop.type === "title" ? row.title : (row.values[prop.id] ?? null)}
      shownKey={row.keys?.[prop.id]}
      rowId={row.id}
      databaseId={props.databaseId}
      people={props.people}
      editable={editable}
      startEditing={props.naming && prop.type === "title"}
      structure={structure}
      fileUrl={props.fileUrl}
      related={props.related}
      rollupTarget={props.rollupTargets[prop.id]}
      rowHref={rowHref}
      fence={props.fence}
      locale={props.locale}
      on={on}
      {...offeredIn(prop, props.properties, row)}
    />
  );
  return (
    <div
      role="row"
      data-row-id={row.id}
      onContextMenu={(e) => on.current.openMenu(e, row.id, group)}
      onDragOver={(e) => on.current.dragOver(e, row, group)}
      onDrop={(e) => on.current.drop(e, row, group)}
      title={context ? t("subItems.context") : undefined}
      className={`group relative flex border-b border-neutral-200 dark:border-neutral-800 ${highlighted ? "bg-blue-50/60 dark:bg-blue-950/30" : ""} ${context ? "text-neutral-400 dark:text-neutral-500" : ""}`}
    >
      {dropLine && <div className={`pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-blue-500 ${dropLine === "before" ? "-top-px" : "-bottom-px"}`} />}
      {menu && (
        <div
          className="absolute right-full top-0 flex h-full items-start pr-0.5 pt-1.5 opacity-0 group-hover:opacity-100 has-[:focus-visible]:opacity-100"
          data-row-handle
        >
          {props.adds && (
            <button
              type="button"
              title={t("table.addRowBelow")}
              aria-label={t("table.addRowBelow")}
              onClick={() => on.current.addBelow(row)}
              className="flex h-6 w-5 items-center justify-center rounded text-neutral-400 hover:bg-neutral-100 hover:text-neutral-600 dark:hover:bg-neutral-800 dark:hover:text-neutral-300"
            >
              <Plus size={15} />
            </button>
          )}
          <button
            type="button"
            title={movable ? t("table.rowHandle") : props.adds && !context ? t("table.rowHandleSorted") : t("rowMenu.label")}
            aria-label={t("rowMenu.label")}
            aria-haspopup="menu"
            draggable={movable}
            onDragStart={(e) => {
              on.current.drag(row.id, group, e.currentTarget);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", row.title);
              const el = e.currentTarget.closest("[role=row]");
              if (el) e.dataTransfer.setDragImage(el, 40, 16);
            }}
            onDragEnd={() => on.current.drag(null)}
            onClick={(e) => on.current.openMenu(e, row.id, group)}
            className={`flex h-6 w-4 items-center justify-center rounded text-neutral-400 hover:bg-neutral-100 hover:text-neutral-600 dark:hover:bg-neutral-800 dark:hover:text-neutral-300 ${movable ? "cursor-grab active:cursor-grabbing" : ""}`}
          >
            <GripVertical size={15} />
          </button>
        </div>
      )}
      <div className={`${gutterClass(props.gutter)} flex items-center justify-center`}>
        {editable && (
          <SelectBox
            title={row.title}
            checked={selected}
            onPick={(range) => on.current.pick(row.id, group, range)}
            onClear={() => on.current.clearSelection()}
            className="h-full w-full"
          />
        )}
      </div>
      {columns.map((c) => (
        <div
          key={c.prop.id}
          style={{ width: columnWidth(c, widths) }}
          className="relative shrink-0 border-r border-neutral-200 dark:border-neutral-800"
          data-prefetch={c.prop.type === "title" ? rowHref(row) : undefined}
        >
          {c.prop.type === "title" && (row.icon || depth !== undefined || isTypedBody(row.pageType) || props.dependencies) ? (
            // The row's page icon sits between any sub-item indent and the title, and the mark of a blocked row right before it.
            <div className="flex items-start">
              {depth !== undefined && <TreeLead {...props} depth={depth} />}
              {row.icon && (
                <span className="flex h-[34px] shrink-0 items-center pl-2 leading-none [&_img]:h-4 [&_img]:w-4" data-row-icon>
                  {pageIcon(row.icon)}
                </span>
              )}
              {isTypedBody(row.pageType) && (
                <span className="flex h-[34px] shrink-0 items-center pl-1.5">
                  <TypeGlyph type={row.pageType} small={!!row.icon} />
                </span>
              )}
              {props.dependencies && <BlockedMark rowId={row.id} className="h-[34px] items-center pl-2" />}
              <div className="min-w-0 flex-1">{cell(c)}</div>
            </div>
          ) : (
            cell(c)
          )}
          {c.prop.type === "title" && (
            <Link
              to={rowHref(row)}
              title={t("common.open")}
              aria-label={t("table.openRow", { title: row.title || t("common.untitled") })}
              className="absolute right-1 top-1.5 z-[5] flex items-center gap-1 rounded border border-neutral-200 bg-white px-1.5 py-0.5 text-xs text-neutral-500 opacity-0 hover:bg-neutral-100 group-hover:opacity-100 dark:border-neutral-700 dark:bg-neutral-900"
            >
              <Maximize2 size={11} /> {t("common.open")}
            </Link>
          )}
        </div>
      ))}
    </div>
  );
});

/** Before a title, in a tree: the indent, and the arrow that folds the sub-items with their progress. */
function TreeLead({ row, depth, childCount, open, done = null, total = 0, on }: Pick<RowProps, "row" | "on"> & Partial<RowLead> & { depth: number }) {
  return (
    <span className="flex h-[34px] shrink-0 items-center" style={{ paddingLeft: 4 + depth * 20 }} data-tree-depth={depth}>
      {childCount ? (
        <button
          type="button"
          aria-label={open ? t("subItems.collapse") : t("subItems.expand")}
          aria-expanded={open}
          onClick={() => on.current.toggleFold(row.id)}
          className="flex h-5 w-5 items-center justify-center rounded text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
        >
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
      ) : (
        <span className="w-5" />
      )}
      {done !== null && total > 0 && (
        <span
          className={`ml-0.5 rounded px-1 text-[11px] tabular-nums ${done === total ? "bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300" : "bg-neutral-100 text-neutral-500 dark:bg-neutral-800"}`}
          title={t("subItems.progress", { done, count: total })}
          data-sub-progress
        >
          {done}/{total}
        </span>
      )}
    </span>
  );
}
