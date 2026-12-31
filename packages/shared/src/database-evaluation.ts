import { computeCalc, formulaCalcInput, type CalcFunction } from "./calculations.js";
import type { CellValue, DatabaseProperty, RollupValue } from "./databases.js";
import {
  FormulaError,
  FormulaLimitError,
  isLimitError,
  UnknownFormulaFunction,
  formulaOperations,
  formulaReferences,
  parseFormula,
  walkFormula,
  type FPage,
  type FValue,
  type FormulaFunctionRegistry,
  type FormulaNode,
  type FormulaOperations,
  type FormulaResult,
} from "./formula.js";
import type { TakenWork } from "./formula-work.js";
import { tIn, type Locale } from "./i18n/index.js";
import { rowKeyText, type RowKeys } from "./row-keys.js";

/** Bump when a change can alter previously computed values or their meaning. */
export const DATABASE_EVALUATOR_REVISION = 6;

export type EvaluationInput<T> = { kind: "available"; value: T } | { kind: "empty" } | { kind: "redacted" } | { kind: "unavailable" };

export interface EvaluationRow {
  id: string;
  title: string;
  /** Missing keys and null are empty unless the adapter sets their cell access explicitly. */
  values: Readonly<Record<string, CellValue>>;
  cellAccess?: Readonly<Record<string, "redacted" | "unavailable">>;
  /** What formulas and rollups read of an ID column, where it has a key. */
  keys?: Readonly<RowKeys>;
}

export interface EvaluationRelatedRow {
  label: string;
  raw: EvaluationInput<EvaluationRow>;
}

export interface EvaluationRelatedDatabase {
  properties: readonly DatabaseProperty[];
  /** A projection may omit fields that a later local edit could start using. */
  completeProperties?: boolean;
  row(id: string): EvaluationInput<EvaluationRelatedRow>;
}

export interface EvaluationEnvironment {
  locale: Locale;
  timeZone: string;
  now: () => number;
  personName: (id: string) => string;
  functions: FormulaFunctionRegistry;
}

export interface DatabaseEvaluationInput<Row extends EvaluationRow = EvaluationRow> extends EvaluationEnvironment {
  databaseId: string;
  properties: readonly DatabaseProperty[];
  rows: readonly Row[];
  relatedDatabase: (id: string) => EvaluationInput<EvaluationRelatedDatabase>;
  /** A windowed adapter can supply labels visible elsewhere in the same projection. */
  visibleRelationLabel?: (id: string) => EvaluationInput<string>;
  cells?: ComputedCells;
  /** The same for the formulas of a related database. */
  relatedCells?: (databaseId: string) => ComputedCells | undefined;
}

/** Keep this revision stable for the listed row edits. Bump it to invalidate related schema, access or
 * data changes outside the edit list, or changed people or functions behind an unchanged callback. */
export interface IncrementalDatabaseEvaluationInput extends DatabaseEvaluationInput {
  contextRevision: number | string;
}

/** A formula cell of a row, as computed. */
export interface ComputedCell {
  value: FormulaResult | null;
  issue?: EvaluationIncomplete;
}

/** Lets a caller keep computed cells, and stop between two of them by throwing. */
export interface ComputedCells {
  /** The cell if it was computed before with the same values. */
  known(row: EvaluationRow, propertyId: string): ComputedCell | undefined;
  /**
   * A cell that wasn't known, with the units it took (formula-work.ts), those of other columns it reads left out, and
   * the days it looked up.
   */
  keep(row: EvaluationRow, propertyId: string, cell: ComputedCell, units: number, days?: TakenWork["days"]): void;
}

export type EvaluationIncomplete = { kind: "unavailable" } | { kind: "unknown-function"; name: string };

export interface EvaluationRowResult {
  values: Record<string, FormulaResult | RollupValue | null>;
  incomplete?: Record<string, EvaluationIncomplete>;
  /** Rollups that passed over a cell which a limit kept from having a value: formulas can't go by them. */
  limited?: Record<string, true>;
}

export interface DatabaseEvaluationResult {
  rows: ReadonlyMap<string, EvaluationRowResult>;
  rollupTargets: Record<string, DatabaseProperty | null>;
}

export interface EvaluationChange {
  databaseId: string;
  rowId: string;
  /** Omit for a changed label, access, row insertion/removal or a replacement of the whole row. */
  propertyId?: string;
}

type ReadCell = (databaseId: string, rowId?: string, propertyId?: string) => void;

interface Runtime {
  operations: FormulaOperations;
  translate: (key: Parameters<typeof tIn>[1], params?: Record<string, string | number>) => string;
  parse: (expression: string) => FormulaNode;
  functions: FormulaFunctionRegistry;
  now: () => number;
  personName: (id: string) => string;
  /** The dates of cells as formulas use them: one that goes through a list for each item reads them again and again. */
  dates: WeakMap<object, ReturnType<FormulaOperations["makeDate"]>>;
}

