import { useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowDownUp, Plus } from "lucide-react";
import { canMoveBetweenGroups, categoryOfGroup, moveInputs, newRowValues, t, type RowGroup, type DatabaseData, type DatabaseProperty, type DatabaseRow, type DatabaseViewInfo, type NewRowValues, type ViewColumn, type ViewContext } from "@nibloft/shared";
import { MoveCard } from "../components/LateDialogs";
import { ReadOnlyCell } from "./Cell";
import { mayChange } from "./rowRights";
import { BlockedMark } from "./blocked";
import { OptionChip } from "./OptionPicker";
import { isEmpty } from "./BoardView";
import type { useDatabaseActions } from "./hooks";
import { RowTitle } from "../lib/icons";
import { NewRowControl } from "./NewRowControl";
import { countGroupRows, limitGroups, ShowMoreRows, useShownRows } from "./progressive";
import { toastError } from "../components/Toasts";
import { orderSteps, sortedBy, SortedNote } from "./ordering";
import { SelectBox, type RowSelection } from "./selection";


/**
 * Table view on phones: one card per row with its filled-in properties. A tap opens the row,
 * where every property can be edited; a new row opens at once. The button on a card moves it up and down, or to another group.
 */
export function RowCards({
  data,
  actions,
  view,
  ctx,
  rows,
  groups,
  groupProp,
  columns,
  editable,
  rowHref,
  fileUrl,
  selection,
  bar,
}: {
  data: DatabaseData;
  actions?: ReturnType<typeof useDatabaseActions>;
  view: DatabaseViewInfo | undefined;
  ctx: ViewContext;
  rows: DatabaseRow[];
  groups: RowGroup[] | null;
  groupProp: DatabaseProperty | undefined;
  columns: { prop: DatabaseProperty; col: ViewColumn }[];
  editable: boolean;
  rowHref: (row: DatabaseRow) => string;
  fileUrl?: (id: string) => string;
  /** Of the table these cards are. */
  selection: RowSelection;
  /** What can be done with the rows selected. */
  bar: ReactNode;
}) {
  const navigate = useNavigate();
  // Cards come a batch at a time, so that a phone stays smooth with thousands of rows.
  const { limit, more } = useShownRows(`${data.id}|${view?.id}|${groupProp?.id}`, 50);
  // A group of a category doesn't say which status a row has.
  const byCategory = !!groupProp && !!groups?.some((g) => categoryOfGroup(groupProp, g.key));
  const shown = columns.filter((c) => c.prop.type !== "title" && (c.prop.id !== groupProp?.id || byCategory));

  async function addRow(values: NewRowValues) {
    try {
      const { row } = await actions!.addRow.mutateAsync(values);
      navigate(rowHref(row));
    } catch (e) {
      toastError(e);
    }
  }

  const movable = !!groupProp && canMoveBetweenGroups(groupProp.type);
  const sorts = sortedBy(data, view);
  const canOrder = editable && !!actions && !sorts.length;
  const canRegroup = !!actions && movable && !!groups && groups.length > 1;
  const [moving, setMoving] = useState<{ row: DatabaseRow; group: RowGroup | null; anchor: HTMLElement } | null>(null);
  const regroup = (row: DatabaseRow, from: string, to: string) =>
    actions?.updateCell.mutate({ rowId: row.id, values: moveInputs(data.properties, row, [{ prop: groupProp!, from, to }]) });

  const moves = (row: DatabaseRow, group: RowGroup | null) => ((canOrder && (group?.rows ?? rows).length > 1) || canRegroup) && mayChange(data, row);
  const card = (row: DatabaseRow, group: RowGroup | null) => (
    <div key={row.id} role="listitem">
      <article
        onClick={(e) => {
          // Links inside the card (relations, files) keep their own behaviour.
          if (!(e.target as HTMLElement).closest("a, button")) navigate(rowHref(row));
        }}
        aria-label={row.title || t("common.untitled")}
        data-prefetch={rowHref(row)}
        className={`group/card relative cursor-pointer rounded-lg border ${selection.ids.has(row.id) ? "border-blue-500" : "border-neutral-200 dark:border-neutral-800"} bg-white px-3 py-2 active:bg-neutral-50 dark:bg-neutral-900 dark:active:bg-neutral-800`}
      >
        {moves(row, group) && (
          <button
            type="button"
            data-print-hide
            aria-label={t("board.moveCard", { name: row.title || t("common.untitled") })}
            aria-haspopup="menu"
            onClick={(e) => setMoving({ row, group, anchor: e.currentTarget })}
            className="absolute top-0.5 right-9 rounded p-2.5 text-neutral-500 active:bg-neutral-100 dark:active:bg-neutral-800"
          >
            <ArrowDownUp size={16} />
          </button>
        )}
        {!!actions && mayChange(data, row) && (
          <SelectBox
            title={row.title}
            checked={selection.ids.has(row.id)}
            onPick={(range) => selection.pick({ id: row.id, group: group?.key }, range)}
            onClear={selection.clear}
            className="absolute top-0.5 right-0.5 h-9 w-9"
          />
        )}
        <div className={`font-medium ${moves(row, group) ? "pr-16" : editable || mayChange(data, row) ? "pr-8" : ""}`}>
          <BlockedMark rowId={row.id} className="mr-1 align-[-2px]" />
          <RowTitle row={row} />
        </div>
        {shown
          .filter((c) => !isEmpty(row.values[c.prop.id]))
          .map((c) => (
            <div key={c.prop.id} className="-mx-2 flex items-start gap-2 text-xs [&_[role=gridcell]]:min-h-0 [&_[role=gridcell]]:py-0.5 [&_[role=gridcell]]:hover:bg-transparent">
              <span className="w-24 shrink-0 truncate px-2 py-0.5 text-neutral-400" title={c.prop.name}>
                {c.prop.name}
              </span>
              <div className="min-w-0 flex-1">
                <ReadOnlyCell data={data} prop={c.prop} row={row} fileUrl={fileUrl} rowHref={(id) => rowHref({ id } as DatabaseRow)} />
              </div>
            </div>
          ))}
      </article>
    </div>
  );

  const newButton = (group?: { prop: DatabaseProperty; key: string }) => (
    <NewRowControl
      data={data}
      prefill={() => newRowValues(ctx, view?.config ?? {}, group)}
      add={(values) => void addRow(values)}
      onCreated={(id) => navigate(`/page/${id}`)}
      className="inline-flex items-center [&>button:first-child]:w-auto"
      primary={
        <button
          data-print-hide
          disabled={actions?.addRow.isPending}
          className="flex w-full items-center gap-1.5 rounded-lg px-2 py-2 text-neutral-500 active:bg-neutral-100 dark:active:bg-neutral-800"
        >
          <Plus size={16} /> {t("table.newRow")}
        </button>
      }
    />
  );

  return (
    <div className="pt-2 text-sm" data-selectable>
      {editable && groups && view && <SortedNote sorts={sorts} view={view} actions={actions} viewEditable={!data.locked} />}
      {groups ? (
        limitGroups(groups, limit).map(({ group: g, rows: shownRows }) => (
          <section key={g.key} aria-label={t("table.group", { name: g.label })} className="mb-3">
            <header className="flex items-center gap-1.5 px-1 py-1.5">
              {g.option ? <OptionChip option={g.option} status={groupProp?.type === "status"} /> : <span className="font-medium">{g.label}</span>}
              <span className="text-xs text-neutral-400">{g.rows.length}</span>
            </header>
            <div role="list" className="space-y-2">{shownRows.map((row) => card(row, g))}</div>
            {shownRows.length < g.rows.length ? (
              <ShowMoreRows shown={limit} total={countGroupRows(groups)} onMore={more} />
            ) : (
              editable && movable && newButton({ prop: groupProp, key: g.key })
            )}
          </section>
        ))
      ) : (
        <>
          <div role="list" className="space-y-2">{rows.slice(0, limit).map((row) => card(row, null))}</div>
          <ShowMoreRows shown={Math.min(limit, rows.length)} total={rows.length} onMore={more} />
        </>
      )}
      {rows.length === 0 && !editable && <div className="px-1 py-2 text-neutral-400">{t("table.noRows")}</div>}
      {editable && !(groups && movable) && newButton()}
      <div className="px-1 pt-1 text-xs text-neutral-400">
        {rows.length !== data.rows.length ? t("table.countOf", { count: rows.length, total: data.rows.length }) : t("table.count", { count: rows.length })}
      </div>
      {bar}
      {moving && (
        <MoveCard
          anchor={moving.anchor}
          order={
            canOrder
              ? orderSteps(moving.group?.rows ?? rows, moving.row, (place) => actions!.updateCell.mutate({ rowId: moving.row.id, values: {}, place }))
              : undefined
          }
          choices={canRegroup && moving.group ? [{ prop: groupProp!, groups: groups!, from: moving.group.key, onMove: (to) => regroup(moving.row, moving.group!.key, to) }] : []}
          onClose={() => setMoving(null)}
        />
      )}
    </div>
  );
}
