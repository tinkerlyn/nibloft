import {
  BLOCKED_FILTER_ID,
  THIS_PAGE,
  blockedInputs,
  calcFunctionsFor,
  computeCalc,
  filterKind,
  formulaCalcInput,
  formulaReferences,
  parseFormula,
  groupRows,
  groupsByCategory,
  nestRows,
  optionsOfBoard,
  prepareView,
  relatedGroupsOf,
  rollupCalcInput,
  subItemProps,
  type CellValue,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type FilterKind,
  type GroupAxis,
  type RowGroup,
  type ViewContext,
} from "../../reuse/database";
import { boardCellKey, boardSubGroupProperty, viewGroupProperty } from "./board";
import { axisGroups, boardRelation, groupsPage, type AxisGroups, type GroupsState } from "./relatedGroups";
import type { KeptGroups } from "./relatedGroupsStore";
import { calendarDayKey, calendarDays, calendarProperty } from "./calendar";
import { knownFilter } from "../view-config/command";
import { sameCell } from "./overlay";
import type { ViewGroup, ViewSummary } from "./types";

export type Fact = { row: DatabaseRow; partial: Set<string> };
type Slot = { id: string; depth: number; context: boolean; childCount: number };
/** Where a row is among those it is put in order with; `placedAs`: the row whose place it has, when it is only shown for its sub-items. */
export type RowPosition = { index: number; count: number; placedAs?: string };
type Keys = ReturnType<ReturnType<typeof prepareView>["keys"]>;
export type Layout = {
  entries: Slot[] | null;
  count: number;
  groups: ViewGroup[];
  subGroups: ViewGroup[];
  relatedGroups?: Partial<Record<GroupAxis, GroupsState>>;
  leftOut?: number;
  /** Rows by group key, on a board with rows of columns by `boardCellKey`, and on a calendar by `calendarDayKey`. */
  groupRows: Map<string, Slot[]>;
  /** How many rows each board cell (`boardCellKey`) or calendar day (`calendarDayKey`) holds. */
  cells?: Record<string, number>;
  summaries: Record<string, ViewSummary>;
  groupSummaries?: Record<string, Record<string, ViewSummary>>;
};

/** The properties that split a view's rows into groups. A board without a chosen one uses its default property. */
export function groupingColumns(view: DatabaseViewInfo | null, properties: readonly DatabaseProperty[]): string[] {
  const config = view?.config ?? {};
  const board = view?.type === "board" ? viewGroupProperty(view.type, properties, config)?.id : undefined;
  // A calendar places its rows by a date: a row whose date isn't known yet can't be placed on a day.
  const calendar = view?.type === "calendar" ? calendarProperty(properties, config)?.id : undefined;
  return [config.groupBy, board, config.subGroupBy, calendar].flatMap((key) => (key ? [key] : []));
}

const viewFilters = (view: DatabaseViewInfo | null) => [...(view?.config.simpleFilters ?? []), ...(view?.config.filters ?? [])];

/** Which rows it shows depends on the page it stands on. */
export const namesThisPage = (view: DatabaseViewInfo | null) => viewFilters(view).some(({ rowIds }) => rowIds?.includes(THIS_PAGE));

/** The columns that a view's filters read: "is blocked" reads two, also of other rows than the one it is about. */
const filterColumns = (view: DatabaseViewInfo | null, properties: readonly DatabaseProperty[]): string[] =>
  viewFilters(view).flatMap((f) => (f.propertyId === BLOCKED_FILTER_ID ? blockedInputs([...properties]) : [f.propertyId]));

const axes = ["groupBy", "subGroupBy"] as const satisfies readonly GroupAxis[];

/** The columns that say which rows of this same database a board has columns for ("Parent"). */
const groupFilterColumns = (view: DatabaseViewInfo | null, properties: readonly DatabaseProperty[], databaseId?: string): string[] =>
  axes.flatMap((axis) => {
    const prop = boardRelation(view, properties, axis);
    const chosen = view && prop && prop.config.databaseId === databaseId && relatedGroupsOf(view, axis);
    return chosen && typeof chosen === "object" ? chosen.filters.flatMap((f) => (f.propertyId === BLOCKED_FILTER_ID ? blockedInputs([...properties]) : [f.propertyId])) : [];
  });

/** The columns that decide which rows a view shows and where: its filters, sorts and grouping. */
export function orderingColumns(view: DatabaseViewInfo | null, properties: readonly DatabaseProperty[]): Set<string> {
  const config = view?.config ?? {};
  return new Set([
    ...filterColumns(view, properties),
    ...(config.sorts ?? []).map((s) => s.propertyId),
    ...groupingColumns(view, properties),
  ]);
}

