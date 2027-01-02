import { canConfigureViews, canProjectViewEdits, projectViews, storedViews, viewEntries, viewLocks } from "../view-config/projection";
import { readPresentation } from "../presentation/document";
import { readFolds, sectionFoldsTable } from "../presentation/folds";
import { lastTabTable, readLastTab } from "../presentation/lastTab";
import { offerPeople, readOfferRows } from "../schema/offerNames";
import { shownSchema } from "../schema/projection";
import { dependencyProps, filterKind, formulaCalcInput, hasConditions, holdsUp, rollupCalcInput, placeAfterStep, withRowPlaced, type GroupAxis, type OrderStep, type RowPlace } from "../../reuse/database";
import type { CellValue, DatabaseProperty, DatabaseRow, DatabaseViewInfo, RelatedRow, ViewConfig, ViewContext } from "../../reuse/database";
import type { Commit, ReadTransaction, Replica, Task } from "../../storage";
import { Queue } from "../../storage/transaction";
import { pendingAccessChange } from "../../policy/pending";
import { readCatalogState } from "../../sync/catalog";
import { recoveryLocked, targetId, type Entry } from "../../sync/outbox";
import { rowPlace } from "../../sync/rowPlace";
import { linkedRowOf } from "../../reuse/links";
import type { Spot } from "../../reuse/manyRows";
import { evaluateRows, readEvaluationContext, relatedLabel, relationRef, type Evaluated, type EvaluationContext } from "./evaluate";
import { boardCellKey } from "./board";
import { readFilterNames } from "./filterRows";
import { changedFact, hasDateFilter, layoutInputs, namesThisPage, ViewLayout, viewColumns, type Fact } from "./layout";
import { readLinkGroups } from "./links";
import { membershipBasis } from "./membership";
import { membershipTable, readMemberships, type KeptMembership } from "./membershipStore";
import { overlayRow, pending, rowCommands, sameCell, type RowOverlay } from "./overlay";
import { readRelatedGroups, relatedGroupsTable } from "./relatedGroupsStore";
import {
  frameBodies,
  frameKey,
  layoutSelectionKey,
  manualRowIds,
  pageSize,
  projectionState,
  readableProjection,
  rowLinks,
  selectionFromKey,
  type ProjectionState,
} from "./replica";
import { reciprocalEdits, type Reciprocal } from "./reciprocal";
import { directoryTable } from "../../people/store";
import { framesTable, unavailableSelectionKey } from "./purge";
import { compareDatabaseWatermark, selectionKey } from "./selection";
import { editsDatabase, editsSomeRows, madeHere, making, mayChangeRow, ordersRows, readProjects } from "./rights";
import { mayMakeRows } from "../../reuse/rowRights";
import { readRowProperties } from "./rowProperties";
import type { CellMark, DatabaseSelection, RowBlockers, ViewChange, ViewRow, ViewWindow } from "./types";

// null allows the catalog fallback. undefined means the title must be concealed.
export type RowTitle = string | null | undefined;

type Notice = { rows: Set<string>; related: Set<string>; reset: boolean; overlays: boolean; viewList: boolean; membership: boolean; groups: boolean };
type RowLookup = { id: string; allowCold?: true };
const notice = (): Notice => ({ rows: new Set(), related: new Set(), reset: false, overlays: false, viewList: false, membership: false, groups: false });
type RowFact = Fact & { derived: Record<string, CellValue>; marks: Record<string, CellMark>; references: string[]; clock: boolean; /** The rows it blocks wait for it. */ holdsUp: boolean };
export type ViewWork = { evaluatedRows: number; filterRows: number; windowRows: number };
/**
 * Where a view stands as a section on the page of a row, and in which relation its rows name that page (without: all rows are shown).
 * `view`: one that isn't among those of the database, because it was made for the section.
 */
export type ShownAt = { page: string; within?: string; view?: DatabaseViewInfo };
export type ViewOptions = {
  rowPageId?: string;
  viewId?: string;
  folded?: ReadonlySet<string>;
  weekStartsOn?: 0 | 1;
  fallbackToFirst?: boolean;
  section?: ShownAt;
};

const MAX_WINDOW = 250;
/** As many as the mark of a blocked row names; of more it only says that there are. */
const namedBlockers = 5;
const layoutSettings = [
  "columns",
  "calculations",
  "filters",
  "filterMode",
  "simpleFilters",
  "sorts",
  "groupBy",
  "groupCategories",
  "groupOrder",
  "subGroupBy",
  "subGroupCategories",
  "subGroupOrder",
  "relatedGroups",
  "relatedSubGroups",
] as const satisfies readonly (keyof ViewConfig)[];

function sameViewLayout(previous: DatabaseViewInfo | null, current: DatabaseViewInfo | null) {
  return previous?.id === current?.id && previous?.type === current?.type &&
    layoutSettings.every((setting) => sameCell(previous?.config[setting], current?.config[setting]));
}

/** The edits made here that change the manual order: new rows and rows put elsewhere, as they were made. */
const orderEdits = (overlays: ReadonlyMap<string, RowOverlay>): Entry[] =>
  [...overlays.values()]
    .flatMap(({ entries }) => entries.filter((entry) => (pending(entry) || entry.state === "applied") && (entry.command.type === "row.create" || rowPlace(entry.command))))
    .sort((a, b) => a.sequence - b.sequence);

