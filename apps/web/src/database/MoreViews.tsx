import { useState, type DragEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowDownUp, FileText, Plus } from "lucide-react";
import {
  canMoveBetweenGroups,
  moveInputs,
  newRowValues,
  placeAt,
  t,
  type CellValue,
  type DatabaseData,
  type DatabaseRow,
  type DatabaseViewInfo,
  type NewRowValues,
  type RowGroup,
  type RowPlace,
  type ViewContext,
  orderedColumns,
} from "@nibloft/shared";
import { MoveCard, SelectionBar } from "../components/LateDialogs";
import { ReadOnlyCell } from "./Cell";
import { mayChange } from "./rowRights";
import { BlockedMark } from "./blocked";
import { isEmpty } from "./BoardView";
import type { useDatabaseActions } from "./hooks";
import { CoverFill } from "../components/PageCover";
import { isTypedBody, pageIcon, RowTitle } from "../lib/icons";
import { PageTypeIcon } from "../page-types/PageTypeIcon";
import { NewRowControl } from "./NewRowControl";
import { countGroupRows, limitGroups, ShowMoreRows, useShownRows } from "./progressive";
import { GroupDropLine, GroupHeader, groupValues, useGroupDrag, useRowGroups } from "./grouping";
import { DROP_ITEM, DropLine, dropSpot, markDrop, orderSteps, saySorted, scrollWhileDragging, sortedBy, SortedNote, stepByKey } from "./ordering";
import { SelectBox, useRowSelection } from "./selection";


export interface MoreViewProps {
  data: DatabaseData;
  actions?: ReturnType<typeof useDatabaseActions>;
  rowHref: (row: DatabaseRow) => string;
  fileUrl?: (id: string) => string;
  view: DatabaseViewInfo;
  ctx: ViewContext;
  rows: DatabaseRow[];
  editable: boolean;
  /** The view's settings can be changed (its groups fold for everyone); by default when the rows can be. */
  viewEditable?: boolean;
}

/** Properties shown on a line or a card: the view's visible ones that have a value. */
function shownProps(data: DatabaseData, view: DatabaseViewInfo, row: DatabaseRow) {
  return orderedColumns(data.properties, view.config.columns).filter((c) => !c.col.hidden && c.prop.type !== "title" && !isEmpty(row.values[c.prop.id]));
}

function RowValues({
  data,
  view,
  row,
  rowHref,
  fileUrl,
  className,
}: Omit<MoreViewProps, "ctx" | "rows" | "editable" | "viewEditable"> & { row: DatabaseRow; className: string }) {
  return (
    <>
      {shownProps(data, view, row).map((c) => (
        <div
          key={c.prop.id}
          className={`text-xs [&_[role=gridcell]]:min-h-0 [&_[role=gridcell]]:py-0.5 [&_[role=gridcell]]:hover:bg-transparent ${className}`}
          title={c.prop.name}
        >
          <ReadOnlyCell data={data} prop={c.prop} row={row} fileUrl={fileUrl} rowHref={(id) => rowHref({ id } as DatabaseRow)} />
        </div>
      ))}
    </>
  );
}

/** Adds a row with the view's values (and any given ones), then opens it. */
export function useAddRow({ actions, ctx, view, rowHref }: Pick<MoreViewProps, "actions" | "ctx" | "view" | "rowHref">) {
  const navigate = useNavigate();
  const prefill = (values: Record<string, CellValue> = {}) => {
    const defaults = newRowValues(ctx, view.config);
    return { ...defaults, values: { ...defaults.values, ...values } };
  };
  const open = (id: string) => navigate(rowHref({ id } as DatabaseRow));
  const add = async (values: NewRowValues) => {
    if (!actions) return;
    const { row } = await actions.addRow.mutateAsync(values);
    navigate(rowHref(row));
  };
  return { add, prefill, open };
}

const newButton =
  "flex items-center gap-1 rounded px-1.5 py-1 text-sm text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200";