function runtime(input: EvaluationEnvironment, parse?: Runtime["parse"]): Runtime {
  const translate: Runtime["translate"] = (key, params) => tIn(input.locale, key, params);
  const parsed = new Map<string, FormulaNode>();
  return {
    operations: formulaOperations(input.locale, input.timeZone),
    translate,
    parse:
      parse ??
      ((expression) => {
        let node = parsed.get(expression);
        if (!node) {
          node = parseFormula(expression, input.functions, translate);
          parsed.set(expression, node);
        }
        return node;
      }),
    functions: input.functions,
    now: input.now,
    personName: input.personName,
    dates: new WeakMap(),
  };
}

class UnavailableCell extends Error {}

function valueOf(row: EvaluationRow, propertyId: string): CellValue {
  const access = row.cellAccess?.[propertyId];
  if (access === "unavailable") throw new UnavailableCell();
  return access === "redacted" ? null : cellOf(row, propertyId);
}

const cellOf = (row: EvaluationRow, propertyId: string): CellValue => row.keys?.[propertyId] ?? row.values[propertyId] ?? null;

interface CoercionContext extends Runtime {
  rollupTargets: Record<string, DatabaseProperty | null>;
  relatedPages: (property: DatabaseProperty, ids: string[]) => FPage[] | null;
}

/** Names of a column's options. Kept with them: a formula can read the column of many rows. */
const optionNames = new WeakMap<object, Map<string, string>>();
function optionName(prop: DatabaseProperty, id: string): string | undefined {
  const { options } = prop.config;
  if (!options) return undefined;
  let names = optionNames.get(options);
  if (!names) {
    names = new Map();
    for (const option of options) if (!names.has(option.id)) names.set(option.id, option.name);
    optionNames.set(options, names);
  }
  return names.get(id);
}

function cellToFormulaValue(prop: DatabaseProperty, value: CellValue, ctx: CoercionContext): FValue {
  if (value === null || value === undefined) return prop.type === "checkbox" ? false : null;
  switch (prop.type) {
    case "number":
    case "currency":
    case "percent":
      return value as number;
    case "checkbox":
      return value === true;
    case "date": {
      const d = value as { start: string; end?: string | null };
      let date = ctx.dates.get(d);
      if (date === undefined) ctx.dates.set(d, (date = ctx.operations.makeDate(d.start, d.end)));
      return date;
    }
    case "created_time":
    case "last_edited_time":
      return ctx.operations.makeDate(value as string);
    case "select":
    case "status":
      return optionName(prop, value as string) ?? null;
    case "multi_select":
      return (value as string[]).map((id) => optionName(prop, id) ?? "").filter(Boolean);
    case "person":
    case "created_by":
    case "last_edited_by":
      return (value as string[]).map(ctx.personName);
    case "unique_id":
      // Text wherever people see one, also of a row that has no key yet.
      return typeof value === "string" || prop.config.prefix || prop.config.numberBy ? rowKeyText(prop.config, value) : (value as number);
    case "file":
      return (value as { name: string }[]).map((f) => f.name);
    case "relation":
      return ctx.relatedPages(prop, value as string[]);
    case "rollup": {
      const r = value as RollupValue;
      if (r.kind === "list") {
        const target = ctx.rollupTargets[prop.id];
        return target ? r.values.map((v) => cellToFormulaValue(target, v, ctx)) : [];
      }
      return r.kind === "date" ? ctx.operations.makeDate(r.value) : r.value;
    }
    case "formula": {
      const f = value as FormulaResult;
      if (f.kind === "error") throw columnInError(prop, f.limit, ctx);
      return f.kind === "date" ? ctx.operations.makeDate(f.value) : f.value;
    }
    default:
      return String(value);
  }
}

const columnInError = (prop: DatabaseProperty, limit: boolean | undefined, ctx: CoercionContext) =>
  new (limit ? FormulaLimitError : FormulaError)(ctx.translate("formula.error.columnInError", { name: prop.name }));

const noColumn = () => null;

function shallowContext(rt: Runtime): CoercionContext {
  return {
    ...rt,
    rollupTargets: {},
    relatedPages: (_property, ids) => ids.map((id) => ({ page: id, title: "", prop: noColumn })),
  };
}

function markIncomplete(error: unknown): EvaluationIncomplete | undefined {
  if (error instanceof UnavailableCell) return { kind: "unavailable" };
  if (error instanceof UnknownFormulaFunction) return { kind: "unknown-function", name: error.functionName };
}

function setIncomplete(result: EvaluationRowResult, id: string, issue: EvaluationIncomplete | undefined) {
  if (issue) (result.incomplete ??= {})[id] = issue;
  else if (result.incomplete) delete result.incomplete[id];
}

