import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { isLost } from "../lib/busy-read";
import { ReadState } from "./ReadState";
import {
  applyView,
  MAX_CHAIN_DEPTH,
  nestRows,
  dependencyProps,
  subItemProps,
  subItemsOf,
  canGroupBy,
  canMoveBetweenGroups,
  groupRows,
  groupsByCategory,
  newRowValues,
  moveInputs,
  atLeast,
  type DatabaseViewInfo,
  type NewRowValues,
  type ViewContext,
  calcLabel,
  t,
  type MessageKey,
  calcFunctionsFor,
  orderedColumns,
  computeCalc,
  formulaCalcInput,
  rollupCalcInput,
  intlLocale,
  type CalcFunction,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type PropertyType,
  type ViewColumn,
} from "@nibloft/shared";
import { ColumnMenu, SelectionBar } from "../components/LateDialogs";
import { PropertyIcon } from "./icons";
import { Popover } from "./Popover";
import { formatCalc, numberFormatOf, typeLabel } from "./format";
import { changeOf, useActiveView, useDatabase, useDatabaseActions, useDatabaseList, type ShownAt } from "./hooks";
import { ViewBar, type Chrome } from "./ViewBar";
import { BoardView } from "./BoardView";
import { RowCards } from "./RowCards";
import { GalleryView, ListView } from "./MoreViews";
import { CalendarView } from "./Calendar";
import { TimelineView } from "./TimelineView";
import { useIsMobile } from "../lib/mobile";
import { OptionChip } from "./OptionPicker";
import { useSession } from "../lib/session";
import { pageTitle } from "../lib/tree";
import { CREATABLE_TYPES } from "@nibloft/shared";
import { usePluginPropertyTypes } from "../plugins/registry";
import { DatabasePluginWorkspace, usePluginResourceWorkspace } from "../plugins/resourceScope";
import { NewRowControl } from "./NewRowControl";
import { pageIcon } from "../lib/icons";
import { lossGeneration } from "../lib/offline-authorization";
import { sessionStamp } from "../lib/session-change";
import { columnWidth, gutterClass, TableRow, type RowHandlers, type RowLead, type RowsProps, type ShownColumn } from "./TableRow";
import { RowMenu } from "./RowMenu";
import type { MenuAnchor } from "../components/PageMenu";
import { countGroupRows, limitGroups, ShowMoreRows, useShownRows } from "./progressive";
import { useFoldedRows } from "./subItems";
import { CellLimitsContext, inProject, mayChange, mayMakeRows, placed, projectOf } from "./rowRights";
import { BlockersContext, blockersOf } from "./blocked";
import { GroupDropLine, GroupGrip, saveGroupOrder, useGroupDrag } from "./grouping";

import { useRowSelection, type Spot } from "./selection";
import { orderSteps, saySorted, scrollWhileDragging, sortedBy, SortedNote, type OrderSteps } from "./ordering";

const rowPage = (row: DatabaseRow) => `/page/${row.id}`;

/** Table view of a database the user is signed in to. */
export function DatabaseTable({ id, compact, owner, chrome }: { id: string; compact?: boolean; owner?: ShownAt | null; chrome?: Chrome }) {
  const db = useDatabase(id, owner);
  const actions = useDatabaseActions(id, owner);
  const workspaceId = usePluginResourceWorkspace(id, true);
  if (!db.data || isLost(db.error))
    return <ReadState read={db} lost={<div className="py-4 text-sm text-neutral-500">{t("database.notFound")}</div>} className="py-4" />;
  return (
    <DatabasePluginWorkspace.Provider value={workspaceId ?? null}>
      <DatabaseViews data={db.data} actions={actions} compact={compact} chrome={chrome} rowHref={rowPage} />
    </DatabasePluginWorkspace.Provider>
  );
}

type Actions = ReturnType<typeof useDatabaseActions>;

interface ViewProps {
  data: DatabaseData;
  /** Absent: read-only (public page). */
  actions?: Actions;
  compact?: boolean;
  rowHref: (row: DatabaseRow) => string;
  fileUrl?: (id: string) => string;
  /** Parts of the view bar left out (a database block in a small space). */
  chrome?: Chrome;
}

