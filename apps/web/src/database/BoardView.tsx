import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";
import {
  canGroupBy,
  canMoveBetweenGroups,
  groupRows,
  newRowValues,
  moveToGroup,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type RowGroup,
  type ViewContext,
} from "@nibloft/shared";
import { Cell } from "./Cell";
import { OptionChip } from "./OptionPicker";
import { orderedColumns } from "./DatabaseTable";
import type { useDatabaseActions } from "./hooks";
import { t } from "@nibloft/shared";
import { RowTitle } from "../lib/icons";
import { NewRowControl } from "./NewRowControl";
import { ShowMoreRows } from "./progressive";
import { usePrinting } from "../lib/print";
import { GroupDropLine, GroupGrip, GroupHeader, groupValues, saveGroupOrder, useGroupDrag, useRowGroups } from "./grouping";

/** Cards shown at first in each column, and added each time it is scrolled to the bottom. */
const CARDS_BATCH = 50;

export const isEmpty = (v: CellValue | undefined) => v === null || v === undefined || v === "" || v === false || (Array.isArray(v) && !v.length);

/** Picks the column a board is split by: the chosen one, or else the first select / checkbox / person column. */
export function boardGroupProp(data: DatabaseData, view: DatabaseViewInfo): DatabaseProperty | undefined {
  const chosen = data.properties.find((p) => p.id === view.config.groupBy && canGroupBy(p.type));
  return (
    chosen ?? data.properties.find((p) => p.type === "status") ?? data.properties.find((p) => p.type === "select") ?? data.properties.find((p) => ["multi_select", "person", "checkbox"].includes(p.type))
  );
}

/**
 * Kanban: one column per value of a property; cards move between columns by drag and drop. Grouped ("sub-groups"),
 * the cards are also split by a second property, in rows of columns, and a card dragged to another row takes its value.
 */