type MarkIncomplete = (issue: EvaluationIncomplete) => void;

function useResult(result: EvaluationRowResult, id: string, mark?: MarkIncomplete): CellValue {
  const issue = result.incomplete?.[id];
  if (issue?.kind === "unavailable") throw new UnavailableCell();
  if (issue) mark?.(issue);
  return result.values[id] ?? null;
}

function formulaPlan(properties: readonly DatabaseProperty[]) {
  return {
    ordered: properties.filter((p) => p.type === "formula"),
    byName: new Map(properties.map((p) => [p.name, p])),
  };
}

type RecordReads = (cellId: string) => ReadCell;
type RelationPages = (property: DatabaseProperty, ids: string[], read?: ReadCell, mark?: MarkIncomplete) => FPage[] | null;

function fillFormulas(
  databaseId: string,
  row: EvaluationRow,
  plan: ReturnType<typeof formulaPlan>,
  ctx: CoercionContext,
  result: EvaluationRowResult,
  relationPages?: RelationPages,
  dirty?: ReadonlySet<string>,
  record?: RecordReads,
  writeToRaw = false,
  cells?: ComputedCells,
) {
  const evaluated = new Map<string, boolean>();
  const formulaContext = { rowId: row.id, now: ctx.now, functions: ctx.functions };
  const compute = (prop: DatabaseProperty): FormulaResult | null => {
    if (dirty && !dirty.has(prop.id)) return result.values[prop.id] as FormulaResult | null;
    const complete = evaluated.get(prop.id);
    if (complete === true) return result.values[prop.id] as FormulaResult | null;
    if (complete === false) throw new FormulaError(ctx.translate("formula.error.circular"));
    evaluated.set(prop.id, false);

    const known = cells?.known(row, prop.id);
    if (known) {
      result.values[prop.id] = known.value;
      if (!writeToRaw) setIncomplete(result, prop.id, known.issue);
      evaluated.set(prop.id, true);
      return known.value;
    }
    const taken: TakenWork = { units: 0 };
    const read = record?.(prop.id);
    let issue: EvaluationIncomplete | undefined;
    const mark = writeToRaw
      ? undefined
      : (problem: EvaluationIncomplete) => {
          issue = problem;
        };
    let value: FormulaResult | null = null;
    try {
      if (prop.config.expression?.trim()) {
        const node = ctx.parse(prop.config.expression);
        value = ctx.operations.computeFormula(
          node,
          (name) => {
            const p = plan.byName.get(name);
            if (!p) throw new FormulaError(ctx.translate("formula.error.unknownColumn", { name }));
            read?.(databaseId, row.id, p.id);
            if (p.type === "formula") {
              const value = compute(p);
              return cellToFormulaValue(p, writeToRaw ? value : useResult(result, p.id, mark), ctx);
            }
            if (p.type === "title" && !row.cellAccess?.[p.id]) return row.title || null;
            if (result.limited?.[p.id]) throw columnInError(p, true, ctx);
            if (p.type === "rollup" && relationPages) return cellToFormulaValue(p, useResult(result, p.id, mark), ctx);
            const raw = row.cellAccess ? valueOf(row, p.id) : cellOf(row, p.id);
            if (p.type === "relation" && relationPages && raw !== null) return relationPages(p, raw as string[], read, mark);
            return cellToFormulaValue(p, raw, ctx);
          },
          formulaContext,
          taken,
        );
      }
    } catch (error) {
      if (!writeToRaw) issue = markIncomplete(error) ?? issue;
      if (error instanceof FormulaError) value = { kind: "error", value: error.message, ...(error instanceof FormulaLimitError && { limit: true }) };
      else if (!(error instanceof UnavailableCell)) throw error;
    }
    result.values[prop.id] = value;
    if (!writeToRaw) setIncomplete(result, prop.id, issue);
    evaluated.set(prop.id, true);
    if (cells) cells.keep(row, prop.id, { value, issue }, taken.units, taken.days);
    return value;
  };

  for (const prop of plan.ordered) compute(prop);
}

export interface ServerEvaluationEnvironment extends EvaluationEnvironment {
  parse: Runtime["parse"];
}

type ServerRow = EvaluationRow & { values: Record<string, CellValue> };

/** Read/write storage-owning row adapter. Only computed keys are read through this result. */
function serverResult(row: EvaluationRow): EvaluationRowResult {
  return { values: row.values as EvaluationRowResult["values"] };
}

/** The server prepares shallow formula cells on its freshly loaded related rows, in load order. */
export function evaluateServerRelatedFormulas(
  input: ServerEvaluationEnvironment & {
    properties: readonly DatabaseProperty[];
    rows: readonly ServerRow[];
    /** The formulas to compute. Those they read must be among them. */
    columns?: ReadonlySet<string>;
    cells?: ComputedCells;
  },
) {
  const plan = formulaPlan(input.properties);
  if (!plan.ordered.length) return;
  const ctx = shallowContext(runtime(input, input.parse));
  for (const row of input.rows) fillFormulas("", row, plan, ctx, serverResult(row), undefined, input.columns, undefined, true, input.cells);
}