/** The settings of the view can be changed (else its groups only fold on this screen). */
const canEditView = (p: MoreViewProps) => p.viewEditable ?? (!!p.actions && p.editable && !p.data.locked);

/**
 * One compact line per row, with its properties on the right; in groups when the view is grouped. Lines are put in order by
 * hand within a group, and moved to another one, as the cards of a board.
 */
export function ListView(props: MoreViewProps) {
  const { rows, editable, rowHref, ctx } = props;
  const navigate = useNavigate();
  const { add, prefill, open } = useAddRow(props);
  const { prop, groups, isOpen, toggle, move } = useRowGroups({ ...props, viewEditable: canEditView(props) });
  const drag = useGroupDrag(move);
  const { limit, more } = useShownRows(`${props.data.id}|${props.view.id}|${prop?.id}`);
  const movable = editable && !!prop && canMoveBetweenGroups(prop.type);
  const { data, view, actions } = props;
  const sorts = sortedBy(data, view);
  const canOrder = editable && !!actions && !sorts.length;
  const canRegroup = !!actions && !!prop && canMoveBetweenGroups(prop.type) && !!groups && groups.length > 1;
  const can = (row: DatabaseRow) => !!actions && mayChange(data, row);
  const selects = !!actions && rows.some(can);
  const selection = useRowSelection(`${data.id}|${view.id}`, rows, can, () =>
    (groups ? groups.filter(isOpen).flatMap((g) => g.rows.map((row) => ({ row, group: g.key }))) : rows.map((row) => ({ row, group: undefined })))
      .filter(({ row }) => can(row))
      .map(({ row, group }) => ({ id: row.id, group })),
  );
  const [dragging, setDragging] = useState<{ rowId: string; group: string | null } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [moving, setMoving] = useState<{ row: DatabaseRow; group: RowGroup | null; anchor: HTMLElement } | null>(null);
  /** In one change: to another group, to another place, or both. */
  const moveRow = (rowId: string, from: string | null, to: string | null, place?: RowPlace) => {
    const row = data.rows.find((r) => r.id === rowId);
    if (!row || !actions) return;
    const values = prop && from !== null && to !== null ? moveInputs(data.properties, row, [{ prop, from, to }]) : {};
    if (place || Object.keys(values).length) actions.updateCell.mutate({ rowId, values, ...(place && { place }) });
  };
  const steps = (row: DatabaseRow, inGroup: DatabaseRow[]) => orderSteps(inGroup, row, (place) => moveRow(row.id, null, null, place));
  /** Where lines are dropped: a group (`key`), or the whole list. */
  const dropTarget = (key: string | null, shown: DatabaseRow[]) => {
    const takes = () => !!dragging && (dragging.group === key ? canOrder || sorts.length > 0 : canRegroup);
    const spot = (e: DragEvent<HTMLElement>) => dropSpot(e.currentTarget, e.clientY);
    return {
      onDragOver: (e: DragEvent<HTMLElement>) => {
        if (!takes()) return;
        e.preventDefault();
        setOver(key);
        if (canOrder && shown.length) markDrop(e.currentTarget, spot(e).top);
        else markDrop(null);
      },
      onDragLeave: (e: DragEvent<HTMLElement>) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setOver((o) => (o === key ? null : o));
        markDrop(null);
      },
      onDrop: (e: DragEvent<HTMLElement>) => {
        if (!takes() || !dragging) return;
        e.preventDefault();
        const { rowId, group } = dragging;
        const { index } = spot(e);
        setDragging(null);
        setOver(null);
        markDrop(null);
        if (sorts.length) saySorted(sorts);
        const at = shown.findIndex(({ id }) => id === rowId);
        const to = at >= 0 && at < index ? index - 1 : index;
        const others = shown.filter(({ id }) => id !== rowId);
        moveRow(rowId, group, key, canOrder && (group !== key || to !== at) ? placeAt(others, to) : undefined);
      },
    };
  };
  const list = (shown: DatabaseRow[], group: RowGroup | null) => {
    const inGroup = group?.rows ?? rows;
    const menu = (row: DatabaseRow) => ((canOrder && inGroup.length > 1) || canRegroup) && mayChange(data, row);
    return (
      <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
        {shown.map((row) => (
          <li
            key={row.id}
            {...DROP_ITEM}
            onClick={(e) => !(e.target as HTMLElement).closest("a, button") && navigate(rowHref(row))}
            aria-label={row.title || t("common.untitled")}
            data-prefetch={rowHref(row)}
            tabIndex={menu(row) ? 0 : undefined}
            onKeyDown={(e) => {
              if (canOrder && mayChange(data, row) && stepByKey(e, () => steps(row, inGroup))) return;
              if (menu(row) && e.key === "Enter" && e.target === e.currentTarget) navigate(rowHref(row));
            }}
            draggable={menu(row)}
            onDragStart={(e) => {
              // The group's title is dragged by its own handler, which this must not reach.
              e.stopPropagation();
              e.dataTransfer.effectAllowed = "move";
              scrollWhileDragging(e.currentTarget);
              setDragging({ rowId: row.id, group: group?.key ?? null });
            }}
            onDragEnd={() => {
              setDragging(null);
              setOver(null);
            }}
            className={`group/line flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-0.5 rounded px-2 py-1.5 hover:bg-neutral-50 dark:hover:bg-neutral-800/60 ${dragging?.rowId === row.id ? "opacity-50" : ""}`}
          >
            {selects &&
              (can(row) ? (
                <SelectBox
                  title={row.title}
                  checked={selection.ids.has(row.id)}
                  onPick={(range) => selection.pick({ id: row.id, group: group?.key }, range)}
                  onClear={selection.clear}
                  className="-my-1.5 -ml-2 w-7 self-stretch pointer-coarse:w-9"
                />
              ) : (
                <span className="-ml-2 w-7 pointer-coarse:w-9" />
              ))}
            <span className="min-w-0 flex-1 truncate font-medium">
              <BlockedMark rowId={row.id} className="mr-1 align-[-2px]" />
              <RowTitle row={row} />
            </span>
            <span className="flex max-w-full flex-wrap items-center justify-end gap-x-3 text-neutral-500">
              <RowValues {...props} row={row} className="max-w-56 truncate" />
            </span>
            {menu(row) && (
              <button
                type="button"
                data-print-hide
                aria-label={t("board.moveCard", { name: row.title || t("common.untitled") })}
                title={t("board.moveTo")}
                aria-haspopup="menu"
                onClick={(e) => setMoving({ row, group, anchor: e.currentTarget })}
                className="shrink-0 rounded p-1 text-neutral-500 opacity-0 group-hover/line:opacity-100 hover:bg-neutral-200/60 focus-visible:opacity-100 pointer-coarse:p-2 pointer-coarse:opacity-100 dark:hover:bg-neutral-700"
              >
                <ArrowDownUp size={14} />
              </button>
            )}
          </li>
        ))}
      </ul>
    );
  };
  const total = groups ? countGroupRows(groups, isOpen) : rows.length;
  return (
    <div className="text-sm" data-selectable>
      {editable && <SortedNote sorts={sorts} view={view} actions={actions} viewEditable={canEditView(props)} />}
      {groups && prop
        ? limitGroups(groups, limit, isOpen).map(({ group: g, rows: shown }) => (
            <section
              key={g.key}
              aria-label={t("table.group", { name: g.label })}
              className={`relative mb-2 rounded ${over === g.key ? "bg-blue-50 dark:bg-blue-950/40" : ""}`}
              data-group={g.key}
              {...(dragging ? dropTarget(g.key, shown) : drag.target(g.key))}
            >
              <DropLine />
              <GroupDropLine side={drag.side(g.key)} />
              <header className="border-b border-neutral-100 py-1 dark:border-neutral-800">
                <GroupHeader group={g} prop={prop} open={isOpen(g)} onToggle={() => toggle(g.key)} drag={drag} />
              </header>
              {isOpen(g) && list(shown, g)}
              {isOpen(g) && movable && shown.length === g.rows.length && (
                <NewRowControl
                  data={props.data}
                  prefill={() => prefill(groupValues(ctx, view.config, prop, g.key))}
                  add={add}
                  onCreated={open}
                  primary={
                    <button data-print-hide className={newButton}>
                      <Plus size={14} /> {t("board.new")}
                    </button>
                  }
                />
              )}
            </section>
          ))
        : (
            <div className="relative" {...(dragging && dropTarget(null, rows.slice(0, limit)))}>
              <DropLine />
              {list(rows.slice(0, limit), null)}
            </div>
          )}
      <ShowMoreRows shown={Math.min(limit, total)} total={total} onMore={more} />
      {!rows.length && <p className="px-2 py-3 text-neutral-400">{t("view.noRows")}</p>}
      {editable && !movable && (
        <NewRowControl
          data={props.data}
          prefill={() => prefill()}
          add={add}
          onCreated={open}
          primary={
            <button className={`${newButton} mt-1`}>
              <Plus size={14} /> {t("board.new")}
            </button>
          }
        />
      )}
      {moving && (
        <MoveCard
          anchor={moving.anchor}
          order={canOrder ? steps(moving.row, moving.group?.rows ?? rows) : undefined}
          choices={canRegroup && moving.group ? [{ prop: prop!, groups: groups!, from: moving.group.key, onMove: (to) => moveRow(moving.row.id, moving.group!.key, to) }] : []}
          onClose={() => setMoving(null)}
        />
      )}
      {actions && (selection.ids.size > 0 || selection.held) && (
        <SelectionBar data={data} actions={actions} selection={selection} rowHref={rowHref} onClose={selection.clear} />
      )}
    </div>
  );
}