export function BoardView({
  data,
  actions,
  rowHref,
  fileUrl,
  view,
  ctx,
  rows,
  editable,
  viewEditable,
}: {
  data: DatabaseData;
  actions?: ReturnType<typeof useDatabaseActions>;
  rowHref: (row: DatabaseRow) => string;
  fileUrl?: (id: string) => string;
  view: DatabaseViewInfo;
  ctx: ViewContext;
  rows: DatabaseRow[];
  editable: boolean;
  viewEditable?: boolean;
}) {
  const navigate = useNavigate();
  const prop = boardGroupProp(data, view);
  const groupOrder = view.config.groupOrder;
  const groups = useMemo(() => (prop ? groupRows(prop, rows, ctx, groupOrder) : []), [prop, rows, ctx, groupOrder]);
  const settable = viewEditable ?? (!!actions && editable && !data.locked);
  const lanes = useRowGroups({
    data,
    view,
    ctx,
    rows,
    actions,
    viewEditable: settable,
    by: "subGroupBy",
    exclude: prop?.id,
  });
  // Columns are moved by their title, and rows of columns by theirs, when the view's settings can be changed.
  const columnDrag = useGroupDrag(
    settable && actions ? (key, target, after) => saveGroupOrder(actions, view, "groupOrder", groups, key, target, after) : undefined,
    "x",
  );
  const laneDrag = useGroupDrag(lanes.move);
  const sub = lanes.prop;
  const [dragging, setDragging] = useState<{ rowId: string; from: string; lane: string | null } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  // Cards shown per column (by group key, and row of columns), so that a column of thousands of rows stays light.
  const [shown, setShown] = useState<{ view: string; counts: Record<string, number> }>({ view: view.id, counts: {} });
  const counts = shown.view === view.id ? shown.counts : {};
  const printing = usePrinting();
  const limitOf = (key: string) => (printing ? Infinity : (counts[key] ?? CARDS_BATCH));
  const showMore = (key: string) => setShown({ view: view.id, counts: { ...counts, [key]: limitOf(key) + CARDS_BATCH } });
  const cardProps = orderedColumns(data.properties, view.config.columns).filter(
    (c) => !c.col.hidden && c.prop.type !== "title" && c.prop.id !== prop?.id && c.prop.id !== sub?.id,
  );
  const movable = editable && !!prop && canMoveBetweenGroups(prop.type);
  const laneMovable = movable && !!sub && canMoveBetweenGroups(sub.type);

  if (!prop) {
    return (
      <p className="rounded border border-dashed border-neutral-300 px-3 py-4 text-sm text-neutral-500 dark:border-neutral-700">
        {t("board.noGroup")}
      </p>
    );
  }

  const drop = (to: string, lane: string | null) => {
    setOver(null);
    if (!dragging || !actions) return;
    const row = data.rows.find((r) => r.id === dragging.rowId);
    setDragging(null);
    if (!row) return;
    if (dragging.from !== to) actions.updateCell.mutate({ rowId: row.id, propId: prop.id, value: moveToGroup(prop, row.values[prop.id] ?? null, dragging.from, to) });
    if (sub && laneMovable && lane !== null && dragging.lane !== null && dragging.lane !== lane)
      actions.updateCell.mutate({ rowId: row.id, propId: sub.id, value: moveToGroup(sub, row.values[sub.id] ?? null, dragging.lane, lane) });
  };

  const header = (g: RowGroup, count: number) => (
    <header
      {...columnDrag.source(g.key)}
      className={`group/group-title flex min-h-6 items-center gap-1.5 px-1 py-0.5 ${columnDrag.enabled ? "cursor-grab active:cursor-grabbing" : ""}`}
    >
      {g.option ? <OptionChip option={g.option} status={prop?.type === "status"} /> : <span className="font-medium">{g.label}</span>}
      <span className="text-xs text-neutral-400">{count}</span>
      {columnDrag.enabled && <GroupGrip inline className="ml-auto h-5" />}
    </header>
  );

  /** A column's cards, in a row of columns (`lane`) or on its own. */
  const forColumn = (group: RowGroup, lane: RowGroup | null) => {
    const prefill = newRowValues(ctx, view.config, { prop, key: group.key });
    return { ...prefill, values: { ...prefill.values, ...(lane && laneMovable ? groupValues(ctx, sub, lane.key) : {}) } };
  };

  const column = (g: RowGroup, cards: DatabaseRow[], lane: RowGroup | null) => {
    const spot = lane ? `${lane.key}|${g.key}` : g.key;
    const limit = limitOf(spot);
    const columnTarget = columnDrag.target(g.key);
    return (
      <section
        key={g.key}
        aria-label={t("board.column", { name: g.label })}
        onDragOver={(e) => {
          columnTarget.onDragOver?.(e);
          if (!dragging) return;
          e.preventDefault();
          setOver(spot);
        }}
        onDragLeave={() => setOver((o) => (o === spot ? null : o))}
        onDrop={(e) => {
          columnTarget.onDrop?.(e);
          if (dragging) drop(g.key, lane?.key ?? null);
        }}
        data-column={g.key}
        className={`relative flex w-64 shrink-0 flex-col gap-1.5 rounded-lg p-1.5 ${over === spot ? "bg-blue-50 dark:bg-blue-950/40" : "bg-neutral-50 dark:bg-neutral-900"} ${columnDrag.active === g.key ? "opacity-50" : ""}`}
      >
        <GroupDropLine side={columnDrag.side(g.key)} axis="x" />
        {!lane && header(g, cards.length)}
        {(cards.length > limit ? cards.slice(0, limit) : cards).map((row) => (
          <article
            key={row.id}
            draggable={movable}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              setDragging({ rowId: row.id, from: g.key, lane: lane?.key ?? null });
            }}
            onDragEnd={() => {
              setDragging(null);
              setOver(null);
            }}
            onClick={(e) => {
              // Links inside the card (relations, files) keep their own behaviour.
              if (!(e.target as HTMLElement).closest("a")) navigate(rowHref(row));
            }}
            aria-label={row.title || t("common.untitled")}
            className={`cursor-pointer rounded-md border border-neutral-200 bg-white p-2 shadow-sm hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-800 dark:hover:bg-neutral-700/70 ${dragging?.rowId === row.id ? "opacity-50" : ""}`}
          >
            <div className="font-medium">
              <RowTitle row={row} />
            </div>
            {cardProps
              .filter((c) => !isEmpty(row.values[c.prop.id]))
              .map((c) => (
                <div
                  key={c.prop.id}
                  className="-mx-2 text-xs [&_[role=gridcell]]:min-h-0 [&_[role=gridcell]]:py-0.5 [&_[role=gridcell]]:hover:bg-transparent"
                  title={c.prop.name}
                >
                  <Cell
                    prop={c.prop}
                    value={row.values[c.prop.id] ?? null}
                    rowId={row.id}
                    databaseId={data.id}
                    people={data.people}
                    editable={false}
                    variant="panel"
                    fileUrl={fileUrl}
                    related={data.related}
                    rollupTarget={data.rollupTargets[c.prop.id]}
                    rowHref={(id) => rowHref({ id } as DatabaseRow)}
                    onChange={() => {}}
                    onCreateOption={() => Promise.reject(new Error("read-only"))}
                  />
                </div>
              ))}
          </article>
        ))}
        <ShowMoreRows shown={Math.min(limit, cards.length)} total={cards.length} onMore={() => showMore(spot)} />
        {movable && actions && (
          <NewRowControl
            databaseId={data.id}
            prefill={() => forColumn(g, lane)}
            primary={
              <button
                data-print-hide
                onClick={() => actions.addRow.mutate(forColumn(g, lane))}
                className="flex items-center gap-1 rounded px-1.5 py-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
              >
                <Plus size={14} /> {t("board.new")}
              </button>
            }
          />
        )}
      </section>
    );
  };

  if (!lanes.groups || !sub) {
    return <div className="thin-scroll flex gap-3 overflow-x-auto pb-2 text-sm">{groups.map((g) => column(g, g.rows, null))}</div>;
  }

  // Rows of columns: the columns' titles once at the top, then each group with its own cards in every column.
  return (
    <div className="thin-scroll overflow-x-auto pb-2 text-sm" data-board-groups>
      <div className="w-max min-w-full">
        <div className="flex gap-3 px-1.5">
          {groups.map((g) => (
            <div key={g.key} className="relative w-64 shrink-0" {...columnDrag.target(g.key)}>
              <GroupDropLine side={columnDrag.side(g.key)} axis="x" />
              {header(g, g.rows.length)}
            </div>
          ))}
        </div>
        {lanes.groups.map((lane) => {
          const ids = new Set(lane.rows.map((r) => r.id));
          const open = lanes.isOpen(lane);
          return (
            <section
              key={lane.key}
              aria-label={t("table.group", { name: lane.label })}
              className="relative mt-2 border-t border-neutral-200 pt-1.5 dark:border-neutral-800"
              data-group={lane.key}
              {...laneDrag.target(lane.key)}
            >
              <GroupDropLine side={laneDrag.side(lane.key)} />
              <div className="sticky left-0 w-fit max-w-[80vw] pb-1">
                <GroupHeader group={lane} prop={sub} open={open} onToggle={() => lanes.toggle(lane.key)} drag={laneDrag} inline />
              </div>
              {open && <div className="flex gap-3">{groups.map((g) => column(g, g.rows.filter((r) => ids.has(r.id)), lane))}</div>}
            </section>
          );
        })}
      </div>
    </div>
  );
}