/** The manual order with those edits, one after the other: a card can go beside a card that was just made or moved. */
function withOrderEdits(manual: string[], edits: readonly Entry[]): string[] {
  if (!edits.length) return manual;
  const ids = new Set(manual);
  let rows = manual.map((id) => ({ id }));
  for (const { command } of edits) {
    if (command.type === "row.create") {
      const { id, after } = command.payload;
      if (ids.has(id)) continue;
      const index = typeof after === "string" ? rows.findIndex((row) => row.id === after) : -1;
      rows.splice(after === null ? 0 : index < 0 ? rows.length : index + 1, 0, { id });
      ids.add(id);
      continue;
    }
    const place = rowPlace(command);
    if (command.type === "row.setCells" && place) rows = withRowPlaced(rows, command.payload.id, place);
  }
  return rows.map(({ id }) => id);
}
const orderKey = (edits: readonly Entry[]) => edits.map(({ command }) => [targetId(command), rowPlace(command) ?? null]);

type ViewState = {
  context: EvaluationContext;
  view: DatabaseViewInfo | null;
  layout: ViewLayout;
  facts: Map<string, RowFact>;
  references: Map<string, Set<string>>;
  clockRows: Set<string>;
  partialRows: Set<string>;
  manual: string[];
  position: Map<string, number>;
  compactRows: DatabaseRow[];
  links: Map<string, string | null>;
  columns: Set<string>;
  layoutInputs: ReadonlySet<string>;
  /** What the rows are called that options are offered for, where some are for some rows only. */
  offerRows?: Record<string, RelatedRow>;
  overlay: Map<string, RowOverlay>;
  reciprocal: Reciprocal;
  rollupTargets: Record<string, DatabaseProperty | null>;
  environment: ProjectionState["environment"];
  at: number;
  /** The server's kept list for this view, when it was computed from the view's current filters and sorts. */
  membership?: KeptMembership;
};

// Resolve both grants in one local snapshot. A database checkpoint can keep
// its old sequence on a successful no-op poll, even after this person was sent
// newer copies of other databases. Compare the row and its editable schema, ignoring
// the predecessor (always null for a standalone row) and saved view filters.
function* rowProjection(tx: ReadTransaction, key: string, individualKey: string | undefined, id: string) {
  const source = yield* readableProjection(tx, key);
  const individual = individualKey ? yield* readableProjection(tx, individualKey) : undefined;
  if (!individual) return { projection: source };
  if (!source) return { projection: individual, databaseHasRow: false, databaseCached: false };
  const order = compareDatabaseWatermark(source.environment!.watermark, individual.environment!.watermark);
  // Database snapshots omit templates, and row frames have no template flag.
  // An omission can also mean deletion. As in retireMissingRows, require a
  // fresh explicit row load before showing an omitted template offline again.
  if (order > 0) return { projection: source };
  const keys = ["schema", frameKey("row", id)];
  const parentFrames = yield* frameBodies(tx, key, keys);
  const parentRow = parentFrames.find((frame) => frame.type === "row");
  if (!parentRow) return { projection: individual, databaseHasRow: false, databaseCached: true };
  if ((!source.cursor || source.environment!.staleDependencies.length) && individual.cursor && !individual.environment!.staleDependencies.length) {
    return { projection: individual, databaseHasRow: true, databaseCached: true };
  }
  const frames = yield* frameBodies(tx, individual.key, keys);
  const row = frames.find((frame) => frame.type === "row");
  const schema = frames.find((frame) => frame.type === "schema");
  const parentSchema = parentFrames.find((frame) => frame.type === "schema");
  // A direct full grant also permits cell edits. Keep the database's own
  // role and locks when using its editor, never the stronger row grant.
  const parentRole = parentSchema && (parentRow.row.role ?? parentSchema.role);
  const compatible = schema && parentSchema &&
    (schema.role === parentRole || (editsDatabase(schema) && mayChangeRow(parentSchema, parentRow.row)));
  // The copy of one row has its role on the whole copy, and not on the row.
  const shown = { ...parentRow.row, role: row?.row.role };
  const current = compatible && (order === 0 || (sameCell(schema.properties, parentSchema.properties) && sameCell(row?.row, shown)));
  return { projection: current ? source : individual, databaseHasRow: true, databaseCached: true };
}

export class DatabaseView {
  private readonly key: string;
  private readonly individualKey?: string;
  private readonly queue = new Queue();
  private readonly listeners = new Set<(notice: ViewChange) => void>();
  private readonly unsubscribe: () => void;
  private folded: ReadonlySet<string>;
  private single?: { id: string; clock: boolean; references: Set<string>; twins: { databaseId: string; propertyId: string }[] };
  private readonly options: ViewOptions;
  private pending = notice();
  private state?: ViewState;
  private closed = false;
  private catalogPaused = false;
  private work: ViewWork = { evaluatedRows: 0, filterRows: 0, windowRows: 0 };

  constructor(
    private readonly replica: Replica,
    readonly selection: DatabaseSelection,
    options: ViewOptions,
    private readonly clock: () => number,
    private readonly account: string,
    private readonly canRead: () => boolean,
    private readonly supportsViewCommands: () => boolean,
    private readonly supportsRowPlace: () => boolean = () => false,
  ) {
    this.key = selectionKey(selection);
    if (options.rowPageId && !selection.rowId && !selection.owner) {
      this.individualKey = selectionKey({ databaseId: selection.databaseId, rowId: options.rowPageId });
    }
    this.folded = new Set(options.folded);
    this.options = { ...options };
    this.unsubscribe = replica.subscribe((commit) => this.committed(commit));
  }