function relatedInputs(input: DatabaseEvaluationInput) {
  const databases = new Map<string, EvaluationInput<EvaluationRelatedDatabase>>();
  return (relation: DatabaseProperty) => {
    const id = relation.config.databaseId;
    if (!id) return { kind: "empty" } as const;
    let database = databases.get(id);
    if (!database) {
      database = input.relatedDatabase(id);
      databases.set(id, database);
    }
    return database;
  };
}

function prepareRollups(properties: readonly DatabaseProperty[], related: ReturnType<typeof relatedInputs>) {
  const targets: Record<string, DatabaseProperty | null> = {};
  const plans = properties
    .filter((prop) => prop.type === "rollup")
    .map((prop) => {
      const relation = properties.find((p) => p.id === prop.config.relationPropertyId && p.type === "relation");
      const database = relation ? related(relation) : ({ kind: "empty" } as const);
      const target =
        database.kind === "available"
          ? (database.value.properties.find((p) => p.id === prop.config.targetPropertyId && p.type !== "rollup" && p.type !== "relation") ?? null)
          : null;
      targets[prop.id] = target;
      return { prop, relation, database, target };
    });
  return { targets, plans };
}

/**
 * The formulas of a related database that the formulas and rollups of `properties` can read, with those they read
 * themselves. The others needn't be computed for it.
 */
export function relatedFormulas(properties: readonly DatabaseProperty[], databaseId: string, target: readonly DatabaseProperty[], parse: Runtime["parse"]): ReadonlySet<string> {
  const plan = formulaPlan(target);
  const needed = new Set<string>();
  if (!plan.ordered.length) return needed;
  const parsed = (p: DatabaseProperty) => {
    if (!p.config.expression?.trim()) return undefined;
    try {
      return parse(p.config.expression);
    } catch (error) {
      if (error instanceof FormulaError) return undefined;
      throw error;
    }
  };
  const need = (p: DatabaseProperty | undefined) => {
    if (p?.type !== "formula" || needed.has(p.id)) return;
    needed.add(p.id);
    const node = parsed(p);
    // Whichever column of that name the formula finds.
    if (node) for (const name of formulaReferences(node)) need(plan.byName.get(name));
  };
  const relations = new Set(properties.filter((p) => p.type === "relation" && p.config.databaseId === databaseId).map((p) => p.id));
  for (const p of properties) {
    if (p.type === "rollup" && relations.has(p.config.relationPropertyId ?? "")) need(target.find((t) => t.id === p.config.targetPropertyId));
    if (p.type !== "formula") continue;
    const node = parsed(p);
    // current.prop("Price"): of pages of any of the relations.
    if (node) walkFormula(node, (n) => n.type === "prop" && n.of && need(target.find((t) => t.name === n.name)));
  }
  // Which formula of a loop gets which error depends on the first one computed.
  return needed.size && cycleReaders(plan, parse).size ? new Set(plan.ordered.map((p) => p.id)) : needed;
}

/** Those of `ids` that are formulas or rollups, with the ones they read in turn. */
export function computedColumns(properties: readonly DatabaseProperty[], ids: Iterable<string>, parse: Runtime["parse"]): ReadonlySet<string> {
  const byName = new Map(properties.map((p) => [p.name, p]));
  const needed = new Set<string>();
  const need = (p: DatabaseProperty | undefined) => {
    if ((p?.type !== "formula" && p?.type !== "rollup") || needed.has(p.id)) return;
    needed.add(p.id);
    if (p.type !== "formula" || !p.config.expression?.trim()) return;
    try {
      for (const name of formulaReferences(parse(p.config.expression))) need(byName.get(name));
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
    }
  };
  for (const id of ids) need(properties.find((p) => p.id === id));
  return needed;
}

/** A target formula may read any of its local raw inputs but its own related rows are outside this projection. */
function recordShallowInputs(plan: ReturnType<typeof formulaPlan>, property: DatabaseProperty, parse: Runtime["parse"], mark: (propertyId: string) => void) {
  const seen = new Set<string>();
  function visit(p: DatabaseProperty) {
    if (seen.has(p.id)) return;
    seen.add(p.id);
    if (p.type !== "formula") {
      mark(p.id);
      return;
    }
    if (!p.config.expression?.trim()) return;
    let node: FormulaNode;
    try {
      node = parse(p.config.expression);
    } catch (error) {
      if (error instanceof FormulaError) return;
      throw error;
    }
    for (const name of formulaReferences(node)) {
      const dependency = plan.byName.get(name);
      if (dependency) visit(dependency);
    }
  }
  visit(property);
}