/**
 * The server's list for a view this iPad cannot order (archive issue 246): its rows in the browser's order as of the
 * last sync. `created` names rows made on this iPad since, which the list cannot know: they are shown after it.
 */
export type ServerOrder = { rows: readonly string[]; created: readonly string[] };

export function viewColumns(view: DatabaseViewInfo | null, properties: DatabaseProperty[], databaseId?: string): Set<string> {
  const config = view?.config ?? {};
  const sub = subItemProps(properties);
  return new Set([
    ...filterColumns(view, properties),
    ...(config.sorts ?? []).map((s) => s.propertyId),
    ...Object.keys(config.calculations ?? {}),
    ...groupingColumns(view, properties),
    ...groupFilterColumns(view, properties, databaseId),
    ...(sub ? [sub.parent.id] : []),
  ]);
}

export function layoutInputs(columns: ReadonlySet<string>, properties: DatabaseProperty[]): ReadonlySet<string> {
  const inputs = new Set(columns);
  const byId = new Map(properties.map((property) => [property.id, property]));
  const byName = new Map(properties.map((property) => [property.name, property.id]));
  for (const id of inputs) {
    const property = byId.get(id);
    if (property?.type === "rollup" && property.config.relationPropertyId) inputs.add(property.config.relationPropertyId);
    if (property?.type === "formula" && property.config.expression) {
      // The evaluator handles expression errors and opaque server functions.
      try {
        for (const name of formulaReferences(parseFormula(property.config.expression))) {
          const dependency = byName.get(name);
          if (dependency) inputs.add(dependency);
        }
      } catch {
        // An opaque sort is disabled until the evaluator has its inputs.
      }
    }
  }
  return inputs;
}

export function changedFact(previous: Fact | undefined, current: Fact | undefined): boolean {
  if (!previous || !current) return previous !== current;
  const a = previous.row;
  const b = current.row;
  return a.title !== b.title || a.pageType !== b.pageType || !sameCell(a.values, b.values) || !sameCell([...previous.partial], [...current.partial]);
}

const flat = (row: DatabaseRow): Slot => ({ id: row.id, depth: 0, context: false, childCount: 0 });

export class ViewLayout {
  private order: string[] = [];
  private readonly keys = new Map<string, Keys>();
  private positions = new Map<string, number>();
  private pipeline?: ReturnType<typeof prepareView>;
  private current?: Layout;
  private blocked = new Set<string>();
  private server?: ServerOrder;
  private serverChanged = false;

  /** A condition of a newer server: leaving it out would show other rows than the browser. */
  private readonly foreign: boolean;

  private kept: readonly KeptGroups[] = [];
  /** How many rows of this same database a board shows as groups, by axis. */
  private readonly offered: Partial<Record<GroupAxis, number>> = {};

  constructor(private readonly view: DatabaseViewInfo | null, private readonly databaseId = "") {
    this.foreign = viewFilters(view).some((filter) => !knownFilter(filter));
  }

  /** Use the server's list while the view cannot be ordered here. Rows it names and the replica lacks are hidden. */
  serve(order: ServerOrder | undefined) {
    const same = order === this.server || (!!order && !!this.server && sameCell(order.rows, this.server.rows) && sameCell(order.created, this.server.created));
    if (same) return;
    this.server = order;
    this.serverChanged = true;
  }

  /** The server's answers about the related rows that boards are grouped by. */
  relate(kept: readonly KeptGroups[]) {
    this.kept = kept;
    this.current = undefined;
  }

  /** More of the rows of this same database as groups. False when they are another database's: the server is asked. */
  showMore(axis: GroupAxis, properties: readonly DatabaseProperty[]) {
    if (boardRelation(this.view, properties, axis)?.config.databaseId !== this.databaseId) return false;
    this.offered[axis] = (this.offered[axis] ?? groupsPage) + groupsPage;
    this.current = undefined;
    return true;
  }

  /** The view shows the server's list: membership and order as of the last sync. */
  get serverOrdered() {
    return this.disabled && !!this.server;
  }

  /** As it was last worked out. */
  get shown() {
    return this.current;
  }

  invalidateFolds() {
    this.current = undefined;
  }

  get disabled() {
    return this.foreign || this.blocked.size > 0;
  }

