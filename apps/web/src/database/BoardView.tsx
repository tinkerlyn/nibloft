import { useContext, useMemo, useState, type ComponentProps } from "react";
import { useNavigate } from "react-router-dom";
import { MoveRight, Plus } from "lucide-react";
import {
  canGroupBy,
  groupRows,
  groupsByCategory,
  newRowValues,
  moveInputs,
  optionsOfBoard,
  type CellValue,
  type DatabaseData,
  type DatabaseRow,
  type DatabaseViewInfo,
  type RowGroup,
  type ViewContext,
  orderedColumns,
  boardGroupProp,
  takesDroppedRows,
  placeAt,
  type RowPlace,
} from "@nibloft/shared";
import type { Spot } from "@nibloft/shared/bulk-edit";
import { FeatureMarks } from "../components/FeatureParts";
import { MoveCard, SelectionBar } from "../components/LateDialogs";
import { featureOn } from "../lib/features";
import { featureCardMarks, type CardProps } from "../lib/screens";
import { DatabasePluginWorkspace } from "../plugins/resourceScope";
import { ReadOnlyCell } from "./Cell";
import { mayChange } from "./rowRights";
import { BlockedMark } from "./blocked";
import type { useDatabaseActions } from "./hooks";
import { t } from "@nibloft/shared";
import { RowTitle } from "../lib/icons";
import { NewRowControl } from "./NewRowControl";
import { ShowMoreRows } from "./progressive";
import { usePrinting } from "../lib/print";
import { GroupDropLine, GroupGrip, GroupHeader, GroupTitle, saveGroupOrder, useGroupDrag, useRowGroups } from "./grouping";
import { toldApart } from "./offers";
import { useRelatedGroups } from "./relatedGroups";
import type { MoveChoice } from "./MoveCard";
import { DROP_ITEM, DropLine, dropSpot, markDrop, orderSteps, saySorted, scrollWhileDragging, sortedBy, SortedNote, stepByKey } from "./ordering";
import { SelectBox, useRowSelection } from "./selection";

/** Cards shown at first in each column, and added each time it is scrolled to the bottom. */
const CARDS_BATCH = 50;

export const isEmpty = (v: CellValue | undefined) => v === null || v === undefined || v === "" || v === false || (Array.isArray(v) && !v.length);

/** What features have to say about a row (`featureCardMarks`), where they are on. */
function CardMarks(props: CardProps) {
  const workspaceId = useContext(DatabasePluginWorkspace);
  return workspaceId && <FeatureMarks parts={featureCardMarks.filter(({ feature }) => featureOn(feature, workspaceId))} props={props} />;
}

/** For a finger, that doesn't come near a card before it touches it. */
const touch = () => !!globalThis.window?.matchMedia?.("(pointer: coarse)").matches;

/**
 * A card. The button with the places it can go to and the box that selects it are only drawn once the pointer or the keyboard
 * comes to the card: on a board of thousands of them, all those buttons would hold up its opening.
 */
export function BoardCard({
  title,
  onMove,
  select,
  children,
  ...props
}: Omit<ComponentProps<"article">, "onSelect"> & { title: string; onMove?: (anchor: HTMLElement) => void; select?: Omit<ComponentProps<typeof SelectBox>, "title" | "className"> }) {
  const [met, setMet] = useState(touch);
  const acts = !!onMove || !!select;
  const meet = acts && !met ? () => setMet(true) : undefined;
  return (
    <article {...props} aria-label={title} tabIndex={acts ? 0 : undefined} onPointerEnter={meet} onFocus={meet}>
      {select && (met || select.checked) && (
        <SelectBox
          title={title}
          {...select}
          className={`absolute top-1 right-1 z-[1] h-6 w-6 rounded bg-white pointer-coarse:h-8 pointer-coarse:w-8 dark:bg-neutral-800 ${select.checked ? "" : "opacity-0 group-hover/card:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"}`}
        />
      )}
      {onMove && met && (
        <button
          data-print-hide
          aria-label={t("board.moveCard", { name: title })}
          title={t("board.moveTo")}
          aria-haspopup="menu"
          onClick={(e) => {
            e.stopPropagation();
            onMove(e.currentTarget);
          }}
          className={`absolute top-1 rounded bg-white p-1 text-neutral-500 opacity-0 group-hover/card:opacity-100 hover:bg-neutral-100 focus-visible:opacity-100 pointer-coarse:p-2 pointer-coarse:opacity-100 dark:bg-neutral-800 dark:hover:bg-neutral-700 ${select ? "right-8 pointer-coarse:right-10" : "right-1"}`}
        >
          <MoveRight size={14} />
        </button>
      )}
      {children}
    </article>
  );
}