interface Tracking {
  previous?: DatabaseEvaluationSnapshot;
  dirty?: ReadonlyMap<string, ReadonlySet<string>>;
}

interface ServerProjection {
  parse: Runtime["parse"];
  label: (id: string) => string | undefined;
  /** `from`: the row whose cell reads it. */
  readRelatedProperty?: (databaseId: string, rowId: string, property: DatabaseProperty, from: string) => void;
  columns?: ReadonlySet<string>;
}

function computeDatabase(input: DatabaseEvaluationInput, tracking?: Tracking, server?: ServerProjection) {
  const { previous, dirty } = tracking ?? {};
  const rt = runtime(input, server?.parse);
  const ctx = shallowContext(rt);
  const related = relatedInputs(input);
  const { targets: rollupTargets, plans: rollups } = prepareRollups(input.properties, related);
  ctx.rollupTargets = rollupTargets;
  const formulas = formulaPlan(input.properties);
  const rows = new Map<string, EvaluationRowResult>();
  const traces = tracking ? new Map<string, Trace>(previous?.traces) : undefined;
  const shallowPlans = new Map<EvaluationRelatedDatabase, ReturnType<typeof formulaPlan>>();
  const shallowCycles = new Map<EvaluationRelatedDatabase, ReadonlySet<string>>();
  const shallowResults = new Map<EvaluationRow, EvaluationRowResult>();
  function shallowPlan(database: EvaluationRelatedDatabase) {
    let plan = shallowPlans.get(database);
    if (!plan) {
      plan = formulaPlan(database.properties);
      shallowPlans.set(database, plan);
    }
    return plan;
  }
  const inner = shallowContext(rt);

  function relatedValue(
    database: EvaluationRelatedDatabase,
    databaseId: string,
    target: EvaluationRelatedRow,
    rowId: string,
    property: DatabaseProperty,
    read?: ReadCell,
    mark?: MarkIncomplete,
  ): CellValue {
    if (target.raw.kind === "unavailable") throw new UnavailableCell();
    if (target.raw.kind !== "available") return null;
    const row = target.raw.value;
    if (property.type !== "formula" || server) {
      read?.(databaseId, rowId, property.id);
      return valueOf(row, property.id);
    }
    if (read) {
      const plan = shallowPlan(database);
      let cyclic = shallowCycles.get(database);
      if (!cyclic) {
        cyclic = cycleReaders(plan, rt.parse);
        shallowCycles.set(database, cyclic);
      }
      const sources = cyclic.has(property.id) ? plan.ordered.filter((p) => cyclic.has(p.id)) : [property];
      for (const source of sources) recordShallowInputs(plan, source, rt.parse, (id) => read(databaseId, rowId, id));
    }
    let shallow = shallowResults.get(row);
    if (!shallow) {
      shallow = { values: {} };
      fillFormulas(databaseId, row, shallowPlan(database), inner, shallow, undefined, undefined, undefined, false, input.relatedCells?.(databaseId));
      shallowResults.set(row, shallow);
    }
    return useResult(shallow, property.id, mark);
  }

  const relations = input.properties.filter((p) => p.type === "relation");
  let visibleLabels: Map<string, string> | undefined;
  let unavailableLabels: Set<string> | undefined;
  let incompleteMembership = false;
  function labelOf(id: string, read?: ReadCell): string {
    if (read) {
      read(input.databaseId);
      for (const relation of relations) {
        read(input.databaseId, undefined, relation.id);
        const databaseId = relation.config.databaseId;
        if (!databaseId) continue;
        read(databaseId, id);
        const target = related(relation);
        const title = target.kind === "available" && target.value.properties.find((p) => p.type === "title");
        if (title) read(databaseId, id, title.id);
      }
    }
    if (input.visibleRelationLabel) {
      const label = input.visibleRelationLabel(id);
      if (label.kind === "unavailable") throw new UnavailableCell();
      return label.kind === "available" ? label.value : "";
    }
    if (!visibleLabels) {
      visibleLabels = new Map();
      for (const relation of relations) {
        const target = related(relation);
        if (target.kind !== "available" && target.kind !== "unavailable") continue;
        for (const row of input.rows) {
          const access = row.cellAccess?.[relation.id];
          if (access === "unavailable") incompleteMembership = true;
          if (access) continue;
          for (const id of (row.values[relation.id] as string[] | null) ?? []) {
            const entry = target.kind === "available" ? target.value.row(id) : target;
            if (entry.kind === "available") visibleLabels.set(id, entry.value.label);
            if (entry.kind === "unavailable") (unavailableLabels ??= new Set()).add(id);
          }
        }
      }
    }
    const title = visibleLabels.get(id);
    if (title === undefined && (incompleteMembership || unavailableLabels?.has(id))) throw new UnavailableCell();
    return title ?? "";
  }

  const propertyNames = new Map<EvaluationRelatedDatabase, Map<string, DatabaseProperty>>();
  function relatedProperty(database: EvaluationRelatedDatabase, name: string) {
    let byName = propertyNames.get(database);
    if (!byName) {
      byName = new Map();
      for (const property of database.properties) if (!byName.has(property.name)) byName.set(property.name, property);
      propertyNames.set(database, byName);
    }
    return byName.get(name);
  }
  /** The row being computed: linked pages are the same objects for all rows. */
  let reading = "";
  const pagesByRow = server && new WeakMap<EvaluationRelatedRow, FPage>();
  const shallowPagesById = server && new Map<string, FPage>();
  const nestedPagesByIds = server && new WeakMap<string[], FPage[]>();
  const pagesByIds = server && new WeakMap<string[], FPage[]>();
  function nestedPage(id: string, read?: ReadCell): FPage {
    if (server) {
      let page = shallowPagesById!.get(id);
      if (!page) {
        page = { page: id, title: server.label(id) ?? "", prop: noColumn };
        shallowPagesById!.set(id, page);
      }
      return page;
    }
    return {
      page: id,
      get title() {
        return labelOf(id, read);
      },
      prop: noColumn,
    };
  }

  function nestedPages(ids: string[], read?: ReadCell): FPage[] {
    const cached = nestedPagesByIds && nestedPagesByIds.get(ids);
    if (cached) return cached;
    const pages = ids.map((id) => nestedPage(id, read));
    if (nestedPagesByIds) nestedPagesByIds.set(ids, pages);
    return pages;
  }

  function relatedPage(
    database: EvaluationRelatedDatabase,
    databaseId: string,
    id: string,
    row: EvaluationRelatedRow,
    read?: ReadCell,
    mark?: MarkIncomplete,
  ): FPage {
    const cached = pagesByRow && pagesByRow.get(row);
    if (cached) return cached;
    const page: FPage = {
      page: id,
      title: row.label,
      prop: (name) => {
        const p = relatedProperty(database, name);
        if (!p && database.completeProperties === false) throw new UnavailableCell();
        if (!p) throw new FormulaError(rt.translate("formula.error.unknownColumn", { name }));
        server && server.readRelatedProperty?.(databaseId, id, p, reading);
        if (p.type === "title") return row.label || null;
        const raw = relatedValue(database, databaseId, row, id, p, read, mark);
        // Deeper links cannot read columns, but can use labels already visible in this evaluation.
        if (p.type === "relation" && raw !== null) return nestedPages(raw as string[], read);
        return cellToFormulaValue(p, raw, inner);
      },
    };
    if (pagesByRow) pagesByRow.set(row, page);
    return page;
  }

  const relationPages: RelationPages = (relation, ids, read, mark) => {
    if (!ids.length) return null;
    const cached = pagesByIds && pagesByIds.get(ids);
    if (cached) return cached;
    const target = related(relation);
    if (target.kind === "unavailable") throw new UnavailableCell();
    if (target.kind !== "available") return null;
    const database = target.value;
    const databaseId = relation.config.databaseId!;
    const title = read && database.properties.find((p) => p.type === "title");
    const pages: FPage[] = [];
    for (const id of ids) {
      read?.(databaseId, id);
      const entry = database.row(id);
      if (entry.kind === "unavailable") throw new UnavailableCell();
      if (entry.kind !== "available") continue;
      if (title) read?.(databaseId, id, title.id);
      pages.push(relatedPage(database, databaseId, id, entry.value, read, mark));
    }
    if (pagesByIds) pagesByIds.set(ids, pages);
    return pages.length ? pages : null;
  };

  for (const row of input.rows) {
    reading = row.id;
    const cached = previous?.rows.get(row.id);
    const affected = dirty?.get(row.id);
    if (cached && !affected) {
      rows.set(row.id, cached);
      continue;
    }
    const result: EvaluationRowResult = server
      ? serverResult(row)
      : cached
        ? { values: { ...cached.values }, incomplete: cached.incomplete && { ...cached.incomplete }, limited: cached.limited && { ...cached.limited } }
        : { values: {} };
    const record =
      traces &&
      ((propertyId: string): ReadCell => {
        const cell = { databaseId: input.databaseId, rowId: row.id, propertyId };
        const reads = new Set<string>();
        traces.set(cellKey(cell), { cell, reads });
        return (databaseId, rowId, propertyId) => {
          if (rowId === undefined) {
            reads.add(propertyId === undefined ? membershipKey(databaseId) : columnKey(databaseId, propertyId));
            return;
          }
          reads.add(cellKey({ databaseId, rowId }));
          if (propertyId !== undefined) reads.add(cellKey({ databaseId, rowId, propertyId }));
        };
      });

    let lastIds: string[] | null = null;
    let lastTargets: EvaluationRelatedRow[] = [];
    for (const { prop, relation, target, database } of rollups) {
      if (server?.columns && !server.columns.has(prop.id)) continue;
      if (cached && !affected?.has(prop.id)) continue;
      const read = record?.(prop.id);
      if (relation) read?.(input.databaseId, row.id, relation.id);
      const fn = prop.config.rollupFunction as CalcFunction | "show_original" | undefined;
      let value: RollupValue | null = null;
      let limited = false;
      let issue: EvaluationIncomplete | undefined;
      try {
        if (relation && fn && database.kind === "unavailable") throw new UnavailableCell();
        if (relation && fn && target && database.kind === "available") {
          const ids = valueOf(row, relation.id) as string[] | null;
          const values: CellValue[] = [];
          const databaseId = relation.config.databaseId!;
          if (server) {
            // Relation IDs on server rows have already been filtered to visible, live rows.
            if (ids !== lastIds) {
              lastIds = ids;
              lastTargets = [];
              for (const id of ids ?? []) {
                const entry = database.value.row(id);
                if (entry.kind === "available") lastTargets.push(entry.value);
              }
            }
            for (const entry of lastTargets) {
              if (entry.raw.kind === "available") values.push(cellOf(entry.raw.value, target.id));
            }
          } else {
            const mark = (problem: EvaluationIncomplete) => {
              issue = problem;
            };
            for (const id of ids ?? []) {
              read?.(databaseId, id);
              const entry = database.value.row(id);
              if (entry.kind === "unavailable") throw new UnavailableCell();
              if (entry.kind !== "available") continue;
              values.push(relatedValue(database.value, databaseId, entry.value, id, target, read, mark));
            }
          }
          limited = target.type === "formula" && values.some(isLimitError);
          if (fn === "show_original") {
            const shown = values.filter((v) => v !== null && !(Array.isArray(v) && v.length === 0));
            value = shown.length ? { kind: "list", values: shown } : null;
          } else if (target.type === "formula") {
            const arg = formulaCalcInput(values);
            value = computeCalc(fn, arg.values, arg.type, rt.operations.parseDateTime);
          } else value = computeCalc(fn, values, target.type, rt.operations.parseDateTime);
        }
      } catch (error) {
        if (!(error instanceof UnavailableCell)) throw error;
        issue = { kind: "unavailable" };
      }
      result.values[prop.id] = value;
      if (limited) (result.limited ??= {})[prop.id] = true;
      else if (result.limited) delete result.limited[prop.id];
      if (!server) setIncomplete(result, prop.id, issue);
    }
    if (formulas.ordered.length)
      fillFormulas(input.databaseId, row, formulas, ctx, result, relationPages, server?.columns ?? (cached ? affected : undefined), record, !!server, input.cells);
    if (result.incomplete && !Object.keys(result.incomplete).length) delete result.incomplete;
    if (result.limited && !Object.keys(result.limited).length) delete result.limited;
    if (!server) rows.set(row.id, result);
  }
  return { rows, rollupTargets, traces };
}