  update(ctx: ViewContext, manual: readonly string[], facts: ReadonlyMap<string, Fact>, dirty: ReadonlySet<string>, at: number, invalidate: boolean): number {
    const config = this.view?.config ?? {};
    const ordering = orderingColumns(this.view, ctx.properties);
    // Only the server gives numbers. Until it has, a new item has none, which is known: it stands where rows without a value do.
    for (const { id, type } of ctx.properties) if (type === "unique_id") ordering.delete(id);
    const wasDisabled = this.disabled;
    if (invalidate) this.blocked.clear();
    for (const id of invalidate ? manual : dirty) {
      const row = facts.get(id);
      if (row && [...row.partial].some((id) => ordering.has(id))) this.blocked.add(id);
      else this.blocked.delete(id);
    }
    const kindChanged =
      this.pipeline &&
      [...this.pipeline.kinds].some(
        ([id, kind]) =>
          filterKind(
            ctx.properties.find((p) => p.id === id)!,
            ctx,
          ) !== kind,
      );
    // "Is blocked": a changed row can let others in or out.
    const others = dirty.size > 0 && viewFilters(this.view).some((f) => f.propertyId === BLOCKED_FILTER_ID);
    const rebuild = invalidate || !this.pipeline || wasDisabled !== this.disabled || kindChanged || this.serverChanged || others;
    if (!rebuild && !dirty.size) return 0;
    this.serverChanged = false;
    this.current = undefined;
    if (this.serverOrdered) {
      // Membership and order are the server's; local edits move nothing until the next list.
      const { rows, created } = this.server!;
      this.positions = new Map(manual.map((id, i) => [id, i]));
      this.pipeline = prepareView(ctx, {}, new Date(at));
      this.keys.clear();
      const listed = new Set(rows);
      // In a section, the list has the rows of all pages.
      const here = (id: string) => facts.has(id) && (!ctx.within || this.pipeline!.includes(facts.get(id)!.row));
      this.order = [...rows.filter(here), ...created.filter((id) => here(id) && !listed.has(id))];
      return manual.length;
    }
    if (rebuild) {
      this.positions = new Map(manual.map((id, i) => [id, i]));
      this.pipeline = prepareView(ctx, this.disabled ? {} : config, new Date(at));
      this.order = [];
      this.keys.clear();
      for (const id of manual) {
        const row = facts.get(id)!.row;
        if (!this.pipeline.includes(row)) continue;
        this.keys.set(id, this.pipeline.keys(row));
        this.order.push(id);
      }
      this.order.sort((a, b) => this.compare(a, b));
      return manual.length;
    }
    for (const id of dirty) {
      const previous = this.keys.get(id);
      if (previous) {
        const index = this.insertionPoint(id);
        if (this.order[index] === id) this.order.splice(index, 1);
        this.keys.delete(id);
      }
      const row = facts.get(id)?.row;
      if (!row || !this.pipeline!.includes(row)) continue;
      this.keys.set(id, this.pipeline!.keys(row));
      this.order.splice(this.insertionPoint(id), 0, id);
    }
    return dirty.size;
  }

  indexOf(id: string, group?: string): number {
    if (group !== undefined) return this.current?.groupRows.get(group)?.findIndex((slot) => slot.id === id) ?? -1;
    return this.current?.entries?.findIndex((slot) => slot.id === id) ?? this.order.indexOf(id);
  }

  slotFor(id: string): Slot {
    return this.current?.entries?.find((slot) => slot.id === id) ?? { id, depth: 0, context: false, childCount: 0 };
  }

  private trees?: { layout: Layout; places: Map<string, { among: { id: string }[]; index: number; placedAs?: string }> };

  /** The rows of a tree by their parents. A row that is only shown for its sub-items has the place of the first of them. */
  private treeOf(layout: Layout, facts: ReadonlyMap<string, Fact>, parent: string) {
    if (this.trees?.layout === layout) return this.trees.places;
    const places = new Map<string, { among: { id: string }[]; index: number; placedAs?: string }>();
    const stands = new Map<string, string>();
    if (layout.entries!.some(({ context }) => context)) {
      for (const id of this.order) {
        const seen = new Set([id]);
        for (let at = facts.get(id); at; ) {
          const above = (at.row.values[parent] as string[] | null | undefined)?.[0];
          if (!above || seen.has(above)) break;
          seen.add(above);
          if (!stands.has(above)) stands.set(above, id);
          at = facts.get(above);
        }
      }
    }
    const open: { id: string }[][] = [];
    for (const { id, depth, context } of layout.entries!) {
      open.length = Math.min(open.length, depth + 1);
      const among = (open[depth] ??= []);
      const placedAs = context ? stands.get(id) : undefined;
      places.set(id, { among, index: among.length, placedAs });
      among.push({ id: placedAs ?? id });
    }
    this.trees = { layout, places };
    return places;
  }