/**
 * Kanban: one column per value of a property; cards move between columns and within them by drag and drop, or with the menu
 * on the card. Their order in a column is that of the database's rows, unless the view is sorted (ordering.tsx).
 * Grouped ("sub-groups"), the cards are also split by a second property, in rows of columns, and a card dragged to another
 * row takes its value: with that of the column, in one change. The rows of a related database are columns too, those
 * without a card included (`useRelatedGroups`).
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
  const columns = useRelatedGroups(data, view, ctx, "groupBy", prop);
  // Null: every option is a column, also without a card.
  const offered = useMemo(() => (prop ? optionsOfBoard(ctx, view, prop) : null), [ctx, view, prop]);
  const byCategory = groupsByCategory(prop, view.config);
  const groups = useMemo(
    () => (prop ? groupRows(prop, rows, ctx, groupOrder, columns.related, offered, byCategory) : []),
    [prop, rows, ctx, groupOrder, columns.related, offered, byCategory],
  );
  const subProp = data.properties.find((p) => p.id === view.config.subGroupBy && p.id !== prop?.id && canGroupBy(p.type));
  const laneRows = useRelatedGroups(data, view, ctx, "subGroupBy", subProp);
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
    related: laneRows.related,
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
  const [moving, setMoving] = useState<{ row: DatabaseRow; cards: DatabaseRow[]; from: string; lane: string | null; anchor: HTMLElement } | null>(null);
  // Cards shown per column (by group key, and row of columns), so that a column of thousands of rows stays light.
  const [shown, setShown] = useState<{ view: string; counts: Record<string, number> }>({ view: view.id, counts: {} });
  const counts = shown.view === view.id ? shown.counts : {};
  const printing = usePrinting();
  const limitOf = (key: string) => (printing ? Infinity : (counts[key] ?? CARDS_BATCH));
  const showMore = (key: string) => setShown({ view: view.id, counts: { ...counts, [key]: limitOf(key) + CARDS_BATCH } });
  // What the column says needs no saying on the card. A category doesn't say which status it is.
  const said = [byCategory ? undefined : prop?.id, groupsByCategory(sub, view.config, "subGroupBy") ? undefined : sub?.id];
  const cardProps = orderedColumns(data.properties, view.config.columns).filter((c) => !c.col.hidden && c.prop.type !== "title" && !said.includes(c.prop.id));
  const regroups = !!actions && !!prop && takesDroppedRows(prop.type) && columns.writable;
  const movable = editable && regroups;
  const laneMovable = regroups && !!sub && takesDroppedRows(sub.type) && laneRows.writable;
  const sorts = sortedBy(data, view);
  const canOrder = editable && !!actions && !sorts.length;
  // Where the view leaves out related rows, their cards aren't in any column (or row of columns).
  const inLanes = useMemo(() => (laneRows.related?.only && lanes.groups ? new Set(lanes.groups.flatMap((g) => g.rows)) : null), [laneRows.related, lanes.groups]);
  const countOf = (g: RowGroup) => (inLanes ? g.rows.filter((row) => inLanes.has(row)).length : g.rows.length);
  const leftOut = useMemo(() => {
    if (view.rowIds || !(columns.related?.only || inLanes) || columns.more || laneRows.more) return 0;
    const inColumns = new Set(groups.flatMap((g) => g.rows));
    return rows.filter((row) => !inColumns.has(row) || (inLanes && !inLanes.has(row))).length;
  }, [view.rowIds, columns, laneRows.more, inLanes, groups, rows]);

  const can = (row: DatabaseRow) => !!actions && mayChange(data, row);
  // Down each column, one column after the other, and so in each row of columns.
  const spotOf = (g: RowGroup, lane: RowGroup | null) => (lane ? `${lane.key}|${g.key}` : g.key);
  const spots = () => {
    const shownIn = (lane: RowGroup | null, among?: Set<DatabaseRow>): Spot[] =>
      groups.flatMap((g) => g.rows.filter((row) => (!among || among.has(row)) && can(row)).map(({ id }) => ({ id, group: spotOf(g, lane) })));
    return lanes.groups && sub ? lanes.groups.filter(lanes.isOpen).flatMap((lane) => shownIn(lane, new Set(lane.rows))) : shownIn(null);
  };
  const selection = useRowSelection(`${data.id}|${view.id}`, rows, can, spots);

  if (!prop) {
    return (
      <p className="rounded border border-dashed border-neutral-300 px-3 py-4 text-sm text-neutral-500 dark:border-neutral-700">
        {t("board.noGroup")}
      </p>
    );
  }

  // Which columns there are isn't known yet: they would move about under the pointer.
  if (columns.waiting || laneRows.waiting) return <div className="h-40" aria-busy data-board-waiting />;

  /** To another column, another row of columns and another place: one change, that is made whole or not at all. */
  const moveCard = (rowId: string, from: { column: string; lane: string | null }, to: { column: string; lane: string | null }, place?: RowPlace) => {
    const row = data.rows.find((r) => r.id === rowId);
    if (!row || !actions) return;
    const values = moveInputs(data.properties, row, [
      { prop, from: from.column, to: to.column },
      ...(sub && laneMovable && to.lane !== null && from.lane !== null ? [{ prop: sub, from: from.lane, to: to.lane }] : []),
    ]);
    if (place || Object.keys(values).length) actions.updateCell.mutate({ rowId, values, ...(place && { place }) });
  };
  /** Whether the dragged card can go to this column, and there to another place: not one it would then not show in. */
  const takes = (column: string, lane: string | null) => {
    if (!dragging) return null;
    const [sameColumn, sameLane] = [dragging.from === column, dragging.lane === lane];
    if (!sameColumn && !(regroups && columns.takes(column))) return null;
    if (sameLane || (laneMovable && laneRows.takes(lane ?? ""))) return { moves: !sameColumn || !sameLane, places: canOrder };
    return sameColumn ? null : { moves: true, places: false };
  };
  /** `cards`: those shown in the column, `index` the gap between them where it was dropped. */
  const drop = (column: string, lane: string | null, cards: DatabaseRow[], index: number) => {
    const taken = takes(column, lane);
    setOver(null);
    setDragging(null);
    markDrop(null);
    if (!dragging || !taken) return;
    const { rowId } = dragging;
    if (sorts.length) saySorted(sorts);
    const at = cards.findIndex(({ id }) => id === rowId);
    const others = cards.filter(({ id }) => id !== rowId);
    const to = at >= 0 && at < index ? index - 1 : index;
    const place = taken.places && (taken.moves || to !== at) ? placeAt(others, to) : undefined;
    moveCard(rowId, { column: dragging.from, lane: dragging.lane }, { column, lane }, place);
  };
  const place = (rowId: string) => (to: RowPlace) => actions?.updateCell.mutate({ rowId, values: {}, place: to });
  const moveChoices = ({ row, from, lane }: NonNullable<typeof moving>): MoveChoice[] => [
    ...(regroups ? [{ prop, groups: groups.filter(({ key }) => key === from || columns.takes(key)), from, more: columns.more, onMove: (column: string) => moveCard(row.id, { column: from, lane }, { column, lane }) }] : []),
    ...(sub && laneMovable && lanes.groups && lane !== null
      ? [{ prop: sub, groups: lanes.groups.filter(({ key }) => key === lane || laneRows.takes(key)), from: lane, more: laneRows.more, onMove: (to: string) => moveCard(row.id, { column: from, lane }, { column: from, lane: to }) }]
      : []),
  ];

  // Two projects can each have a "Done": side by side here, they say whose they are.
  const apart = toldApart(prop.config.options ?? [], data);
  const header = (g: RowGroup, count: number) => (
    <header
      {...columnDrag.source(g.key)}
      className={`group/group-title flex min-h-6 items-center gap-1.5 px-1 py-0.5 ${columnDrag.enabled ? "cursor-grab active:cursor-grabbing" : ""}`}
    >
      <GroupTitle group={g} prop={prop} />
      {apart.has(g.key) && <span className="min-w-0 truncate text-xs text-neutral-500">{apart.get(g.key)}</span>}
      <span className="text-xs text-neutral-400">{count}</span>
      {columnDrag.enabled && <GroupGrip inline className="ml-auto h-5" />}
    </header>
  );

  /** A column's cards, in a row of columns (`lane`) or on its own. */
  const forColumn = (group: RowGroup, lane: RowGroup | null) =>
    newRowValues(ctx, view.config, [{ prop, key: group.key }, ...(lane && laneMovable ? [{ prop: sub!, key: lane.key }] : [])]);

  const column = (g: RowGroup, cards: DatabaseRow[], lane: RowGroup | null) => {
    const spot = spotOf(g, lane);
    const limit = limitOf(spot);
    const columnTarget = columnDrag.target(g.key);
    const shownCards = cards.length > limit ? cards.slice(0, limit) : cards;
    const laneKey = lane?.key ?? null;
    const inOrder = canOrder && cards.length > 1;
    const moves = (row: DatabaseRow) => (regroups || inOrder) && mayChange(data, row);
    return (
      <section
        key={g.key}
        aria-label={t("board.column", { name: g.label })}
        onDragOver={(e) => {
          columnTarget.onDragOver?.(e);
          const taken = takes(g.key, laneKey);
          if (!taken) return;
          e.preventDefault();
          setOver(spot);
          if (taken.places) markDrop(e.currentTarget, dropSpot(e.currentTarget, e.clientY).top);
          else markDrop(null);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setOver((o) => (o === spot ? null : o));
          markDrop(null);
        }}
        onDrop={(e) => {
          columnTarget.onDrop?.(e);
          if (dragging) drop(g.key, laneKey, shownCards, canOrder ? dropSpot(e.currentTarget, e.clientY).index : 0);
        }}
        data-column={g.key}
        className={`relative flex w-64 shrink-0 flex-col gap-1.5 rounded-lg p-1.5 ${over === spot ? "bg-blue-50 dark:bg-blue-950/40" : "bg-neutral-50 dark:bg-neutral-900"} ${columnDrag.active === g.key ? "opacity-50" : ""}`}
      >
        <GroupDropLine side={columnDrag.side(g.key)} axis="x" />
        <DropLine />
        {!lane && header(g, cards.length)}
        {shownCards.map((row) => (
          <BoardCard
            key={row.id}
            title={row.title || t("common.untitled")}
            {...DROP_ITEM}
            onMove={moves(row) ? (anchor) => setMoving({ row, cards, from: g.key, lane: laneKey, anchor }) : undefined}
            select={
              can(row)
                ? { checked: selection.ids.has(row.id), onPick: (range) => selection.pick({ id: row.id, group: spot }, range), onClear: selection.clear }
                : undefined
            }
            draggable={moves(row)}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              scrollWhileDragging(e.currentTarget);
              setDragging({ rowId: row.id, from: g.key, lane: laneKey });
            }}
            onDragEnd={() => {
              setDragging(null);
              setOver(null);
            }}
            onClick={(e) => {
              // Links inside the card (relations, files) keep their own behaviour.
              if (!(e.target as HTMLElement).closest("a")) navigate(rowHref(row));
            }}
            onKeyDown={(e) => {
              if (canOrder && mayChange(data, row) && stepByKey(e, () => orderSteps(cards, row, place(row.id)))) return;
              if (e.key === "Enter" && e.target === e.currentTarget) navigate(rowHref(row));
            }}
            data-prefetch={rowHref(row)}
            className={`group/card relative cursor-pointer rounded-md border ${selection.ids.has(row.id) ? "border-blue-500" : "border-neutral-200 dark:border-neutral-700"} bg-white p-2 shadow-sm hover:bg-neutral-50 dark:bg-neutral-800 dark:hover:bg-neutral-700/70 ${dragging?.rowId === row.id ? "opacity-50" : ""}`}
          >
            <div className={`font-medium ${moves(row) ? "pointer-coarse:pr-16" : can(row) ? "pointer-coarse:pr-8" : ""}`}>
              <BlockedMark rowId={row.id} className="mr-1 align-[-2px]" />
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
                  <ReadOnlyCell data={data} prop={c.prop} row={row} fileUrl={fileUrl} rowHref={(id) => rowHref({ id } as DatabaseRow)} />
                </div>
              ))}
            {actions && <CardMarks rowId={row.id} databaseId={data.id} />}
          </BoardCard>
        ))}
        <ShowMoreRows shown={Math.min(limit, cards.length)} total={cards.length} onMore={() => showMore(spot)} />
        {movable && actions && columns.takes(g.key) && (!lane || !laneMovable || laneRows.takes(lane.key)) && (
          <NewRowControl
            data={data}
            prefill={() => forColumn(g, lane)}
            add={(row) => actions.addRow.mutate(row)}
            primary={
              <button
                data-print-hide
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

  const moreButton = "shrink-0 rounded-lg px-3 py-1.5 text-sm text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200";
  const moreColumns = columns.more && (
    <button type="button" data-print-hide data-more-columns onClick={columns.more} className={`${moreButton} self-start`}>
      {t("board.moreColumns")}
    </button>
  );
  const around = (
    <>
      {leftOut > 0 && (
        <p data-left-out className="px-1.5 pb-1 text-sm text-neutral-500">
          {t("board.leftOut", { count: leftOut })}
        </p>
      )}
      {moving && (
        <MoveCard
          anchor={moving.anchor}
          choices={moveChoices(moving)}
          order={canOrder ? orderSteps(moving.cards, moving.row, place(moving.row.id)) : undefined}
          onClose={() => setMoving(null)}
        />
      )}
      {actions && (selection.ids.size > 0 || selection.held) && (
        <SelectionBar data={data} actions={actions} selection={selection} rowHref={rowHref} onClose={selection.clear} />
      )}
    </>
  );

  const note = editable && <SortedNote sorts={sorts} view={view} actions={actions} viewEditable={settable} />;
  if (!lanes.groups || !sub) {
    return (
      <div data-selectable>
        {note}
        <div className="thin-scroll flex gap-3 overflow-x-auto pb-2 text-sm">
          {groups.map((g) => column(g, g.rows, null))}
          {moreColumns}
        </div>
        {around}
      </div>
    );
  }

  // Rows of columns: the columns' titles once at the top, then each group with its own cards in every column.
  return (
    <div data-selectable>
      {note}
      <div className="thin-scroll overflow-x-auto pb-2 text-sm" data-board-groups>
        <div className="w-max min-w-full">
          <div className="flex gap-3 px-1.5">
            {groups.map((g) => (
              <div key={g.key} className="relative w-64 shrink-0" {...columnDrag.target(g.key)}>
                <GroupDropLine side={columnDrag.side(g.key)} axis="x" />
                {header(g, countOf(g))}
              </div>
            ))}
            {moreColumns}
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
          {laneRows.more && (
            <button type="button" data-print-hide data-more-lanes onClick={laneRows.more} className={`${moreButton} sticky left-0 mt-2`}>
              {t("board.moreLanes")}
            </button>
          )}
        </div>
      </div>
      {around}
    </div>
  );
}