/** A database with its view tabs: the chosen view filters, sorts and groups the rows, as a table or a board. */
export function DatabaseViews(props: ViewProps) {
  const { data, actions } = props;
  const [view, select, named] = useActiveView(data.id, data.views, data.linked?.blockId, !props.compact && !data.linked);
  // A view of a block further down the page, asked for by the address: brought into sight.
  const top = useRef<HTMLDivElement>(null);
  const sought = data.linked ? named : undefined;
  useEffect(() => {
    if (sought) top.current?.scrollIntoView?.({ block: "start" });
  }, [sought]);
  // Rows can be added, and put in order by hand.
  const editable = !!actions && mayMakeRows(data);
  // A locked database keeps its columns and views: its rows can still be filled in.
  const structure = !!actions && atLeast(data.role, "editor") && !data.locked;
  // A linked view's views are its page's: the page's editors may change them, whatever the database's lock.
  const viewsEditable = data.linked ? !!actions && data.linked.canEditViews : structure;
  const me = useSession().user?.id ?? null;
  const ctx: ViewContext = useMemo(() => ({ ...data, me, page: data.linked?.pageId, within: data.linked?.section?.within }), [data, me]);
  // On a public page the server has filtered and sorted the rows, by columns that may not be published.
  const rows = useMemo(() => {
    if (!view?.rowIds) return applyView(ctx, view?.config ?? {});
    const byId = new Map(ctx.rows.map((r) => [r.id, r]));
    return view.rowIds.flatMap((id) => byId.get(id) ?? []);
  }, [ctx, view]);
  const { properties, rows: all, blockers: sent } = data;
  const isPublic = !actions;
  const blockers = useMemo(() => blockersOf({ properties, rows: all, blockers: sent }, isPublic), [properties, all, sent, isPublic]);
  return (
    <CellLimitsContext.Provider value={data.limits}>
    <BlockersContext.Provider value={blockers}>
    {/* The margin leaves room above for the block's own heading. */}
    <div ref={top} className="scroll-mt-12">
      {view && <ViewBar
          data={data}
          view={view}
          onSelect={select}
          actions={actions}
          editable={viewsEditable}
          rowsEditable={editable}
          chrome={props.chrome}
          newRow={() => newRowValues(ctx, view.config)}
        />}
      {view?.type === "board" ? (
        <div className="pt-2">
          <BoardView {...props} view={view} ctx={ctx} rows={rows} editable={editable} viewEditable={viewsEditable} />
        </div>
      ) : view?.type === "list" ? (
        <div className="pt-1">
          <ListView {...props} view={view} ctx={ctx} rows={rows} editable={editable} viewEditable={viewsEditable} />
        </div>
      ) : view?.type === "gallery" ? (
        <div className="pt-3">
          <GalleryView {...props} view={view} ctx={ctx} rows={rows} editable={editable} viewEditable={viewsEditable} />
        </div>
      ) : view?.type === "timeline" ? (
        <div className="pt-2">
          <TimelineView {...props} view={view} ctx={ctx} rows={rows} editable={editable} viewEditable={viewsEditable} />
        </div>
      ) : view?.type === "calendar" ? (
        <div className="pt-2">
          <CalendarView {...props} view={view} ctx={ctx} rows={rows} editable={editable} viewEditable={viewsEditable} />
        </div>
      ) : (
        <TableView {...props} view={view} ctx={ctx} rows={rows} viewEditable={viewsEditable} />
      )}
    </div>
    </BlockersContext.Provider>
    </CellLimitsContext.Provider>
  );
}