  private inTree(layout: Layout, facts: ReadonlyMap<string, Fact>, properties: readonly DatabaseProperty[], group?: string) {
    const parent = group === undefined && layout.entries && subItemProps([...properties])?.parent.id;
    return parent ? this.treeOf(layout, facts, parent) : undefined;
  }

  /** The place of each row of a window that starts at `offset`. */
  placesOf(layout: Layout, facts: ReadonlyMap<string, Fact>, properties: readonly DatabaseProperty[], group?: string): (id: string, index: number) => RowPosition {
    const tree = this.inTree(layout, facts, properties, group);
    const count = group === undefined ? this.order.length : (layout.groupRows.get(group)?.length ?? 0);
    return (id, index) => {
      const place = tree?.get(id);
      return place ? { index: place.index, count: place.among.length, ...(place.placedAs && { placedAs: place.placedAs }) } : { index, count };
    };
  }

  /** The rows that a row is put in order with, as they are shown. */
  among(layout: Layout, facts: ReadonlyMap<string, Fact>, properties: readonly DatabaseProperty[], id: string, group?: string): readonly { id: string }[] {
    const tree = this.inTree(layout, facts, properties, group);
    if (tree) return tree.get(id)?.among ?? [];
    return group === undefined ? this.order.map((id) => ({ id })) : (layout.groupRows.get(group) ?? []);
  }

  window(layout: Layout, offset: number, limit: number, group?: string): Slot[] {
    if (group !== undefined) return (layout.groupRows.get(group) ?? []).slice(offset, offset + limit);
    return (
      layout.entries?.slice(offset, offset + limit) ?? this.order.slice(offset, offset + limit).map((id) => ({ id, depth: 0, context: false, childCount: 0 }))
    );
  }

  private compare(a: string, b: string): number {
    return this.pipeline!.compare(this.keys.get(a)!, this.keys.get(b)!) || this.positions.get(a)! - this.positions.get(b)!;
  }