/** Computes one database in row and column order using the server's one-level relation semantics. */
export function evaluateDatabaseRows(input: DatabaseEvaluationInput): DatabaseEvaluationResult {
  const { rows, rollupTargets } = computeDatabase(input);
  return { rows, rollupTargets };
}

/** Writes computed cells into the server's authorized row projection. Loading and redaction remain the caller's job. */
export function evaluateServerDatabaseRows(
  input: DatabaseEvaluationInput<ServerRow> & ServerEvaluationEnvironment & Pick<ServerProjection, "readRelatedProperty" | "columns">,
  label: ServerProjection["label"],
): DatabaseEvaluationResult["rollupTargets"] {
  return computeDatabase(input, undefined, { parse: input.parse, label, readRelatedProperty: input.readRelatedProperty, columns: input.columns }).rollupTargets;
}

interface Trace {
  cell: EvaluationChange & { propertyId: string };
  reads: ReadonlySet<string>;
}

interface SnapshotContext {
  schema: string;
  databaseId: string;
  revision: string | number;
  locale: Locale;
  timeZone: string;
  at: number;
  functions: FormulaFunctionRegistry;
  personName: EvaluationEnvironment["personName"];
}

export interface DatabaseEvaluationSnapshot extends DatabaseEvaluationResult {
  /** Dependency reads retained for a later edit to this database or a related row. */
  traces: ReadonlyMap<string, Trace>;
  context: SnapshotContext;
  readsClock: boolean;
}