  subscribe(listener: (notice: ViewChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    this.closed = true;
    this.unsubscribe();
    this.listeners.clear();
    this.state = undefined;
    this.single = undefined;
  }

  /** Clock changes are explicit so a view and all its windows share one instant. */
  clockChanged(): void {
    const state = this.state;
    if (!state) {
      if (this.single?.clock) this.publish([this.single.id], false);
      return;
    }
    if (hasDateFilter(state.view)) this.publish(null, true);
    else if (state.clockRows.size) this.publish([...state.clockRows], this.layoutUsesComputed(state));
  }

  setFolded(folded: ReadonlySet<string>) {
    if (this.folded === folded) return;
    this.folded = folded;
    this.state?.layout.invalidateFolds();
    this.publish(null, true);
  }

  /** Shows more of the rows of this same database as groups of a board. False when the server has to be asked for them. */
  showMoreGroups(axis: GroupAxis): boolean {
    const more = !!this.state?.layout.showMore(axis, this.state.context.schema.properties);
    if (more) this.publish(null, true);
    return more;
  }

  /** The most recent read's work counts, for diagnostics and regression tests. */
  get lastWork(): ViewWork {
    return { ...this.work };
  }

  private publish(rows: string[] | null, layout: boolean, unavailable = false) {
    for (const listener of this.listeners) listener(unavailable ? { rows, layout, unavailable: true } : { rows, layout });
  }

  private layoutUsesComputed(state: ViewState): boolean {
    return state.context.schema.properties.some(
      (prop) => state.columns.has(prop.id) && ["formula", "rollup", "unique_id", "last_edited_time", "last_edited_by"].includes(prop.type),
    );
  }

  private fieldsAffectLayout(state: ViewState, fields: string[]) {
    return fields.some(
      (field) =>
        state.layoutInputs.has(field) ||
        (field === "$title" && state.context.schema.properties.some((prop) => prop.type === "title" && state.layoutInputs.has(prop.id))),
    );
  }

  private matchesSelection(key: string | undefined, encode: (key: string) => string) {
    return key === encode(this.key) || (this.individualKey !== undefined && key === encode(this.individualKey));
  }

  private committed({ changes }: Commit): void {
    let touched = false;
    let layout = false;
    let unknownRows = false;
    let unavailable = false;
    const eventRows = new Set<string>();
    const pending = this.pending;
    const state = this.state;
    const { rowPageId } = this.options;
    for (const { table, key } of changes) {
      if (
        rowPageId &&
        (((table === "database_row_properties" || table === sectionFoldsTable || table === lastTabTable) && (!key || key === this.selection.databaseId)) ||
          (table === "sync_frames" && (!key || key === "page:" + rowPageId || key === "page:" + this.selection.databaseId)))
      ) {
        touched = true;
        eventRows.add(rowPageId);
      }
      if (table === "sync_catalog" && (key === "reset" || this.catalogPaused)) {
        this.catalogPaused = key === "reset";
        unavailable ||= this.catalogPaused;
        pending.reset = touched = true;
      } else if (table === "sync_recovery" || (table === "database_selections" && this.matchesSelection(key, unavailableSelectionKey))) {
        unavailable = true;
        pending.reset = touched = true;
      } else if (table === "database_selections" && this.matchesSelection(key, layoutSelectionKey)) {
        pending.reset = touched = true;
      } else if (table === "database_selections" && (!key || key === this.key || key === this.individualKey)) {
        touched = true;
        // A sibling-only delta can still establish which copy of this row is current.
        if (rowPageId) eventRows.add(rowPageId);
      } else if (table === framesTable) {
        if (!key) {
          unavailable = true;
          pending.reset = touched = true;
          continue;
        }
        const [scope, keys, structural, fields] = JSON.parse(key) as [string, string[], boolean?, Record<string, string[]>?];
        if (rowPageId && scope === this.individualKey) {
          touched = true;
          eventRows.add(rowPageId);
        }
        if (scope === this.key) {
          touched = true;
          layout ||= !!structural;
          if (!keys.length) pending.reset = true;
        }
        const [source, rowScope, ownerPage] = JSON.parse(scope) as [string, string | null, string | null];
        for (const item of keys) {
          // The columns and the arrangement of row pages, one each per database, have a plain key.
          const [kind, id, target] = item.startsWith("[") ? (JSON.parse(item) as [string, string, string?]) : [item];
          if (scope === this.key) {
            if (kind === "view") pending.viewList = true;
            else if (kind !== "row" && kind !== "relatedRow") pending.reset = true;
          }
          if (
            this.single &&
            ((kind === "row" && this.single.references.has(relationRef(source, id!))) ||
              (scope === this.key && kind === "relatedRow" && this.single.references.has(relationRef(id!, target!))))
          ) {
            touched = true;
            eventRows.add(this.single.id);
          }
          if (kind === "row" && id) {
            if (scope === this.key) {
              pending.rows.add(id);
              eventRows.add(id);
              layout ||= Boolean(state && (!fields?.[id] || this.fieldsAffectLayout(state, fields[id])));
            }
            if (!rowScope && !ownerPage) {
              for (const reader of state?.references.get(relationRef(source, id)) ?? []) {
                touched = true;
                pending.rows.add(reader);
                eventRows.add(reader);
                layout ||= Boolean(state?.columns.size);
              }
            }
          }
          if (scope === this.key && kind === "relatedRow" && id && target) {
            pending.related.add(item);
            for (const reader of state?.references.get(relationRef(id, target)) ?? []) {
              pending.rows.add(reader);
              eventRows.add(reader);
              layout ||= Boolean(state?.columns.size);
            }
          }
        }
      } else if (table === membershipTable && (!key || key === this.key)) {
        // A saved-view list from the server (archive issue 246) can reorder or refill the view.
        pending.membership = touched = true;
        layout = true;
      } else if (table === relatedGroupsTable && (!key || key === this.key)) {
        // The server named the columns of a board, those without a card too.
        pending.groups = touched = true;
        layout = true;
      } else if (table === directoryTable && (!key || key === (this.selection.rowId ?? this.selection.databaseId))) {
        // The kept person list names people chosen here before the server does (see readEvaluationContext).
        pending.reset = touched = true;
      } else if (table === pendingAccessChange) {
        // An unsent edit was locked, and shows no longer, or it was released.
        pending.reset = touched = true;
      } else if (table === "sync_frames" && this.supportsViewCommands() && (!key || key === "page:" + this.selection.databaseId || key === "page:" + this.selection.owner?.pageId)) {
        // Catalog changes can lock a page before the next database projection.
        touched = true;
      } else if (table === "sync_outbox" && key === JSON.stringify(["database-view", this.key])) {
        pending.viewList = touched = true;
      } else if (table === "sync_outbox" && key === JSON.stringify(["database-schema", this.selection.databaseId])) {
        pending.reset = touched = true;
      } else if (table === "sync_outbox" && key?.startsWith('["database-row",')) {
        // Of a change of many rows: all of them.
        const [, database, named, fields] = JSON.parse(key) as [string, string, string | string[], string[] | null];
        for (const row of [named].flat()) {
          if (database === this.selection.databaseId && (!this.selection.rowId || row === this.selection.rowId)) {
            pending.overlays = touched = true;
            eventRows.add(row);
            layout ||=
              !fields ||
              Boolean(
                state &&
                (this.fieldsAffectLayout(state, fields) ||
                  state.context.schema.properties.some(
                    (prop) => state.layoutInputs.has(prop.id) && (prop.type === "last_edited_time" || prop.type === "last_edited_by"),
                  )),
              );
          }
          if (
            this.single?.references.has(relationRef(database, row)) ||
            // A row that was just linked with this one, or made with a link to it.
            this.single?.twins.some((twin) => twin.databaseId === database && (!fields || fields.includes(twin.propertyId)))
          ) {
            touched = true;
            eventRows.add(this.single.id);
          }
          for (const id of state?.references.get(relationRef(database, row)) ?? []) {
            touched = true;
            pending.rows.add(id);
            eventRows.add(id);
            layout ||= Boolean(state?.columns.size);
          }
        }
        if (
          state?.context.schema.properties.some(
            (prop) =>
              prop.type === "relation" &&
              prop.config.databaseId === database &&
              prop.config.twinPropertyId &&
              (!fields || fields.includes(prop.config.twinPropertyId)),
          )
        ) {
          pending.overlays = touched = unknownRows = true;
          layout ||= Boolean(state.columns.size);
        }
      }
    }
    if (touched) this.publish(pending.reset || pending.viewList || pending.membership || pending.groups || unknownRows ? null : [...eventRows], pending.reset || layout, unavailable);
  }

  async editorOptions() {
    const window = await this.read(0, 0);
    if (!window?.info.canConfigureViews) return;
    const active = this.state;
    if (!active || this.closed || !this.supportsViewCommands()) return;
    const { properties } = active.context.schema;
    const rows = active.manual.flatMap((id) => {
      const fact = active.facts.get(id);
      return fact ? [{ ...fact.row, values: { ...fact.row.values, ...fact.derived } }] : [];
    });
    const kind = { rows };
    const { related } = active.context;
    const { key, account } = this;
    const names = await this.replica.readSnapshot((tx) => readFilterNames(tx, key, properties, related, account));
    if (!names || this.closed || !this.canRead()) return;
    return {
      people: active.context.people,
      related: { ...related, ...active.offerRows, ...names.named },
      offers: { rows, me: account, page: this.selection.owner?.pageId },
      hiddenRows: names.hidden,
      pageTypes: [...new Set(rows.map(({ pageType }) => pageType ?? "document"))],
      filterKinds: Object.fromEntries(properties.map((prop) => [prop.id, filterKind(prop, kind)])),
      calculationTypes: Object.fromEntries(properties.map((prop) => {
        if (prop.type === "formula") return [prop.id, formulaCalcInput(rows.map((row) => row.values[prop.id] ?? null)).type];
        if (prop.type === "rollup") return [prop.id, rollupCalcInput(rows.map((row) => row.values[prop.id] ?? null), active.rollupTargets[prop.id] ?? null).type];
        return [prop.id, prop.type];
      })),
    };
  }

  read(offset = 0, limit = 100, group?: string): Promise<ViewWindow | undefined> {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0 || limit > MAX_WINDOW) {
      return Promise.reject(new RangeError("Invalid database window."));
    }
    return this.readResult(offset, limit, group, undefined, (window) => window);
  }