export function TableView({
  data,
  actions,
  compact,
  rowHref,
  fileUrl,
  view,
  ctx,
  rows,
  viewEditable,
}: ViewProps & { view: DatabaseViewInfo | undefined; ctx: ViewContext; rows: DatabaseRow[]; viewEditable?: boolean }) {
  const editable = !!actions && mayMakeRows(data);
  const structure = !!actions && atLeast(data.role, "editor") && !data.locked;
  // Somebody with a part of the database arranges the view of a page they edit, and not the columns themselves.
  const arranges = structure || (!!data.partial && !!viewEditable);
  /** The rows they may change, whatever they may do with the database. */
  const acts = !!actions;
  const changeable = useMemo(() => new Set(acts ? data.rows.flatMap((row) => (mayChange(data, row) ? [row.id] : [])) : []), [acts, data]);
  const changesRows = editable || changeable.size > 0;
  const groupProp = data.properties.find((p) => p.id === view?.config.groupBy && canGroupBy(p.type));
  // Empty groups are left out of tables (boards show them, to drop cards in).
  const groupOrder = view?.config.groupOrder;
  const byCategory = groupsByCategory(groupProp, view?.config ?? {});
  const groups = useMemo(
    () => (groupProp ? groupRows(groupProp, rows, ctx, groupOrder, undefined, null, byCategory).filter((g) => g.rows.length) : null),
    [groupProp, rows, ctx, groupOrder, byCategory],
  );
  // Folded on this screen only, by somebody with a part who can't change the view.
  const [foldedHere, setFoldedHere] = useState<string[] | null>(null);
  const collapsed = new Set((!arranges && foldedHere) || (view?.config.collapsedGroups ?? []));
  // Groups are moved by their title, when the view's settings can be changed.
  const groupDrag = useGroupDrag(
    view && actions && arranges && groups ? (key, target, after) => saveGroupOrder(actions, view, "groupOrder", groups, key, target, after) : undefined,
  );
  // Thousands of rows: only the first ones are put on the page, the next ones come while scrolling.
  const { limit, more } = useShownRows(`${data.id}|${view?.id}|${groupProp?.id}`);
  const toggleGroup = (key: string) => {
    if (!view || !actions || (!arranges && !data.partial)) return;
    const next = collapsed.has(key) ? [...collapsed].filter((k) => k !== key) : [...collapsed, key];
    if (!arranges) return setFoldedHere(next);
    actions.updateView.mutate({ viewId: view.id, config: { ...view.config, collapsedGroups: next } });
  };
  const prefill = (group?: { prop: DatabaseProperty; key: string }) => newRowValues(ctx, view?.config ?? {}, group);
  /** Its title is typed next. */
  const named = { onSuccess: ({ row }: { row: DatabaseRow }) => setNaming(row.id) };
  const addRow = (row: NewRowValues) => actions!.addRow.mutate(row, named);
  const columns = useMemo(() => orderedColumns(data.properties, view?.config.columns), [data.properties, view?.config.columns]);
  const visible = useMemo(() => columns.filter((c) => !c.col.hidden), [columns]);
  const hidden = columns.filter((c) => c.col.hidden);
  const [menu, setMenu] = useState<{ propId: string; anchor: HTMLElement } | null>(null);
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const pluginTypes = usePluginPropertyTypes(useContext(DatabasePluginWorkspace), data.id);
  const [addingRelation, setAddingRelation] = useState(false);
  const [calcMenu, setCalcMenu] = useState<{ propId: string; anchor: HTMLElement } | null>(null);
  const [showHidden, setShowHidden] = useState<HTMLElement | null>(null);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const drag = useRef<string | null>(null);
  const mobile = useIsMobile();
  const [rowMenu, setRowMenu] = useState<{ rowId: string; group?: string; anchor: MenuAnchor } | null>(null);
  // The row just added whose title is to be typed. Once the table has it, its cell has begun, or it isn't shown in this view.
  const [naming, setNaming] = useState<string | null>(null);
  useEffect(() => {
    if (naming && data.rows.some((r) => r.id === naming)) setNaming(null);
  }, [naming, data.rows]);
  const rowDrag = useRef<{ rowId: string; group?: string } | null>(null);
  /** In a sorted view a row is dropped in a group (`before` null), not beside a row. */
  const [dropAt, setDropAt] = useState<{ rowId: string; group?: string; before: boolean | null } | null>(null);
  // Rows keep a manual order; a sorted view shows its own.
  const sorts = sortedBy(data, view);
  const regroups = changesRows && !!groupProp && canMoveBetweenGroups(groupProp.type);
  const groupOf = useMemo(() => new Map((groups ?? []).flatMap((g) => g.rows.map((r) => [r.id, g.key] as const))), [groups]);
  // Sub-items: rows under their parent (grouped tables stay flat, a row being in one group only).
  const parentProp = subItemProps(data.properties)?.parent.id;
  const [folded, toggleFold] = useFoldedRows(data.id);
  const tree = useMemo(() => (parentProp && !groups ? nestRows(rows, data.rows, parentProp, folded) : null), [parentProp, groups, rows, data.rows, folded]);
  const nodes = useMemo(
    () =>
      tree?.slice(0, limit).map(({ row, ...place }) => {
        const progress = place.childCount ? subItemsOf(data.properties, data.rows, row) : null;
        return { row, lead: { ...place, open: !folded.has(row.id), done: progress?.done ?? null, total: progress?.total ?? 0 } };
      }),
    [tree, limit, data.properties, data.rows, folded],
  );

  const foldedGroups = [...collapsed].join("\n");
  /** The rows that can be selected, in the order they are shown, also those further down; not those folded away or there only for others. */
  const spots = useMemo((): Spot[] => {
    const folded = new Set(foldedGroups.split("\n"));
    const can = ({ id }: DatabaseRow) => changeable.has(id);
    // The cards of a phone are in no tree, and their groups don't fold.
    if (groups) return groups.flatMap((g) => (!mobile && foldedGroups && folded.has(g.key) ? [] : g.rows.filter(can).map(({ id }) => ({ id, group: g.key }))));
    return (tree && !mobile ? tree.flatMap(({ row, context }) => (context ? [] : [row])) : rows).filter(can).map(({ id }) => ({ id }));
  }, [groups, tree, rows, changeable, foldedGroups, mobile]);
  // One that is only there for its sub-items is selected by hand.
  const shownRows = useMemo(() => (tree?.some(({ context }) => context) ? [...new Set([...rows, ...tree.map(({ row }) => row)])] : rows), [tree, rows]);
  const selection = useRowSelection(`${data.id}|${view?.id}`, shownRows, (row) => changeable.has(row.id), () => spots);
  const selected = selection.ids;

  /** The rows a menu acts on: the selection when the row is part of it, else the row alone. */
  const menuRows = (rowId: string) => (selected.has(rowId) && selected.size > 1 ? data.rows.filter((r) => selected.has(r.id)) : data.rows.filter((r) => r.id === rowId));
  // Rows the open menu acts on, highlighted (worked out once, not for each row).
  const menuTargets = rowMenu ? (selected.has(rowMenu.rowId) && selected.size > 1 ? selected : new Set([rowMenu.rowId])) : null;

  function openRowMenu(e: React.MouseEvent, rowId: string, group?: string) {
    if (!actions) return;
    // Text being edited keeps the browser's menu (copy, paste, spelling).
    // (Rows of a database inside a page sit in the page's editor, which is itself editable: only the nearest counts.)
    const field = (e.target as HTMLElement).closest<HTMLElement>("input, textarea, [contenteditable]");
    const editing = !!field && (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type !== "checkbox") || field.isContentEditable);
    if (e.type === "contextmenu" && editing) return;
    e.preventDefault();
    setRowMenu({ rowId, group, anchor: e.type === "contextmenu" ? { x: e.clientX, y: e.clientY } : (e.currentTarget as HTMLElement) });
  }

  /** What a row added right below another one starts with: in the same group, and in its project where nothing names one. */
  function rowBelow(row: DatabaseRow): NewRowValues | null {
    const key = groupOf.get(row.id);
    const given = prefill(groupProp && key !== undefined && canMoveBetweenGroups(groupProp.type) ? { prop: groupProp, key } : undefined);
    const next = placed(data, given);
    if (next !== "ask") return next;
    const project = projectOf(data, row);
    return project === null ? null : inProject(data.accessPropertyId!, project, given);
  }
  function addRowBelow(row: DatabaseRow) {
    const next = rowBelow(row);
    if (next) actions!.insertRow.mutate({ ...next, after: row.id }, named);
  }

  /** The row whose place this one has in a tree: its own, unless it is only shown for its sub-items. */
  const placedAs = (row: DatabaseRow) => {
    if (!tree?.some((node) => node.row.id === row.id && node.context)) return row;
    const byId = new Map(data.rows.map((r) => [r.id, r]));
    const under = (r: DatabaseRow | undefined, depth = 0): boolean =>
      !!r && depth <= MAX_CHAIN_DEPTH && (r.id === row.id || under(byId.get((r.values[parentProp!] as string[] | null)?.[0] ?? ""), depth + 1));
    return rows.find((r) => under(r)) ?? row;
  };

  /** Whether the dragged row can go beside a row of this group. */
  const takes = (group: string | undefined) => !!rowDrag.current && (rowDrag.current.group === group ? editable && !sorts.length : regroups);

  /** Beside a row, and into its group as on a board: one change. */
  function dropRow(target: DatabaseRow, group: string | undefined, before: boolean) {
    const dragged = rowDrag.current;
    const taken = takes(group);
    rowDrag.current = null;
    setDropAt(null);
    if (!dragged || !taken || !actions) return;
    const { rowId, group: from } = dragged;
    const moved = data.rows.find((r) => r.id === rowId);
    if (!moved) return;
    if (sorts.length) saySorted(sorts);
    const values = groupProp && from !== undefined && group !== undefined ? moveInputs(data.properties, moved, [{ prop: groupProp, from, to: group }]) : {};
    const beside = placedAs(target).id;
    const place = !editable || sorts.length || rowId === beside ? undefined : before ? { before: beside } : { after: beside };
    if (place || Object.keys(values).length) actions.updateCell.mutate({ rowId, values, ...(place && { place }) });
  }

  /** Up and down for the row's menu: among the rows of its group or, in a tree, those under the same parent. */
  function stepsOf({ rowId, group }: { rowId: string; group?: string }): OrderSteps | undefined {
    const row = data.rows.find((r) => r.id === rowId);
    if (!row || !editable || sorts.length || !changeable.has(rowId)) return;
    let among = groups?.find((g) => g.key === group)?.rows ?? rows;
    if (tree) {
      const at = tree.findIndex((node) => node.row.id === rowId);
      if (at < 0) return;
      const { depth, context } = tree[at]!;
      if (context) return;
      let start = at;
      let end = at;
      while (start > 0 && tree[start - 1]!.depth >= depth) start--;
      while (end + 1 < tree.length && tree[end + 1]!.depth >= depth) end++;
      among = tree.slice(start, end + 1).flatMap((node) => (node.depth === depth ? [placedAs(node.row)] : []));
    }
    return orderSteps(among, row, (place) => actions!.updateCell.mutate({ rowId, values: {}, place }));
  }

  const widthOf = (c: ShownColumn) => columnWidth(c, widths);

  function saveColumns(next: ViewColumn[]) {
    if (view && actions && arranges) actions.updateView.mutate({ viewId: view.id, config: { ...view.config, columns: next } });
  }
  const currentColumns = () => columns.map((c) => ({ ...c.col, width: widths[c.prop.id] ?? c.col.width }));
  const setColumn = (propId: string, patch: Partial<ViewColumn>) => saveColumns(currentColumns().map((c) => (c.propertyId === propId ? { ...c, ...patch } : c)));

  function move(fromId: string, toId: string) {
    if (fromId === toId) return;
    const cols = currentColumns();
    const from = cols.findIndex((c) => c.propertyId === fromId);
    const [c] = cols.splice(from, 1);
    cols.splice(cols.findIndex((x) => x.propertyId === toId), 0, c);
    saveColumns(cols);
  }

  function startResize(e: React.PointerEvent, propId: string, start: number) {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    let w = start;
    const onMove = (ev: PointerEvent) => {
      w = Math.max(80, Math.min(1200, Math.round(start + ev.clientX - x0)));
      setWidths((s) => ({ ...s, [propId]: w }));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setColumn(propId, { width: w });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  const changeOptions: RowHandlers["changeOptions"] = (prop, change) =>
    actions!.updateProperty.mutateAsync({ propId: prop.id, ...changeOf(prop, { ...prop.config, options: change(prop.config.options ?? []) }) });

  const menuProp = menu && data.properties.find((p) => p.id === menu.propId);
  const allSelected = spots.length > 0 && spots.every(({ id }) => selected.has(id));
  const gutter = gutterClass(changesRows);

  const inTopHalf = (e: React.DragEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY < r.top + r.height / 2;
  };
  const on = useRef<RowHandlers>(null!);
  on.current = {
    openMenu: openRowMenu,
    addBelow: addRowBelow,
    pick: (id, group, range) => selection.pick({ id, group }, range),
    clearSelection: selection.clear,
    toggleFold,
    drag: (rowId, group, handle) => {
      rowDrag.current = rowId ? { rowId, group } : null;
      if (handle) scrollWhileDragging(handle);
      if (!rowId) setDropAt(null);
    },
    dragOver: (e, row, group) => {
      if (!takes(group)) {
        if (rowDrag.current && dropAt) setDropAt(null);
        return;
      }
      e.preventDefault();
      const before = !editable || sorts.length ? null : inTopHalf(e);
      if (dropAt?.rowId !== row.id || dropAt.group !== group || dropAt.before !== before) setDropAt({ rowId: row.id, group, before });
    },
    drop: (e, row, group) => {
      if (!rowDrag.current) return;
      e.preventDefault();
      dropRow(row, group, inTopHalf(e));
    },
    change: (rowId, propId, value, pluginId) => actions?.updateCell.mutate({ rowId, propId, value, pluginId }),
    changeOptions,
  };
  const shared: RowsProps = {
    databaseId: data.id,
    properties: data.properties,
    people: data.people,
    related: data.related,
    rollupTargets: data.rollupTargets,
    columns: visible,
    widths,
    adds: editable,
    gutter: changesRows,
    structure,
    menu: !!actions,
    rowHref,
    fileUrl,
    // A public page may show one of the two columns only: there the server says what is blocked.
    dependencies: !!dependencyProps(data.properties) || !!data.blockers,
    fence: `${lossGeneration()} ${sessionStamp()}`,
    locale: intlLocale(),
    on,
  };
  const renderRow = (row: DatabaseRow, lead?: RowLead, group?: string) => (
    <TableRow
      key={row.id}
      row={row}
      {...shared}
      {...lead}
      group={group}
      adds={editable && (!data.createIn || !!rowBelow(row))}
      editable={changeable.has(row.id)}
      movable={changeable.has(row.id) && ((editable && !sorts.length) || (regroups && !!groups && groups.length > 1))}
      selected={selected.has(row.id)}
      highlighted={!!menuTargets?.has(row.id)}
      naming={naming === row.id}
      dropLine={dropAt?.rowId === row.id && dropAt.group === group && dropAt.before !== null ? (dropAt.before ? "before" : "after") : undefined}
    />
  );

  const renderCalcs = (calcRows: DatabaseRow[]) =>
    (arranges || Object.keys(view?.config.calculations ?? {}).length > 0) && (
            <div role="row" aria-label={t("table.calculations")} className="group/calc flex">
              <div className={gutter} />
              {visible.map((c) => {
                const fn = view?.config.calculations?.[c.prop.id];
                const result = fn ? calcColumn(data, c.prop, fn, calcRows) : null;
                return (
                  <button
                    key={c.prop.id}
                    style={{ width: widthOf(c) }}
                    disabled={!arranges}
                    aria-label={t("table.calcOf", { name: c.prop.name })}
                    onClick={(e) => setCalcMenu({ propId: c.prop.id, anchor: e.currentTarget })}
                    className="flex shrink-0 items-center justify-end gap-1 truncate px-2 py-1.5 text-xs text-neutral-500 enabled:hover:bg-neutral-100 dark:enabled:hover:bg-neutral-800"
                  >
                    {fn ? (
                      <>
                        <span className="truncate text-neutral-400">{calcShort(fn)}</span>
                        <span className="font-medium tabular-nums text-neutral-800 dark:text-neutral-200">{result ? formatCalc(result, calcFormatProp(data, c.prop)) : "—"}</span>
                      </>
                    ) : (
                      <span className="opacity-0 group-hover/calc:opacity-100">{t("table.calculate")}</span>
                    )}
                  </button>
                );
              })}
            </div>
          );

  const bar = actions && (selected.size > 0 || selection.held) && <SelectionBar data={data} actions={actions} selection={selection} rowHref={rowHref} onClose={selection.clear} />;

  if (mobile) {
    return (
      <RowCards
        data={data}
        actions={actions}
        view={view}
        ctx={ctx}
        rows={rows}
        groups={groups}
        groupProp={groupProp}
        columns={visible}
        editable={editable}
        rowHref={rowHref}
        fileUrl={fileUrl}
        selection={selection}
        bar={bar}
      />
    );
  }

  return (
    <div className="text-sm" data-selectable>
      {editable && groups && view && <SortedNote sorts={sorts} view={view} actions={actions} viewEditable={structure} />}
      {/* The rows' + and ⋮⋮ buttons sit in the left margin. */}
      <div className={`thin-scroll overflow-x-auto ${actions ? "-ml-12 pl-12" : ""} ${compact ? "" : "pb-2"}`}>
        <div role="grid" aria-label={data.title || t("common.database")} className="inline-block min-w-full align-top print:block">
          {/* Header */}
          <div role="row" className="flex border-b border-neutral-200 text-neutral-500 dark:border-neutral-800">
            <div className={`${gutter} flex items-center justify-center`}>
              {changesRows && (
                <input
                  type="checkbox"
                  aria-label={t("table.selectAll")}
                  data-print-hide
                  className="h-3.5 w-3.5 accent-blue-600 opacity-40 hover:opacity-100 focus-visible:opacity-100 checked:opacity-100"
                  checked={allSelected}
                  onChange={allSelected ? selection.clear : selection.all}
                />
              )}
            </div>
            {visible.map((c) => (
              <div
                key={c.prop.id}
                role="columnheader"
                style={{ width: widthOf(c) }}
                draggable={arranges && c.prop.type !== "title"}
                onDragStart={() => (drag.current = c.prop.id)}
                onDragOver={(e) => arranges && drag.current && c.prop.type !== "title" && e.preventDefault()}
                onDrop={() => drag.current && move(drag.current, c.prop.id)}
                onDragEnd={() => (drag.current = null)}
                className="relative shrink-0 border-r border-neutral-200 dark:border-neutral-800"
              >
                <button
                  disabled={!structure}
                  onClick={(e) => setMenu({ propId: c.prop.id, anchor: e.currentTarget })}
                  className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left enabled:hover:bg-neutral-100 dark:enabled:hover:bg-neutral-800"
                >
                  <PropertyIcon type={c.prop.type} size={14} />
                  <span className="truncate" title={c.prop.name}>
                    {c.prop.name}
                  </span>
                </button>
                {arranges && (
                  <div
                    onPointerDown={(e) => startResize(e, c.prop.id, widthOf(c))}
                    className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-blue-400/40"
                  />
                )}
              </div>
            ))}
            {structure && (
              <button data-print-hide aria-label={t("table.addProperty")} onClick={(e) => setAdding(e.currentTarget)} className="flex w-10 shrink-0 items-center justify-center hover:bg-neutral-100 dark:hover:bg-neutral-800">
                <Plus size={16} />
              </button>
            )}
            {hidden.length > 0 && (
              <button data-print-hide onClick={(e) => setShowHidden(e.currentTarget)} className="shrink-0 px-2 text-xs hover:text-neutral-800 dark:hover:text-neutral-200">
                {t("table.hidden", { count: hidden.length })}
              </button>
            )}
          </div>

          {groups ? (
            limitGroups(groups, limit, (g) => !collapsed.has(g.key)).map(({ group: g, rows: shownRows }) => {
              const open = !collapsed.has(g.key);
              const cut = shownRows.length < g.rows.length;
              return (
                <div key={g.key} role="rowgroup" className={`relative ${dropAt && dropAt.before === null && dropAt.group === g.key ? "bg-blue-50 dark:bg-blue-950/40" : ""}`} {...groupDrag.target(g.key)}>
                  <GroupDropLine side={groupDrag.side(g.key)} />
                  <div
                    role="row"
                    aria-label={t("table.group", { name: g.label })}
                    {...groupDrag.source(g.key)}
                    className={`group/group-title relative flex items-center gap-1.5 border-b border-neutral-200 py-1.5 pl-1 dark:border-neutral-800 ${groupDrag.active === g.key ? "opacity-50" : ""}`}
                  >
                    {groupDrag.enabled && <GroupGrip />}
                    <button
                      aria-label={open ? t("table.collapseGroup") : t("table.expandGroup")}
                      aria-expanded={open}
                      onClick={() => toggleGroup(g.key)}
                      disabled={!actions}
                      className="sticky left-1 flex items-center gap-1.5 rounded px-1 py-0.5 enabled:hover:bg-neutral-100 dark:enabled:hover:bg-neutral-800"
                    >
                      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      {g.option ? <OptionChip option={g.option} status={groupProp?.type === "status"} /> : <span className="font-medium">{g.label}</span>}
                      <span className="text-xs text-neutral-400">{g.rows.length}</span>
                    </button>
                  </div>
                  {open && shownRows.map((r) => renderRow(r, undefined, g.key))}
                  {open && cut && <ShowMoreRows shown={limit} total={countGroupRows(groups, (x) => !collapsed.has(x.key))} onMore={more} className="sticky left-0" />}
                  {open && !cut && editable && canMoveBetweenGroups(groupProp!.type) && (
                    <NewRowControl
                      data={data}
                      prefill={() => prefill({ prop: groupProp!, key: g.key })}
                      add={addRow}
                      className="sticky left-0 inline-flex items-center"
                      primary={
                        <button
                          data-print-hide
                          className="sticky left-0 flex items-center gap-1.5 px-2 py-1 text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
                        >
                          <Plus size={14} /> {t("table.newRow")}
                        </button>
                      }
                    />
                  )}
                  {open && !cut && renderCalcs(g.rows)}
                </div>
              );
            })
          ) : (
            <>
              {nodes
                ? nodes.map(({ row, lead }) => renderRow(row, lead))
                : (rows.length > limit ? rows.slice(0, limit) : rows).map((r) => renderRow(r))}
              <ShowMoreRows shown={Math.min(limit, (tree ?? rows).length)} total={(tree ?? rows).length} onMore={more} className="sticky left-0" />
              {renderCalcs(rows)}
            </>
          )}
          {rows.length === 0 && !editable && <div className="px-3 py-2 text-neutral-400">{t("table.noRows")}</div>}

        </div>
      </div>
      {editable && !(groups && canMoveBetweenGroups(groupProp!.type)) && (
        <NewRowControl
          data={data}
          prefill={() => prefill()}
          add={addRow}
          className="inline-flex items-center [&>button:first-child]:w-auto"
          primary={
            <button
              data-print-hide
              className="flex w-full items-center gap-1.5 px-2 py-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <Plus size={14} /> {t("table.newRow")}
            </button>
          }
        />
      )}
      <div className="px-2 pt-1 text-xs text-neutral-400">
        {rows.length !== data.rows.length ? t("table.countOf", { count: rows.length, total: data.rows.length }) : t("table.count", { count: rows.length })}
      </div>
      {bar}

      {rowMenu && actions && menuRows(rowMenu.rowId).length > 0 && (
        <RowMenu
          data={data}
          rows={menuRows(rowMenu.rowId)}
          anchor={rowMenu.anchor}
          actions={actions}
          editable={menuRows(rowMenu.rowId).every((r) => changeable.has(r.id))}
          steps={stepsOf(rowMenu)}
          rowHref={rowHref}
          onClose={() => setRowMenu(null)}
          onDone={selection.clear}
          onSubItem={(rowId, parentId) => {
            if (tree && folded.has(parentId)) toggleFold(parentId);
            setNaming(rowId);
          }}
        />
      )}

      {menu && menuProp && actions && (
        <ColumnMenu
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          prop={menuProp}
          properties={data.properties}
          data={data}
          onRename={(name) => actions.updateProperty.mutate({ propId: menuProp.id, name })}
          onChangeType={(type) => actions.updateProperty.mutate({ propId: menuProp.id, type })}
          onChangeConfig={(config) => actions.updateProperty.mutate({ propId: menuProp.id, ...changeOf(menuProp, config) })}
          onSetMeaning={(change) => actions.setMeaning.mutateAsync({ propId: menuProp.id, ...change })}
          onHide={
            menuProp.type === "title"
              ? undefined
              : () => {
                  setColumn(menuProp.id, { hidden: true });
                  setMenu(null);
                }
          }
          onDelete={() => {
            actions.deleteProperty.mutate(menuProp.id);
            setMenu(null);
          }}
        />
      )}

      {calcMenu && view && actions && (
        <Popover anchor={calcMenu.anchor} onClose={() => setCalcMenu(null)} width={240}>
          <div className="max-h-80 overflow-y-auto">
            {[null, ...calcFunctionsFor(calcType(data, data.properties.find((p) => p.id === calcMenu.propId)!))].map((fn) => (
              <button
                key={fn ?? "none"}
                onClick={() => {
                  const calculations = { ...(view.config.calculations ?? {}) };
                  if (fn) calculations[calcMenu.propId] = fn;
                  else delete calculations[calcMenu.propId];
                  actions.updateView.mutate({ viewId: view.id, config: { ...view.config, calculations } });
                  setCalcMenu(null);
                }}
                className="flex w-full items-center rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                {fn ? calcLabel(fn) : t("calc.none")}
              </button>
            ))}
          </div>
        </Popover>
      )}

      {adding && actions && addingRelation && (
        <Popover
          anchor={adding}
          onClose={() => {
            setAdding(null);
            setAddingRelation(false);
          }}
          width={280}
        >
          <RelationSetup
            data={data}
            onCreate={(databaseId, title, twoWay) => {
              actions.addProperty.mutate({ name: title, type: "relation", config: { databaseId }, twoWay });
              setAdding(null);
              setAddingRelation(false);
            }}
          />
        </Popover>
      )}

      {adding && actions && !addingRelation && (
        <Popover anchor={adding} onClose={() => setAdding(null)} width={220}>
          <div className="max-h-80 overflow-y-auto">
            <div className="px-2 py-1 text-xs text-neutral-500">{t("table.newColumnType")}</div>
            {CREATABLE_TYPES.filter((type) => type !== "plugin").map((type: PropertyType) => (
              <button
                key={type}
                onClick={async () => {
                  if (type === "relation") return setAddingRelation(true);
                  const anchor = adding;
                  setAdding(null);
                  const { property } = await actions.addProperty.mutateAsync({ name: uniqueName(data, typeLabel(type)), type });
                  // Rollups and formulas need their settings first: open them right away.
                  if (type === "rollup" || type === "formula") setMenu({ propId: property.id, anchor });
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                <PropertyIcon type={type} size={14} /> {typeLabel(type)}
              </button>
            ))}
            {pluginTypes.map((pt) => (
              <button
                key={`${pt.pluginId}.${pt.id}`}
                title={pt.description}
                data-plugin-type={`${pt.pluginId}.${pt.id}`}
                onClick={async () => {
                  setAdding(null);
                  if (!pt.current()) return;
                  await actions.addProperty.mutateAsync({ name: uniqueName(data, pt.name), type: "plugin", config: { plugin: { id: pt.pluginId, type: pt.id } } });
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                <span className="w-3.5 text-center text-xs">{pt.icon}</span> {pt.name}
              </button>
            ))}
          </div>
        </Popover>
      )}

      {showHidden && (
        <Popover anchor={showHidden} onClose={() => setShowHidden(null)} width={220}>
          {hidden.map((c) => (
            <button
              key={c.prop.id}
              disabled={!arranges}
              onClick={() => {
                setColumn(c.prop.id, { hidden: false });
                if (hidden.length === 1) setShowHidden(null);
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 enabled:hover:bg-neutral-100 dark:enabled:hover:bg-neutral-800"
            >
              <PropertyIcon type={c.prop.type} size={14} />{" "}
              <span className="truncate" title={c.prop.name}>
                {c.prop.name}
              </span>
              {arranges && <span className="ml-auto text-xs text-blue-600">{t("common.show")}</span>}
            </button>
          ))}
        </Popover>
      )}
    </div>
  );
}

function uniqueName(data: DatabaseData, base: string) {
  const names = new Set(data.properties.map((p) => p.name));
  let name = base;
  for (let i = 2; names.has(name); i++) name = `${base} ${i}`;
  return name;
}

/** Short labels shown before the result under a column. */
const calcShort = (fn: CalcFunction) => t(`calc.short.${fn}` as MessageKey);

function columnValues(data: DatabaseData, prop: DatabaseProperty, rows = data.rows): { values: CellValue[]; type: PropertyType } {
  const values = rows.map((r) => (prop.type === "title" ? r.title : (r.values[prop.id] ?? null)));
  if (prop.type === "rollup") return rollupCalcInput(values, data.rollupTargets[prop.id] ?? null);
  if (prop.type === "formula") return formulaCalcInput(values);
  return { values, type: prop.type };
}

/** Type that decides which calculations a column offers (rollups use what they compute). */
function calcType(data: DatabaseData, prop: DatabaseProperty): PropertyType {
  return columnValues(data, prop).type;
}

// Results by list of rows (a new list whenever the data, the filters or the sorts change), then by column and function:
// a table re-renders on every hover or drag, and going through thousands of rows each time would show.
const calcCache = new WeakMap<DatabaseRow[], Map<DatabaseProperty, Map<CalcFunction, ReturnType<typeof computeCalc> | null>>>();

function calcColumn(data: DatabaseData, prop: DatabaseProperty, fn: CalcFunction, rows: DatabaseRow[]) {
  let byProp = calcCache.get(rows);
  if (!byProp) calcCache.set(rows, (byProp = new Map()));
  let byFn = byProp.get(prop);
  if (!byFn) byProp.set(prop, (byFn = new Map()));
  if (byFn.has(fn)) return byFn.get(fn)!;
  const { values, type } = columnValues(data, prop, rows);
  const result = calcFunctionsFor(type).includes(fn) ? computeCalc(fn, values, type) : null;
  byFn.set(fn, result);
  return result;
}

/** Property whose number format applies to a column's result (a rollup's target for rollups). */
function calcFormatProp(data: DatabaseData, prop: DatabaseProperty) {
  const p = prop.type === "rollup" ? (data.rollupTargets[prop.id] ?? null) : prop;
  return p && numberFormatOf(p);
}

function RelationSetup({ data, onCreate }: { data: DatabaseData; onCreate: (databaseId: string, name: string, twoWay: boolean) => void }) {
  const list = useDatabaseList();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<{ id: string; title: string } | null>(null);
  const [twoWay, setTwoWay] = useState(true);
  const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  if (picked) {
    const self = picked.id === data.id;
    return (
      <div className="space-y-2 p-1">
        <p>
          {t("relation.to")} <span className="font-medium">{pageTitle(picked.title)}</span>
        </p>
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={twoWay} onChange={(e) => setTwoWay(e.target.checked)} />
          <span>
            {t("relation.alsoShowIn")} {self ? t("relation.thisDatabase") : <span className="font-medium">{pageTitle(picked.title)}</span>}
            <span className="block text-xs text-neutral-500">{t("relation.twoWayHelp", { name: pageTitle(data.title) })}</span>
          </span>
        </label>
        <div className="flex justify-end gap-2">
          <button onClick={() => setPicked(null)} className="rounded px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
            {t("common.back")}
          </button>
          <button
            onClick={() => onCreate(picked.id, uniqueName(data, pageTitle(picked.title)), twoWay)}
            className="rounded bg-neutral-900 px-3 py-1 text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900"
          >
            {t("relation.create")}
          </button>
        </div>
      </div>
    );
  }
  const databases = (list.data ?? []).filter((d) => norm(pageTitle(d.title)).includes(norm(query)));
  return (
    <div>
      <div className="px-2 py-1 text-xs text-neutral-500">{t("relation.which")}</div>
      <input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("relation.search")}
        className="mb-1 w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      <div className="max-h-64 overflow-y-auto">
        {databases.map((d) => (
          <button key={d.id} onClick={() => setPicked(d)} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <span className="w-4 text-center">{pageIcon(d.icon) ?? "🗃"}</span>
            <span className="truncate">
              {pageTitle(d.title)}
              {d.id === data.id && <span className="text-neutral-400"> ({t("relation.thisDatabase")})</span>}
            </span>
          </button>
        ))}
        {list.data && !databases.length && <p className="px-2 py-1 text-neutral-500">{t("relation.none")}</p>}
      </div>
    </div>
  );
}