const cellKey = ({ databaseId, rowId, propertyId }: EvaluationChange) => JSON.stringify([databaseId, rowId, propertyId ?? null]);
const membershipKey = (databaseId: string) => JSON.stringify([databaseId]);
const columnKey = (databaseId: string, propertyId: string) => JSON.stringify([databaseId, null, propertyId]);

function snapshotContext(input: IncrementalDatabaseEvaluationInput): SnapshotContext {
  if (typeof input.contextRevision !== "string" && !Number.isFinite(input.contextRevision)) {
    throw new TypeError("Incremental database evaluation requires a context revision.");
  }
  return {
    databaseId: input.databaseId,
    schema: JSON.stringify(input.properties),
    locale: input.locale,
    timeZone: input.timeZone,
    revision: input.contextRevision,
    at: input.now(),
    functions: input.functions,
    personName: input.personName,
  };
}

function captureSnapshot(input: IncrementalDatabaseEvaluationInput, context: SnapshotContext, tracking: Tracking = {}): DatabaseEvaluationSnapshot {
  let readsClock = tracking.previous?.readsClock ?? false;
  const now = () => {
    readsClock = true;
    return context.at;
  };
  const { rows, rollupTargets, traces } = computeDatabase({ ...input, now }, tracking);
  for (const [key, { cell }] of traces!) if (!rows.has(cell.rowId)) traces!.delete(key);
  return { context, readsClock, rows, rollupTargets, traces: traces! };
}