  readRow(id: string): Promise<ViewRow | undefined> {
    return this.readResult(0, 1, undefined, { id }, (window) => window?.rows[0]);
  }

  readRowWindow(id: string): Promise<ViewWindow | undefined> {
    return this.readResult(0, 1, undefined, { id, allowCold: true }, (window) => window);
  }

  observeRowTitle(id: string, receive: (title: RowTitle) => void): () => void {
    let revision = 0;
    let current = true;
    const load = (invalidate = false) => {
      const reading = ++revision;
      if (invalidate) receive(undefined);
      void this.readRowTitle(id).then(
        (title) => { if (current && !this.closed && reading === revision) receive(this.canRead() ? title : undefined); },
        () => { if (current && !this.closed && reading === revision) receive(undefined); },
      );
    };
    const stop = this.subscribe(({ rows, layout, unavailable }) => {
      this.pending = notice();
      if (unavailable || !rows || rows.includes(id)) load(unavailable || layout);
    });
    const stopCatalog = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table === "sync_catalog")) {
        load(changes.some(({ table, key }) => table === "sync_catalog" && key === "reset"));
      }
    });
    load();
    return () => {
      current = false;
      stop();
      stopCatalog();
    };
  }

  private readRowTitle(id: string): Promise<RowTitle> {
    if (!this.canRead() || this.replica.restoredFromBackup) return Promise.resolve(undefined);
    const { key, individualKey, selection, account } = this;
    return this.replica.readSnapshot(function* (tx) {
      const { projection } = yield* rowProjection(tx, key, individualKey, id);
      if (!projection) {
        const registered = yield* projectionState(tx, key);
        const individual = individualKey ? yield* projectionState(tx, individualKey) : undefined;
        if (individual?.environment || individual?.fence) return;
        const catalog = yield* readCatalogState(tx);
        if (registered?.environment || registered?.fence || !catalog || catalog.reset || (yield* recoveryLocked(tx))) return;
        return null;
      }
      const frames = yield* frameBodies(tx, projection.key, ["schema", frameKey("row", id)]);
      const schema = frames.find((frame) => frame.type === "schema");
      if (!schema) return;
      const row = frames.find((frame) => frame.type === "row");
      const [overlay] = yield* rowCommands(tx, selection.databaseId, projection, [id]);
      return overlayRow(schema.properties, row, overlay?.entries ?? [], account)?.row.title;
    });
  }

  async indexOf(id: string, group?: string): Promise<number> {
    return (await this.readResult(0, 0, group, undefined, (window) => (window ? this.state?.layout.indexOf(id, group) : undefined))) ?? -1;
  }

  /** Where a step takes a row among those of its group or, in a tree, under its parent, as they are shown now. */
  stepOf(id: string, step: OrderStep, group?: string): Promise<{ place: RowPlace; index: number; count: number } | undefined> {
    return this.readResult(0, 0, group, undefined, (window) => {
      const { state } = this;
      if (!window?.info.canReorder || !state) return;
      const { properties } = state.context.schema;
      const among = state.layout.among(state.layout.shown!, state.facts, properties, id, group);
      const to = placeAfterStep(among, id, step);
      return to && { ...to, count: among.length };
    });
  }

  /**
   * The rows that can be selected to be changed together, where the view shows them and in that order. One with several values can
   * be in several groups. Without those that are only shown for their sub-items, and those that this person can't change.
   */
  selectable(): Promise<(Spot & { row: DatabaseRow })[]> {
    return this.readResult(0, 0, undefined, undefined, (window) => {
      const { state } = this;
      const shown = window && state?.layout.shown;
      if (!state || !shown) return [];
      const { layout, facts, context } = state;
      const lanes = state.view?.type === "board" && shown.subGroups.length ? shown.subGroups : undefined;
      const groups = lanes ? lanes.flatMap((lane) => shown.groups.map(({ key }) => boardCellKey(lane.key, key))) : shown.groups.map(({ key }) => key);
      return (groups.length ? groups : [undefined]).flatMap((group) =>
        layout.window(shown, 0, Infinity, group).flatMap(({ id, context: above }) => {
          const row = facts.get(id)?.row;
          return row && !above && mayChangeRow(context.schema, row) ? [{ id, row, ...(group !== undefined && { group }) }] : [];
        }),
      );
    });
  }

  private readResult<T>(offset: number, limit: number, group: string | undefined, row: RowLookup | undefined, result: (window?: ViewWindow) => T): Promise<T> {
    return this.queue.add(async () => {
      if (this.closed || !this.canRead() || this.replica.restoredFromBackup) return result();
      const pending = this.pending;
      this.pending = notice();
      this.work = { evaluatedRows: 0, filterRows: 0, windowRows: 0 };
      try {
        return await this.replica.readSnapshot(
          function* (this: DatabaseView, tx: ReadTransaction) {
            const window = yield* this.readWindow(tx, pending, offset, limit, group, row);
            if (row && row.id === this.options.rowPageId && window?.rows.length) {
              const { databaseId } = this.selection;
              window.rowProperties = yield* readRowProperties(tx, window.info.schema, row.id, window.rows[0]);
              // The document of this very row: somebody with a part of the database has another one for each.
              const document = (yield* readPresentation(tx, { databaseId, rowId: row.id }))?.document ?? null;
              window.arrangement = { document, folds: yield* readFolds(tx, databaseId), lastTab: yield* readLastTab(tx, databaseId) };
            }
            return result(window);
          }.bind(this),
        );
      } catch (error) {
        this.state = undefined;
        throw error;
      }
    });
  }

  private selectedView(views: readonly DatabaseViewInfo[]) {
    const { viewId, section } = this.options;
    // The plain table that somebody with a part of the database gets in the view's place has no id.
    const made = section?.view && (!section.view.id || section.view.id === viewId) ? section.view : undefined;
    const selected = viewId && (views.find((item) => item.id === viewId) ?? made);
    return selected || (!this.options.viewId || this.options.fallbackToFirst ? (views[0] ?? null) : undefined);
  }

  private *readWindow(tx: ReadTransaction, changes: Notice, offset: number, limit: number, group?: string, lookup?: RowLookup): Task<ViewWindow | undefined> {
    const page =
      lookup?.allowCold && lookup.id === this.options.rowPageId && this.individualKey
        ? yield* rowProjection(tx, this.key, this.individualKey, lookup.id)
        : undefined;
    const projection = page ? page.projection : yield* readableProjection(tx, this.key);
    if (!projection || this.closed || !this.canRead()) {
      this.state = undefined;
      return;
    }
    const environment = projection.environment!;
    const at = this.clock();
    if (!Number.isFinite(at)) throw new RangeError("Invalid database clock.");
    let state = this.state;
    if (lookup?.allowCold && (page || !state)) {
      const window = yield* this.readSingle(tx, projection, lookup.id, at);
      if (window && page) {
        window.rowOrigin = {
          individual: projection.key === this.individualKey,
          databaseCached: page.databaseCached ?? true,
          databaseHasRow: page.databaseHasRow ?? !!window.rows.length,
        };
      }
      return window;
    }
    const rowId = lookup?.id;
    const contextChanged =
      state &&
      (state.environment?.locale !== environment.locale ||
        state.environment?.timeZone !== environment.timeZone ||
        state.environment?.evaluatorRevision !== environment.evaluatorRevision ||
        !sameCell(state.environment?.staleDependencies, environment.staleDependencies));
    let reset = !state || changes.reset || contextChanged || state.environment?.watermark.incarnation !== environment.watermark.incarnation;
    let refreshedViews: DatabaseViewInfo[] | undefined;
    if (state && !reset && changes.viewList) {
      const { schema } = state.context;
      const saved = yield* storedViews(tx, this.key);
      refreshedViews = projectViews(saved, canProjectViewEdits(this.selection, schema) ? yield* viewEntries(tx, projection) : [], schema.linked?.inherited === true);
      const view = this.selectedView(refreshedViews);
      if (view !== undefined && sameViewLayout(state.view, view)) {
        state.view = view;
        state.context.views = refreshedViews;
      } else {
        reset = true;
      }
    }
    if (reset) {
      const context = yield* readEvaluationContext(tx, this.key);
      if (!context) return;
      context.schema = (yield* shownSchema(tx, this.selection.databaseId, projection, context.schema)).schema;
      if (refreshedViews) context.views = refreshedViews;
      else if (canProjectViewEdits(this.selection, context.schema)) {
        context.views = projectViews(context.views, yield* viewEntries(tx, projection), context.schema.linked?.inherited === true);
      }
      const view = this.selectedView(context.views);
      if (view === undefined) {
        this.state = undefined;
        return;
      }
      const links = new Map((yield* rowLinks(tx, this.key)).map(({ id, after }) => [id, after]));
      const columns = viewColumns(view, context.schema.properties, this.selection.databaseId);
      if (this.options.section?.within) columns.add(this.options.section.within);
      state = {
        context,
        view,
        layout: new ViewLayout(view, this.selection.databaseId),
        facts: new Map(),
        references: new Map(),
        clockRows: new Set(),
        partialRows: new Set(),
        manual: [],
        position: new Map(),
        compactRows: [],
        links,
        columns,
        layoutInputs: layoutInputs(columns, context.schema.properties),
        overlay: new Map(),
        reciprocal: new Map(),
        rollupTargets: {},
        environment,
        at,
      };
      this.state = state;
    }
    const active = state!;
    const { context } = active;
    let rebuild = Boolean(reset);
    if (reset || changes.overlays) {
      const current = new Map(
        (yield* rowCommands(tx, this.selection.databaseId, projection, this.selection.rowId ? [this.selection.rowId] : undefined)).map((overlay) => [
          overlay.target,
          overlay,
        ]),
      );
      for (const id of new Set([...current.keys(), ...active.overlay.keys()])) {
        if (!sameCell(current.get(id), active.overlay.get(id))) changes.rows.add(id);
      }
      rebuild ||= !sameCell(orderKey(orderEdits(current)), orderKey(orderEdits(active.overlay)));
      active.overlay = current;
    }
    if (reset || changes.overlays || changes.rows.size) {
      const twins = yield* reciprocalEdits(tx, projection, context.schema.properties, this.account);
      for (const id of new Set([...twins.keys(), ...active.reciprocal.keys()])) {
        if (!sameCell(twins.get(id), active.reciprocal.get(id))) changes.rows.add(id);
      }
      active.reciprocal = twins;
    }
    if (changes.related.size && !reset) {
      const relatedFrames = yield* frameBodies(tx, this.key, [...changes.related]);
      for (const item of changes.related) {
        const [, , id] = JSON.parse(item) as [string, string, string];
        delete context.related[id];
      }
      for (const frame of relatedFrames) if (frame.type === "relatedRow") context.related[frame.raw.id] = relatedLabel(frame);
      rebuild = true;
    }
    if (!reset && changes.rows.size) {
      const ids = [...changes.rows].map((id) => frameKey("row", id));
      const links = yield* tx.all<{ id: string; after: string | null }>(
        "SELECT subject AS id, predecessor AS after FROM database_frames WHERE selection = ? AND key IN (SELECT value FROM json_each(?))",
        [this.key, JSON.stringify(ids)],
      );
      const next = new Map(links.map(({ id, after }) => [id, after]));
      for (const id of changes.rows) {
        if (active.links.get(id) === next.get(id)) continue;
        if (next.has(id)) active.links.set(id, next.get(id)!);
        else active.links.delete(id);
        rebuild = true;
      }
    }
    if (rebuild) {
      active.manual = withOrderEdits(manualRowIds([...active.links].map(([id, after]) => ({ id, after }))), orderEdits(active.overlay));
      active.position = new Map(active.manual.map((id, i) => [id, i]));
      active.compactRows = active.manual.map((id) => active.facts.get(id)?.row) as DatabaseRow[];
    }
    if ((reset || changes.related.size) && context.schema.properties.some(hasConditions)) {
      active.offerRows = yield* readOfferRows(tx, projection, this.selection.databaseId, context.schema.properties, context.related, this.account);
    }
    if (active.at !== at) {
      for (const id of active.clockRows) changes.rows.add(id);
      rebuild ||= hasDateFilter(active.view);
    }
    if (reset || changes.membership) {
      const [list] = active.view ? yield* readMemberships(tx, this.key, active.view.id) : [];
      // A list computed from other filters or sorts (a view edit not yet on the server) does not apply, nor one for no page.
      const applies = list && active.view && list.basis === membershipBasis(active.view) && !(this.options.section && namesThisPage(active.view));
      active.membership = applies ? list : undefined;
    }
    if (rebuild || reset || changes.membership) {
      const list = active.membership?.state === "listed" ? active.membership : undefined;
      active.layout.serve(list && { rows: list.rows, created: active.manual.filter((id) => !active.links.has(id)) });
    }
    if ((reset || changes.groups) && active.view?.type === "board") active.layout.relate(yield* readRelatedGroups(tx, this.key));
    const affected = reset ? active.manual : [...changes.rows];
    const dirty = new Set<string>();
    for (let i = 0; i < affected.length; i += pageSize) {
      const ids = affected.slice(i, i + pageSize);
      const result = yield* evaluateRows(tx, projection, this.selection, context, ids, active.overlay, active.reciprocal, at, this.account);
      this.work.evaluatedRows += ids.length;
      Object.assign(context.related, result.labels);
      Object.assign(active.rollupTargets, result.rollupTargets);
      const next = new Map(result.rows.map((row) => [row.frame.row.id, row]));
      for (const id of ids) {
        const previous = active.facts.get(id);
        for (const ref of previous?.references ?? []) {
          const readers = active.references.get(ref)!;
          readers.delete(id);
          if (!readers.size) active.references.delete(ref);
        }
        const evaluated = next.get(id);
        const fact = evaluated && factOf(evaluated, active.columns, context.schema.properties);
        if (changedFact(previous, fact) || evaluated?.labelsChanged) dirty.add(id);
        if (!fact) {
          active.facts.delete(id);
          active.clockRows.delete(id);
          active.partialRows.delete(id);
          continue;
        }
        active.facts.set(id, fact);
        const index = active.position.get(id);
        if (index !== undefined) active.compactRows[index] = fact.row;
        if (fact.clock) active.clockRows.add(id);
        else active.clockRows.delete(id);
        if (fact.partial.size) active.partialRows.add(id);
        else active.partialRows.delete(id);
        for (const ref of fact.references) {
          let readers = active.references.get(ref);
          if (!readers) active.references.set(ref, (readers = new Set()));
          readers.add(id);
        }
      }
    }
    active.environment = environment;
    active.at = at;
    const ctx: ViewContext = {
      properties: context.schema.properties,
      rows: active.compactRows,
      people: context.people,
      related: context.related,
      rollupTargets: active.rollupTargets,
      me: this.account,
      page: this.options.section?.page ?? this.selection.owner?.pageId,
      within: this.options.section?.within,
      locale: environment.locale,
      timeZone: environment.timeZone,
      weekStartsOn: this.options.weekStartsOn,
    };
    this.work.filterRows = active.layout.update(ctx, active.manual, active.facts, dirty, at, rebuild);
    const layout = active.layout.materialize(ctx, active.facts, this.folded);
    const slots = rowId === undefined ? active.layout.window(layout, offset, limit, group) : active.facts.has(rowId) ? [active.layout.slotFor(rowId)] : [];
    const raw = new Map(
      (yield* frameBodies(
        tx,
        this.key,
        slots.map(({ id }) => frameKey("row", id)),
      )).flatMap((f) => (f.type === "row" ? [[f.row.id, f] as const] : [])),
    );
    this.work.windowRows = slots.length;
    const blockersOf = yield* this.blockers(tx, active, slots.map(({ id }) => id));
    const canReorder = ordersRows(context.schema) && !this.selection.rowId && this.supportsRowPlace();
    const placeOf = canReorder && !lookup ? active.layout.placesOf(layout, active.facts, ctx.properties, group) : undefined;
    const rows = slots.map(({ id, depth, childCount, context: ancestor }, index): ViewRow => {
      const frame = overlayRow(ctx.properties, raw.get(id), active.overlay.get(id)?.entries ?? [], this.account)!;
      const current = active.facts.get(id)!;
      return { row: { ...madeHere(context.schema, raw.get(id), frame.row), values: { ...frame.row.values, ...current.derived } }, marks: current.marks, depth, childCount, context: ancestor, ...(blockersOf.has(id) && { blockers: blockersOf.get(id) }), ...(placeOf && { position: placeOf(id, offset + index) }) };
    });
    const projects = this.selection.rowId ? undefined : yield* readProjects(tx, context.schema);
    const locks = this.supportsViewCommands() ? yield* viewLocks(tx, this.selection) : undefined;
    const related: Record<string, RelatedRow> = Object.create(null);
    const people: Record<string, string> = Object.create(null);
    const windowRefs = new Set(rows.flatMap(({ row }) => active.facts.get(row.id)!.references));
    for (const ref of windowRefs) {
      const [, id] = JSON.parse(ref) as [string, string];
      if (context.related[id]) related[id] = context.related[id];
    }
    for (const { row } of rows) {
      for (const prop of ctx.properties) {
        const values = row.values[prop.id];
        if ((prop.type === "person" || prop.type === "created_by" || prop.type === "last_edited_by") && Array.isArray(values)) {
          for (const id of values) if (typeof id === "string" && context.people[id]) people[id] = context.people[id];
        }
      }
    }
    return {
      info: {
        schema: context.schema,
        ...(this.options.section && { shownAt: { page: this.options.section.page, within: this.options.section.within } }),
        view: active.view,
        views: context.views,
        ordering: active.layout.serverOrdered ? "server" : active.layout.disabled ? "disabled" : "local",
        ...(active.layout.disabled && !active.layout.serverOrdered && active.membership?.state === "too_large" ? { orderingLimit: "too_large" as const } : {}),
        evaluatedAt: active.at,
        serverEvaluatedAt: environment.evaluatedAt,
        canCreate: mayMakeRows(making(context.schema)) && !this.selection.rowId,
        ...(projects && { projects }),
        canEditCells: editsSomeRows(context.schema),
        canConfigureViews: locks && canConfigureViews(this.selection, context.schema, locks.sourceLocked, locks.hostLocked),
        canReorder,
        count: layout.count,
        groups: layout.groups,
        subGroups: layout.subGroups,
        ...(layout.relatedGroups && { relatedGroups: layout.relatedGroups }),
        ...(layout.leftOut && { leftOut: layout.leftOut }),
        cells: layout.cells,
        summaries: layout.summaries,
        groupSummaries: layout.groupSummaries,
        rollupTargets: { ...ctx.rollupTargets },
        timeZone: ctx.timeZone,
        ...(active.offerRows && { offerNames: { related: active.offerRows, people: offerPeople(ctx.properties, context.people) } }),
        partial: Boolean(active.partialRows.size || environment.staleDependencies.length),
      },
      rows,
      people,
      related,
    };
  }

  /** What these rows wait for, as `openBlockers` has it, from all the rows of the database that are on this iPad. */
  private *blockers(tx: ReadTransaction, { context, facts, overlay }: ViewState, ids: readonly string[]): Task<Map<string, RowBlockers>> {
    const { properties } = context.schema;
    const blockedBy = dependencyProps(properties)?.blockedBy.id;
    const open = new Map<string, string[]>();
    if (blockedBy) {
      for (const id of ids) {
        const named = facts.get(id)?.derived[blockedBy];
        const waiting = Array.isArray(named) ? (named as string[]).filter((blocker) => blocker !== id && facts.get(blocker)?.holdsUp) : [];
        if (waiting.length) open.set(id, waiting);
      }
    }
    if (!open.size) return new Map();
    const wanted = [...new Set([...open.values()].flatMap((waiting) => waiting.slice(0, namedBlockers)))];
    const frames = yield* frameBodies(tx, this.key, wanted.map((id) => frameKey("row", id)));
    const raw = new Map(frames.flatMap((frame) => (frame.type === "row" ? [[frame.row.id, frame] as const] : [])));
    const named = new Map(
      wanted.flatMap((id) => {
        const row = overlayRow(properties, raw.get(id), overlay.get(id)?.entries ?? [], this.account)?.row;
        if (!row) return [];
        const { title, key } = linkedRowOf(properties, row);
        return [[id, { title, ...(key && { key }) }] as const];
      }),
    );
    return new Map([...open].map(([id, waiting]) => [id, { count: waiting.length, named: waiting.slice(0, namedBlockers).flatMap((blocker) => named.get(blocker) ?? []) }]));
  }

  private *readSingle(tx: ReadTransaction, projection: ProjectionState, id: string, at: number): Task<ViewWindow | undefined> {
    const selection = projection.key === this.key ? this.selection : selectionFromKey(projection.key);
    if (selection.rowId && selection.rowId !== id) return;
    const context = yield* readEvaluationContext(tx, projection.key, false);
    if (!context) return;
    context.schema = (yield* shownSchema(tx, selection.databaseId, projection, context.schema)).schema;
    const overlays = new Map((yield* rowCommands(tx, selection.databaseId, projection, [id])).map((overlay) => [overlay.target, overlay]));
    const reciprocal = yield* reciprocalEdits(tx, projection, context.schema.properties, this.account);
    const result = yield* evaluateRows(tx, projection, selection, context, [id], overlays, reciprocal, at, this.account);
    const found = result.rows[0];
    this.work.evaluatedRows = result.rows.length;
    this.work.windowRows = result.rows.length;
    const { properties } = context.schema;
    this.single = found && {
      id,
      clock: found.clock,
      references: new Set(found.references),
      twins: properties.flatMap(({ type, config }) =>
        type === "relation" && config.databaseId && config.twinPropertyId ? [{ databaseId: config.databaseId, propertyId: config.twinPropertyId }] : [],
      ),
    };
    const { account } = this;
    const links =
      found &&
      (yield* readLinkGroups(
        tx,
        { projection, selection, properties, account },
        found.frame.row,
        function* () {
          const all = (yield* rowCommands(tx, selection.databaseId, projection)).map((overlay) => [overlay.target, overlay] as const);
          return withOrderEdits(manualRowIds(yield* rowLinks(tx, projection.key)), orderEdits(new Map(all)));
        },
      ));
    const projects = selection.rowId ? undefined : yield* readProjects(tx, context.schema);
    return {
      info: {
        schema: context.schema,
        view: null,
        views: context.views,
        ordering: "local",
        evaluatedAt: at,
        serverEvaluatedAt: projection.environment!.evaluatedAt,
        canCreate: mayMakeRows(making(context.schema)) && !selection.rowId,
        ...(projects && { projects }),
        canEditCells: found ? mayChangeRow(context.schema, found.frame.row) : editsSomeRows(context.schema),
        canReorder: false,
        count: result.rows.length,
        groups: [],
        subGroups: [],
        summaries: {},
        rollupTargets: result.rollupTargets,
        timeZone: projection.environment!.timeZone,
        partial: !!found && Object.keys(found.marks).length > 0,
      },
      rows: found ? [{ row: found.frame.row, marks: found.marks, depth: 0, childCount: 0, context: false }] : [],
      people: context.people,
      related: result.labels,
      ...(links && { links }),
    };
  }
}

function factOf({ frame, marks, references, clock }: Evaluated, columns: ReadonlySet<string>, properties: DatabaseProperty[]): RowFact {
  const values: DatabaseRow["values"] = {};
  const derived: DatabaseRow["values"] = {};
  for (const prop of properties) {
    const value = frame.row.values[prop.id] ?? null;
    if (columns.has(prop.id)) values[prop.id] = value;
    if (prop.type === "formula" || prop.type === "rollup" || prop.type === "relation" || marks[prop.id]) derived[prop.id] = value;
  }
  return { row: { ...frame.row, values }, derived, marks, partial: new Set(Object.keys(marks)), references, clock, holdsUp: holdsUp(properties, frame.row) };
}