/** Narrowest a card gets, by card size: there are as many cards in a row as fit in the width of the database. */
const CARD_WIDTH = { small: 140, medium: 180, large: 260 } as const;

const card =
  "overflow-hidden rounded-lg bg-white shadow-[0_0_0_1px_rgba(15,15,15,0.08),0_2px_4px_rgba(15,15,15,0.06)] transition-colors dark:bg-neutral-800/80 dark:shadow-[0_0_0_1px_rgba(255,255,255,0.07),0_2px_4px_rgba(0,0,0,0.3)]";

/** Cards show the row's cover or first image at the top. A grouped view has one grid per group. */
export function GalleryView(props: MoreViewProps) {
  const { rows, editable, rowHref, view, fileUrl, ctx } = props;
  const navigate = useNavigate();
  const { add, prefill, open } = useAddRow(props);
  const preview = view.config.showPreview !== false;
  const size = view.config.cardSize ?? "medium";
  const { prop, groups, isOpen, toggle, move } = useRowGroups({ ...props, viewEditable: canEditView(props) });
  const drag = useGroupDrag(move);
  const { limit, more } = useShownRows(`${props.data.id}|${view.id}|${prop?.id}`, 60);
  const movable = editable && !!prop && canMoveBetweenGroups(prop.type);
  // Files of a public page go through its link.
  const coverUrl = (cover: string) => {
    const m = /^\/api\/attachments\/(.+)$/.exec(cover);
    return m && fileUrl ? fileUrl(m[1]!) : cover;
  };
  const coverBox = "aspect-[16/9]";
  const total = groups ? countGroupRows(groups, isOpen) : rows.length;

  const rowCard = (row: DatabaseRow) => (
    <article
      key={row.id}
      onClick={(e) => !(e.target as HTMLElement).closest("a") && navigate(rowHref(row))}
      aria-label={row.title || t("common.untitled")}
      data-prefetch={rowHref(row)}
      className={`${card} flex cursor-pointer flex-col hover:bg-neutral-50 dark:hover:bg-neutral-700/60`}
    >
      {preview && (
        <div className={`${coverBox} w-full shrink-0 overflow-hidden border-b border-neutral-100 bg-neutral-50 dark:border-neutral-700/60 dark:bg-neutral-900/40`} data-preview>
          {row.cover ? (
            // A card is at most twice its narrowest width (two would fit otherwise).
            <CoverFill cover={coverUrl(row.cover)} position={row.coverPosition} sizes={`${CARD_WIDTH[size] * 2}px`} />
          ) : (
            <div className="flex h-full items-center justify-center text-4xl text-neutral-300 dark:text-neutral-600">
              {isTypedBody(row.pageType) ? (
                <PageTypeIcon type={row.pageType} className="size-8 stroke-[1.5]" />
              ) : (
                (pageIcon(row.icon) ?? <FileText size={32} strokeWidth={1.5} />)
              )}
            </div>
          )}
        </div>
      )}
      <div className={size === "small" ? "px-2.5 pt-2 pb-2.5" : "px-3 pt-2.5 pb-3"}>
        <div className="line-clamp-2 font-medium leading-snug break-words">
          <BlockedMark rowId={row.id} className="mr-1 align-[-2px]" />
          <RowTitle row={row} />
        </div>
        <div className="mt-1.5 flex flex-col gap-1 empty:hidden">
          <RowValues {...props} row={row} className="-mx-2" />
        </div>
      </div>
    </article>
  );

  const newCard = (values?: Record<string, CellValue>) => (
    <NewRowControl
      data={props.data}
      prefill={() => prefill(values)}
      add={add}
      onCreated={open}
      className="relative grid"
      toggleClassName="absolute right-2 top-2 rounded p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
      primary={
        <button
          data-print-hide
          className={`${card} group relative flex min-h-20 flex-col text-neutral-400 opacity-70 hover:bg-neutral-50 hover:text-neutral-700 hover:opacity-100 dark:hover:bg-neutral-700/60 dark:hover:text-neutral-200`}
        >
          {/* As tall as a card, even alone on its row. */}
          {preview && <div className={`${coverBox} w-full`} aria-hidden />}
          <div className={preview ? "h-14" : "h-full"} aria-hidden />
          <span className="absolute inset-0 flex items-center justify-center gap-1">
            <Plus size={14} /> {t("view.newPage")}
          </span>
        </button>
      }
    />
  );

  const grid = (children: ReactNode) => (
    <div className="grid gap-3 text-sm" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${CARD_WIDTH[size]}px), 1fr))` }} data-card-size={size}>
      {children}
    </div>
  );

  if (groups && prop) {
    return (
      <div className="space-y-4 text-sm">
        {limitGroups(groups, limit, isOpen).map(({ group: g, rows: shown }) => (
          <section key={g.key} aria-label={t("table.group", { name: g.label })} className="relative" data-group={g.key} {...drag.target(g.key)}>
            <GroupDropLine side={drag.side(g.key)} gap />
            <header className="mb-2">
              <GroupHeader group={g} prop={prop} open={isOpen(g)} onToggle={() => toggle(g.key)} className="-ml-1" drag={drag} />
            </header>
            {isOpen(g) &&
              grid(
                <>
                  {shown.map(rowCard)}
                  {movable && shown.length === g.rows.length && newCard(groupValues(ctx, view.config, prop, g.key))}
                </>,
              )}
          </section>
        ))}
        <ShowMoreRows shown={Math.min(limit, total)} total={total} onMore={more} />
        {!rows.length && <p className="px-2 py-3 text-neutral-400">{t("view.noRows")}</p>}
        {editable && !movable && grid(newCard())}
      </div>
    );
  }

  return grid(
    <>
      {rows.slice(0, limit).map(rowCard)}
      {rows.length > limit && (
        <div className="col-span-full">
          <ShowMoreRows shown={limit} total={rows.length} onMore={more} />
        </div>
      )}
      {editable && newCard()}
    </>,
  );
}