/** Evaluates the inputs at one clock instant and records dependencies for later row edits. */
export function snapshotDatabaseEvaluation(input: IncrementalDatabaseEvaluationInput): DatabaseEvaluationSnapshot {
  return captureSnapshot(input, snapshotContext(input));
}

/** The computed cells that read a changed input, directly or through another formula. */
export function affectedDatabaseCells(previous: DatabaseEvaluationSnapshot, changes: readonly EvaluationChange[]): ReadonlyMap<string, ReadonlySet<string>> {
  const readers = new Map<string, Trace[]>();
  for (const trace of previous.traces.values()) {
    for (const key of trace.reads) {
      const list = readers.get(key);
      if (list) list.push(trace);
      else readers.set(key, [trace]);
    }
  }
  const pending = new Set(changes.map(cellKey));
  for (const { databaseId, rowId, propertyId } of changes) {
    if (propertyId !== undefined) pending.add(columnKey(databaseId, propertyId));
    if (databaseId === previous.context.databaseId && (propertyId === undefined || !previous.rows.has(rowId))) {
      pending.add(membershipKey(databaseId));
    }
  }
  const affected = new Map<string, Set<string>>();
  for (const key of pending) {
    for (const { cell } of readers.get(key) ?? []) {
      let properties = affected.get(cell.rowId);
      if (!properties) affected.set(cell.rowId, (properties = new Set()));
      properties.add(cell.propertyId);
      pending.add(cellKey(cell));
    }
  }
  return affected;
}

function cycleReaders({ ordered, byName }: ReturnType<typeof formulaPlan>, parse: Runtime["parse"]): ReadonlySet<string> {
  const visited = new Map<string, boolean>();
  const active = new Set<string>();
  const readers = new Set<string>();
  function visit(prop: DatabaseProperty): boolean {
    if (active.has(prop.id)) return true;
    const known = visited.get(prop.id);
    if (known !== undefined) return known;
    if (!prop.config.expression?.trim()) return false;
    active.add(prop.id);
    let touchesCycle = false;
    try {
      touchesCycle = formulaReferences(parse(prop.config.expression)).some((name) => {
        const p = byName.get(name);
        return p?.type === "formula" && visit(p);
      });
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
    } finally {
      active.delete(prop.id);
    }
    visited.set(prop.id, touchesCycle);
    if (touchesCycle) readers.add(prop.id);
    return touchesCycle;
  }
  for (const p of ordered) visit(p);
  return readers;
}

/** Applies cell/row changes to a compatible snapshot. A changed context starts a fresh snapshot. */
export function updateDatabaseEvaluation(
  input: IncrementalDatabaseEvaluationInput,
  previous: DatabaseEvaluationSnapshot,
  changes: readonly EvaluationChange[],
): DatabaseEvaluationSnapshot {
  const next = snapshotContext(input);
  const old = previous.context;
  if (
    old.databaseId !== next.databaseId ||
    old.schema !== next.schema ||
    old.locale !== next.locale ||
    old.timeZone !== next.timeZone ||
    old.revision !== next.revision ||
    old.functions !== next.functions ||
    old.personName !== next.personName ||
    (previous.readsClock && old.at !== next.at)
  ) {
    return captureSnapshot(input, next);
  }

  const dirty = new Map(affectedDatabaseCells(previous, changes));
  if (dirty.size) {
    const cyclic = cycleReaders(formulaPlan(input.properties), runtime(input).parse);
    // A changed conditional can enter a cycle from a different formula. Keep the full pass's error order.
    if (cyclic.size) for (const [row, cells] of dirty) dirty.set(row, new Set([...cells, ...cyclic]));
  }
  return captureSnapshot(input, next, { previous, dirty });
}