  private insertionPoint(id: string): number {
    let low = 0;
    let high = this.order.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.compare(this.order[mid]!, id) < 0) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  materialize(ctx: ViewContext, facts: ReadonlyMap<string, Fact>, folded: ReadonlySet<string>): Layout {
    if (this.current) return this.current;
    const config = this.view?.config ?? {};
    const board = this.view?.type === "board";
    // With the server's list, groups and days are placed from the values the replica has, as the browser would.
    const placed = !this.disabled || this.serverOrdered;
    const group = placed && viewGroupProperty(this.view?.type, ctx.properties, config);
    const subGroup = placed && board && boardSubGroupProperty(ctx.properties, config);
    const calendar = placed && this.view?.type === "calendar" ? calendarProperty(ctx.properties, config) : undefined;
    const parent = subItemProps(ctx.properties)?.parent;
    // A timeline shows its rows flat, as on the web: sub-items nest in tables and lists.
    const nest = !group && parent && (!this.view || this.view.type === "table" || this.view.type === "list");
    if (!group && !subGroup && !nest && !calendar && !Object.keys(config.calculations ?? {}).length) {
      this.current = { entries: null, count: this.order.length, groups: [], subGroups: [], groupRows: new Map(), summaries: {} };
      return this.current;
    }
    const ordered = this.order.map((id) => facts.get(id)!.row);
    const axis = (name: GroupAxis, on: unknown): AxisGroups | undefined =>
      on ? axisGroups(this.view, this.databaseId, ctx, name, this.kept, this.offered[name]) : undefined;
    const columns = axis("groupBy", board && group);
    const lanes = axis("subGroupBy", subGroup);
    // A board has a column for each option that is offered there, and for those its cards have.
    const offered = board && group ? optionsOfBoard(ctx, this.view!, group) : null;
    const groups = group ? groupRows(group, ordered, ctx, config.groupOrder, columns?.related, offered, groupsByCategory(group, config)) : [];
    // Boards show their empty columns, so that cards can be dropped in them.
    const presentedGroups = board ? groups : groups.filter(({ rows }) => rows.length > 0);
    const subGroups = subGroup ? groupRows(subGroup, ordered, ctx, config.subGroupOrder, lanes?.related, null, groupsByCategory(subGroup, config, "subGroupBy")) : [];
    // Where the view leaves out related rows, their cards aren't in any column (or row of columns).
    const inLanes = lanes?.related?.only && subGroups.length ? new Set(subGroups.flatMap(({ rows }) => rows)) : undefined;
    const leaves = (columns?.related?.only || inLanes) && !columns?.state.more && !lanes?.state.more;
    const inColumns = leaves ? new Set(groups.flatMap(({ rows }) => rows)) : undefined;
    const leftOut = inColumns ? ordered.filter((row) => !inColumns.has(row) || (inLanes && !inLanes.has(row))).length : 0;
    const cellRows = new Map<string, Slot[]>();
    if (board && subGroups.length) {
      for (const lane of subGroups) {
        const ids = new Set(lane.rows.map(({ id }) => id));
        for (const column of presentedGroups) cellRows.set(boardCellKey(lane.key, column.key), column.rows.filter(({ id }) => ids.has(id)).map(flat));
      }
    }
    // A calendar day holds the rows whose date (or date range) covers it, in the view's order: the web's `placeRow`.
    if (calendar) {
      for (const row of ordered) {
        for (const day of calendarDays(calendar, row)) {
          const key = calendarDayKey(day);
          const slots = cellRows.get(key);
          if (slots) slots.push(flat(row));
          else cellRows.set(key, [flat(row)]);
        }
      }
    }
    const nested = nest
      ? nestRows(ordered, ctx.rows, parent.id, folded).map(({ row, depth, context, childCount }) => ({ id: row.id, depth, context, childCount }))
      : undefined;
    const calculations = Object.entries(config.calculations ?? {}).flatMap(([id, fn]) => {
      const property = ctx.properties.find((p) => p.id === id);
      return property ? [{ id, property, fn }] : [];
    });
    const summarize = (rows: DatabaseRow[]): Record<string, ViewSummary> =>
      Object.fromEntries(calculations.map(({ id, property, fn }) => {
        const values = rows.map((row): CellValue => property.type === "title" ? row.title : (row.values[id] ?? null));
        const arg = calculationInput(property, values, ctx.rollupTargets[id]);
        return [id, {
          value: calcFunctionsFor(arg.type).includes(fn) ? computeCalc(fn, arg.values, arg.type) : null,
          partial: (this.disabled && !this.serverOrdered) || rows.some((row) => facts.get(row.id)!.partial.has(id)),
        }];
      }));
    const describe = ({ key, label, related, rows }: RowGroup): ViewGroup => ({ key, label, count: rows.length, ...(related && { related }) });
    const inBoth = (rows: DatabaseRow[]) => (inLanes ? rows.filter((row) => inLanes.has(row)) : rows);
    this.current = {
      entries: nested ?? null,
      count: nested?.length ?? ordered.length,
      groups: presentedGroups.map((entry) => describe({ ...entry, rows: inBoth(entry.rows) })),
      subGroups: subGroups.map(describe),
      ...((columns || lanes) && {
        relatedGroups: { ...(columns && { groupBy: columns.state }), ...(lanes && { subGroupBy: lanes.state }) },
      }),
      ...(leftOut && { leftOut }),
      groupRows: new Map([...presentedGroups.map(({ key, rows }) => [key, rows.map(flat)] as const), ...cellRows]),
      cells: cellRows.size ? Object.fromEntries([...cellRows].map(([key, slots]) => [key, slots.length])) : undefined,
      summaries: summarize(ordered),
      groupSummaries: this.view?.type === "table" && presentedGroups.length && calculations.length
        ? Object.fromEntries(presentedGroups.map(({ key, rows }) => [key, summarize(rows)]))
        : undefined,
    };
    return this.current;
  }
}

function calculationInput(property: DatabaseProperty, values: CellValue[], target: DatabaseProperty | null | undefined) {
  if (property.type === "rollup") return rollupCalcInput(values, target ?? null);
  if (property.type === "formula") return formulaCalcInput(values);
  return { values, type: property.type };
}

export const hasDateFilter = (view: DatabaseViewInfo | null, kinds?: ReadonlyMap<string, FilterKind>) =>
  viewFilters(view).some(
    (f) =>
      (f.operator === "within" ||
        f.operator === "between" ||
        (typeof f.value === "string" && /^(today|tomorrow|yesterday|one_(week|month)_(ago|from_now))$/.test(f.value))) &&
      (!kinds || kinds.get(f.propertyId) === "date"),
  );
