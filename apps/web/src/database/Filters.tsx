import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Ban, Check, ChevronDown, ChevronLeft, ChevronRight, Layers, ListFilter, MoreHorizontal, Plus, Trash2, X } from "lucide-react";
import {
  BLOCKED_FILTER_ID,
  dependencyProps,
  t,
  type MessageKey,
  FILTER_OPERATORS_BY_KIND,
  firstOperator,
  NUMBER_OPERATORS,
  PAGE_TYPE_FILTER_ID,
  PAGE_TYPES,
  RELATION_OPERATORS,
  relationOperator,
  relationOperatorKey,
  RELATIVE_DATES,
  RELATIVE_DIRECTIONS,
  RELATIVE_UNITS,
  STATUS_GROUPS,
  statusGroupOf,
  VALUELESS_OPERATORS,
  filterKind,
  withFilterOperator,
  withRelationOperator,
  formatDateRange,
  formatRelativePeriod,
  intlLocale,
  isActiveFilter,
  isExactFilter,
  operatorKey,
  THIS_PAGE,
  localDay,
  daysIntoWeek,
  weekStartDay,
  offeredOptions,
  offersOfView,
  orderedOptions,
  parseRelativePeriod,
  relativePeriodBounds,
  type DatabaseData,
  type DatabaseProperty,
  type FilterKind,
  type FilterOperator,
  type RelationOperator,
  type RelativePeriod,
  type StatusGroup,
  type ViewConfig,
  type ViewFilter,
} from "@nibloft/shared";
import { CLOSED_CATEGORIES } from "@nibloft/shared/property-meanings";
import { Popover } from "./Popover";
import { pageTitle } from "../lib/tree";
import { PropertyIcon } from "./icons";
import { formatDateString, parseNumberInput } from "./format";
import { useCapabilities } from "../lib/capabilities";
import { PageTypeIcon, pageTypeLabel } from "../page-types/PageTypeIcon";
import { useUserDirectory } from "../lib/queries";
import { getSessionUser } from "../lib/session";
import { toldApart } from "./offers";
import { statusGroupLabel } from "./OptionPicker";
import { MakeExact, RowsPicker } from "./RowFilter";

/**
 * Filters of a view. Simple filters are chips above the rows, one column each, all applied;
 * the advanced filter is a list of rules combined with "and" or "or".
 */

const control =
  "rounded border border-neutral-200 bg-transparent px-1.5 py-1 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900";
const menuItem = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800";

const filterTypeLabel = (type: string) => (PAGE_TYPES.some((known) => known === type) ? pageTypeLabel(type) : type);
const operatorLabel = (op: FilterOperator) => t(`filter.op.${op}` as MessageKey);

/** What a row named by a filter is called. A row that isn't in the answer can't be read, or is gone: nobody is told which. */
export function rowName(id: string, data: Pick<DatabaseData, "related">): string {
  if (id === THIS_PAGE) return t("filter.thisPage");
  const row = data.related[id];
  return row ? pageTitle(row.title) : t("filter.hiddenRow");
}

const sameCategories = (a: readonly StatusGroup[], b: readonly StatusGroup[]) => a.length === b.length && a.every((category) => b.includes(category));

/** What a filter on the categories of a status column is on: "Category: Done", or "Closed" for the two that close an item. */
export const categoriesLabel = (categories: readonly StatusGroup[]): string =>
  sameCategories(categories, CLOSED_CATEGORIES) ? t("filter.statusClosed") : t("filter.statusCategory", { names: categories.map(statusGroupLabel).join(", ") });

/** The categories to filter a status column on: those it has options of, "Closed" once it tells done from cancelled, and what is asked for already. */
function filterCategories(prop: DatabaseProperty, chosen?: StatusGroup[]): StatusGroup[][] {
  const used = new Set((prop.config.options ?? []).map(statusGroupOf));
  const sets: StatusGroup[][] = STATUS_GROUPS.filter((category) => used.has(category)).map((category) => [category]);
  if (used.has("cancelled")) sets.push([...CLOSED_CATEGORIES]);
  return chosen && !sets.some((set) => sameCategories(set, chosen)) ? [...sets, chosen] : sets;
}

/** The conditions to choose from, the chosen one, and the filter with another one. */
function conditions(f: ViewFilter, prop: FilterField | undefined, kind: FilterKind) {
  if (prop?.type !== "relation")
    return {
      value: f.operator,
      options: FILTER_OPERATORS_BY_KIND[kind].map((op) => ({ op, label: t(operatorKey(op, undefined, kind)) })),
      change: (op: FilterOperator) => withFilterOperator(f, kind, op),
    };
  return {
    value: relationOperator(f),
    options: RELATION_OPERATORS.map((op) => ({ op, label: t(relationOperatorKey(op, f.rowIds)) })),
    change: (op: FilterOperator) => withRelationOperator(f, op as RelationOperator),
  };
}
const relativeDateLabel = (key: string) => t(`filter.relative.${key}` as MessageKey);
const isRelativeDate = (v: unknown): v is string => (RELATIVE_DATES as readonly unknown[]).includes(v);
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export function relativePeriodLabel(p: RelativePeriod): string {
  return p.direction === "this" ? t(`filter.rel.this.${p.unit}` as MessageKey) : t(`filter.rel.${p.direction}.${p.unit}` as MessageKey, { count: p.count });
}

const dateLabel = (value: string) => (isRelativeDate(value) ? relativeDateLabel(value) : formatDateString(value));

/** Both ends of a "between" value; the end is missing while the range is being picked ("2026-11-02/"). */
function rangeParts(value: unknown): [string | null, string | null] {
  if (typeof value !== "string" || !value) return [null, null];
  const [a, b] = value.split("/");
  return [a || null, b || null];
}

type FilterField =
  DatabaseProperty | { id: typeof PAGE_TYPE_FILTER_ID; type: "page_type"; name: string } | { id: typeof BLOCKED_FILTER_ID; type: "blocked"; name: string };
const pageTypeField = (): FilterField => ({ id: PAGE_TYPE_FILTER_ID, type: "page_type", name: t("filter.pageType") });
/** Only with dependencies: without them there is nothing to be blocked by. */
const blockedField = (data: Pick<DatabaseData, "properties">): FilterField | undefined =>
  dependencyProps(data.properties) ? { id: BLOCKED_FILTER_ID, type: "blocked", name: t("filter.blocked") } : undefined;
const fieldKind = (field: FilterField, data: Pick<DatabaseData, "rows">) =>
  field.type === "page_type" || field.type === "blocked" ? field.type : filterKind(field, data);
const fieldOf = (data: DatabaseData, id: string) =>
  id === PAGE_TYPE_FILTER_ID ? pageTypeField() : id === BLOCKED_FILTER_ID ? blockedField(data) : data.properties.find((p) => p.id === id);

function FieldIcon({ field }: { field: FilterField }) {
  if (field.type === "blocked") return <Ban size={14} />;
  return field.type === "page_type" ? <Layers size={14} /> : <PropertyIcon type={field.type} />;
}

function useFilterFields(data: DatabaseData, config: ViewConfig): FilterField[] {
  const { creatable } = useCapabilities();
  const properties: FilterField[] = data.properties.filter((p) => p.type !== "button");
  const usesPageType = [...(config.simpleFilters ?? []), ...(config.filters ?? [])].some((f) => f.propertyId === PAGE_TYPE_FILTER_ID);
  if (usesPageType || creatable.some((type) => type !== "document") || data.rows.some((row) => row.pageType != null && row.pageType !== "document"))
    properties.push(pageTypeField());
  const blocked = blockedField(data);
  if (blocked) properties.push(blocked);
  return properties;
}

/** A new filter on a column, with its first condition. */
export function newFilter(prop: FilterField, data: Pick<DatabaseData, "rows">): ViewFilter {
  return { propertyId: prop.id, operator: firstOperator(fieldKind(prop, data), prop), value: null };
}

/** Short text of a filter for its chip ("" while it has no value). */
function useFilterSummary(prop: FilterField, kind: FilterKind, f: ViewFilter, data: DatabaseData): string {
  const users = useUserDirectory();
  if (VALUELESS_OPERATORS.includes(f.operator)) return t(operatorKey(f.operator, undefined, kind));
  if (!isActiveFilter(f, data)) {
    if (f.operator === "between") {
      const [start] = rangeParts(f.value);
      return start ? `${dateLabel(start)} → …` : "";
    }
    return "";
  }
  if (f.rowIds) {
    const names = f.rowIds.map((id) => rowName(id, data)).join(", ");
    return f.operator === "contains" ? names : `${t(operatorKey(f.operator, f.rowIds))} ${names}`;
  }
  const withOp = (s: string) => `${operatorLabel(f.operator)} ${s}`;
  if (f.categories) return f.operator === "is" ? categoriesLabel(f.categories) : withOp(categoriesLabel(f.categories));
  const v = f.value!;
  switch (kind) {
    case "date": {
      if (f.operator === "within") return relativePeriodLabel(parseRelativePeriod(v)!);
      if (f.operator === "between") {
        const [a, b] = rangeParts(v) as [string, string];
        return `${dateLabel(a)} → ${dateLabel(b)}`;
      }
      return f.operator === "is" ? dateLabel(String(v)) : withOp(dateLabel(String(v)));
    }
    case "page_type": {
      const label = filterTypeLabel(String(v));
      return f.operator === "is" ? label : withOp(label);
    }
    case "select":
    case "multi_select": {
      if (prop.type === "page_type" || prop.type === "blocked") return "";
      // Somebody with a part of the database isn't sent the options that no row of theirs has.
      const name = prop.config.options?.find((o) => o.id === v)?.name ?? (data.partial ? t("filter.otherOption") : String(v));
      return f.operator === "is" || f.operator === "contains" ? name : withOp(name);
    }
    case "people": {
      const name = v === "me" ? t("filter.me") : (users.data?.find((u) => u.id === v)?.name ?? String(v));
      return f.operator === "contains" ? name : withOp(name);
    }
    case "text":
    case "list":
      return f.operator === "contains" ? String(v) : withOp(`« ${String(v)} »`);
    default:
      return withOp(String(v));
  }
}

// ---------- The bar of filter chips ----------

export type FilterFocus = number | "advanced" | null;

export function FilterBar({
  data,
  config,
  editable,
  onChange,
  focus,
  setFocus,
}: {
  data: DatabaseData;
  config: ViewConfig;
  editable: boolean;
  onChange: (patch: Partial<ViewConfig>) => void;
  focus: FilterFocus;
  setFocus: (focus: FilterFocus) => void;
}) {
  const simple = config.simpleFilters ?? [];
  const advanced = config.filters ?? [];
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const setSimple = (next: ViewFilter[]) => onChange({ simpleFilters: next });

  const addSimple = (prop: FilterField) => {
    setAdding(null);
    setSimple([...simple, newFilter(prop, data)]);
    setFocus(simple.length);
  };
  const openAdvanced = () => {
    setAdding(null);
    const first = data.properties.find((p) => p.type !== "button");
    if (!advanced.length && first) onChange({ filters: [newFilter(first, data)] });
    setFocus("advanced");
  };

  return (
    <div className="flex w-full basis-full flex-wrap items-center gap-1.5 pt-1" role="toolbar" aria-label={t("view.filter")}>
      {simple.map((f, i) => {
        const prop = fieldOf(data, f.propertyId);
        if (!prop) return null;
        return (
          <SimpleFilterChip
            key={`${i}-${f.propertyId}`}
            data={data}
            config={config}
            prop={prop}
            filter={f}
            editable={editable}
            open={focus === i}
            onOpen={() => setFocus(i)}
            onClose={() => setFocus(null)}
            onChange={(next) => setSimple(simple.map((x, j) => (j === i ? next : x)))}
            onDelete={() => {
              setFocus(null);
              setSimple(simple.filter((_, j) => j !== i));
            }}
            onToAdvanced={() => {
              setFocus("advanced");
              onChange({ simpleFilters: simple.filter((_, j) => j !== i), filters: [...advanced, f] });
            }}
          />
        );
      })}
      {advanced.length > 0 && (
        <AdvancedFilterChip
          data={data}
          config={config}
          editable={editable}
          open={focus === "advanced"}
          onOpen={() => setFocus("advanced")}
          onClose={() => setFocus(null)}
          onChange={onChange}
        />
      )}
      {editable && (
        <button
          onClick={(e) => setAdding(e.currentTarget)}
          className="flex items-center gap-1 rounded-full px-2 py-0.5 text-neutral-500 transition-colors hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <Plus size={14} /> {t("filter.addFilter")}
        </button>
      )}
      {adding && <AddFilterMenu anchor={adding} data={data} config={config} onClose={() => setAdding(null)} onAdd={addSimple} onAdvanced={openAdvanced} />}
    </div>
  );
}

const chipClass = (active: boolean) =>
  `flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 transition-colors duration-150 ${
    active
      ? "border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 dark:border-blue-500/30 dark:bg-blue-500/15 dark:text-blue-300 dark:hover:bg-blue-500/25"
      : "border-neutral-200 text-neutral-600 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
  }`;

function SimpleFilterChip({
  data,
  config,
  prop,
  filter,
  editable,
  open,
  onOpen,
  onClose,
  onChange,
  onDelete,
  onToAdvanced,
}: {
  data: DatabaseData;
  config: ViewConfig;
  prop: FilterField;
  filter: ViewFilter;
  editable: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onChange: (f: ViewFilter) => void;
  onDelete: () => void;
  onToAdvanced: () => void;
}) {
  // State, not a ref: the popover opened right after the chip is added needs the chip in the page.
  const [el, setEl] = useState<HTMLButtonElement | null>(null);
  const kind = fieldKind(prop, data);
  const summary = useFilterSummary(prop, kind, filter, data);
  const active = isActiveFilter(filter, data);
  return (
    <>
      <button ref={setEl} disabled={!editable} aria-expanded={open} onClick={() => (open ? onClose() : onOpen())} className={chipClass(active)}>
        <FieldIcon field={prop} />
        {/* "Is blocked" says it all: no "Blocked: is blocked". */}
        <span className="max-w-40 truncate font-medium first-letter:uppercase">{kind === "blocked" ? summary : prop.name}</span>
        {summary && kind !== "blocked" && <span className="max-w-56 truncate">: {summary}</span>}
        {editable && <ChevronDown size={13} className={`shrink-0 opacity-70 transition-transform duration-200 ${open ? "rotate-180" : ""}`} />}
      </button>
      {open && el && (
        <Popover anchor={el} onClose={onClose} width={kind === "date" && !VALUELESS_OPERATORS.includes(filter.operator) ? 300 : 280}>
          <div className="flex items-center gap-1 px-1 pb-1 text-xs text-neutral-500">
            <span className="max-w-28 truncate font-medium">{prop.name}</span>
            <OperatorPicker {...conditions(filter, prop, kind)} onChange={onChange} />
            <FilterMoreMenu onDelete={onDelete} onToAdvanced={onToAdvanced} />
          </div>
          {!VALUELESS_OPERATORS.includes(filter.operator) && (
            <div className="px-1 pb-1">
              <FieldValue data={data} config={config} prop={prop} kind={kind} filter={filter} onChange={onChange} />
            </div>
          )}
        </Popover>
      )}
    </>
  );
}

/** The condition of a filter, as a small menu like the column name next to it. */
function OperatorPicker({ value, options, change, onChange }: ReturnType<typeof conditions> & { onChange: (f: ViewFilter) => void }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        aria-label={t("filter.condition")}
        aria-haspopup="menu"
        onClick={(e) => setEl(el ? null : e.currentTarget)}
        className="flex min-w-0 items-center gap-0.5 rounded px-1 py-0.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
      >
        <span className="truncate">{options.find(({ op }) => op === value)?.label ?? operatorLabel(value)}</span>
        <ChevronDown size={12} className="shrink-0" />
      </button>
      {el && (
        <Popover anchor={el} onClose={() => setEl(null)} width={220}>
          <div role="menu">
            {options.map(({ op, label }) => (
              <button
                key={op}
                role="menuitemradio"
                aria-checked={op === value}
                className={`${menuItem} ${op === value ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}
                onClick={() => {
                  setEl(null);
                  if (op !== value) onChange(change(op));
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}

function FilterMoreMenu({ onDelete, onToAdvanced }: { onDelete: () => void; onToAdvanced?: () => void }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        aria-label={t("filter.more")}
        onClick={(e) => setEl(el ? null : e.currentTarget)}
        className="ml-auto rounded p-1 hover:bg-neutral-100 dark:hover:bg-neutral-800"
      >
        <MoreHorizontal size={14} />
      </button>
      {el && (
        <Popover anchor={el} onClose={() => setEl(null)} width={220}>
          <button className={`${menuItem} text-red-600`} onClick={onDelete}>
            <Trash2 size={14} /> {t("filter.delete")}
          </button>
          {onToAdvanced && (
            <button className={menuItem} onClick={onToAdvanced}>
              <ListFilter size={14} /> {t("filter.toAdvanced")}
            </button>
          )}
        </Popover>
      )}
    </>
  );
}

/** The column picker of "+ Filter", with the way to the advanced filter at the bottom. */
export function AddFilterMenu({
  anchor,
  data,
  config,
  onClose,
  onAdd,
  onAdvanced,
}: {
  anchor: HTMLElement;
  data: DatabaseData;
  config: ViewConfig;
  onClose: () => void;
  onAdd: (prop: FilterField) => void;
  onAdvanced: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const used = new Set((config.simpleFilters ?? []).map((f) => f.propertyId));
  const q = norm(query.trim());
  const list = useFilterFields(data, config).filter((p) => !used.has(p.id) && norm(p.name).includes(q));
  const rules = (config.filters ?? []).length;
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowDown") setActive((i) => Math.min(i + 1, list.length - 1));
    else if (e.key === "ArrowUp") setActive((i) => Math.max(i - 1, 0));
    else if (e.key === "Enter" && list[active]) onAdd(list[active]!);
    else return;
    e.preventDefault();
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={260}>
      <input
        autoFocus
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
        placeholder={t("filter.search")}
        aria-label={t("filter.search")}
        className="mb-1 w-full rounded-md border border-blue-400 bg-transparent px-2 py-1.5 outline-none ring-2 ring-blue-500/20 dark:border-blue-500"
      />
      <div className="max-h-72 overflow-y-auto" role="listbox" aria-label={t("filter.search")}>
        {list.map((p, i) => (
          <button
            key={p.id}
            role="option"
            aria-selected={i === active}
            onMouseEnter={() => setActive(i)}
            onClick={() => onAdd(p)}
            className={`${menuItem} ${i === active ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}
          >
            <span className="text-neutral-500">
              <FieldIcon field={p} />
            </span>
            <span className="truncate">{p.name}</span>
          </button>
        ))}
        {!list.length && <p className="px-2 py-1.5 text-neutral-500">{t("filter.noProperty")}</p>}
      </div>
      <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
      <button className={`${menuItem} text-neutral-600 dark:text-neutral-300`} onClick={onAdvanced}>
        <ListFilter size={14} /> {t("filter.advanced")}
        {rules > 0 && <span className="ml-auto text-xs text-neutral-400">{t("filter.rules", { count: rules })}</span>}
      </button>
    </Popover>
  );
}

// ---------- Advanced filter ----------

function AdvancedFilterChip({
  data,
  config,
  editable,
  open,
  onOpen,
  onClose,
  onChange,
}: {
  data: DatabaseData;
  config: ViewConfig;
  editable: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onChange: (patch: Partial<ViewConfig>) => void;
}) {
  const [el, setEl] = useState<HTMLButtonElement | null>(null);
  const rules = config.filters ?? [];
  const active = rules.some((f) => isActiveFilter(f, data));
  return (
    <>
      <button ref={setEl} disabled={!editable} aria-expanded={open} onClick={() => (open ? onClose() : onOpen())} className={chipClass(active)}>
        <ListFilter size={14} />
        <span className="font-medium">{t("filter.rules", { count: rules.length })}</span>
        {editable && <ChevronDown size={13} className={`shrink-0 opacity-70 transition-transform duration-200 ${open ? "rotate-180" : ""}`} />}
      </button>
      {open && el && (
        <Popover anchor={el} onClose={onClose} width={600}>
          <AdvancedFilterEditor
            data={data}
            config={config}
            onChange={onChange}
            onDeleteAll={() => {
              onClose();
              onChange({ filters: [], filterMode: undefined });
            }}
          />
        </Popover>
      )}
    </>
  );
}

export function AdvancedFilterEditor({
  data,
  config,
  heading = t("filter.advanced"),
  onChange,
  onDeleteAll,
}: {
  data: DatabaseData;
  config: ViewConfig;
  heading?: string;
  onChange: (patch: Partial<ViewConfig>) => void;
  onDeleteAll: () => void;
}) {
  const filters = config.filters ?? [];
  const mode = config.filterMode ?? "and";
  const properties = useFilterFields(data, config);
  const setFilters = (next: ViewFilter[]) => onChange({ filters: next });
  const replace = (i: number, next: ViewFilter) => setFilters(filters.map((f, j) => (j === i ? next : f)));

  return (
    <div className="space-y-1.5 p-1">
      <div className="px-1 text-xs font-medium text-neutral-500">{heading}</div>
      {!filters.length && <p className="px-1 text-neutral-500">{t("filter.none")}</p>}
      {filters.map((f, i) => {
        const prop = fieldOf(data, f.propertyId);
        const kind = prop ? fieldKind(prop, data) : "text";
        const condition = conditions(f, prop, kind);
        return (
          // On a phone the value goes below the column and the condition.
          <div key={i} role="group" aria-label={t("filter.number", { n: i + 1 })} className="flex flex-wrap items-center gap-1.5 sm:flex-nowrap">
            <div className="w-14 shrink-0 text-right text-neutral-500">
              {i === 0 ? (
                t("filter.where")
              ) : i === 1 ? (
                <select
                  aria-label={t("filter.combination")}
                  value={mode}
                  onChange={(e) => onChange({ filterMode: e.target.value as "and" | "or" })}
                  className={`${control} w-14`}
                >
                  <option value="and">{t("filter.and")}</option>
                  <option value="or">{t("filter.or")}</option>
                </select>
              ) : mode === "and" ? (
                t("filter.and")
              ) : (
                t("filter.or")
              )}
            </div>
            <select
              aria-label={t("rollup.property")}
              value={f.propertyId}
              onChange={(e) =>
                replace(
                  i,
                  newFilter(
                    properties.find((x) => x.id === e.target.value)!,
                    data,
                  ),
                )
              }
              className={`${control} w-28 min-w-0 sm:w-36`}
            >
              {properties.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <select
              aria-label={t("filter.condition")}
              value={condition.value}
              onChange={(e) => replace(i, condition.change(e.target.value as FilterOperator))}
              className={`${control} w-28 min-w-0 sm:w-40`}
            >
              {condition.options.map(({ op, label }) => (
                <option key={op} value={op}>
                  {label}
                </option>
              ))}
            </select>
            <div className="order-last min-w-0 basis-full pl-15.5 empty:hidden sm:order-none sm:flex-1 sm:basis-0 sm:pl-0 sm:empty:block">
              {prop && !VALUELESS_OPERATORS.includes(f.operator) && (
                <FieldValue compact data={data} config={config} prop={prop} kind={kind} filter={f} onChange={(next) => replace(i, next)} />
              )}
            </div>
            <button
              aria-label={t("filter.remove")}
              onClick={() => setFilters(filters.filter((_, j) => j !== i))}
              className="rounded p-1 text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
      <div className="flex items-center">
        <button
          className="flex items-center gap-1 rounded px-2 py-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          onClick={() => properties[0] && setFilters([...filters, newFilter(properties[0], data)])}
        >
          <Plus size={14} /> {t("filter.addRule")}
        </button>
        {filters.length > 0 && (
          <button
            className="ml-auto flex items-center gap-1 rounded px-2 py-1 text-neutral-500 hover:bg-neutral-100 hover:text-red-600 dark:hover:bg-neutral-800"
            onClick={onDeleteAll}
          >
            <Trash2 size={14} /> {t("filter.deleteAdvanced")}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------- Values ----------

function FieldValue({
  prop,
  kind,
  filter,
  onChange,
  compact,
  data,
  config,
}: {
  prop: FilterField;
  kind: FilterKind;
  filter: ViewFilter;
  onChange: (filter: ViewFilter) => void;
  compact?: boolean;
  data: DatabaseData;
  /** Of the view: what else it is filtered on says which options are offered. */
  config: ViewConfig;
}) {
  // Categories stay in a filter whose column is no status any more: a value takes their place.
  const setValue = (value: ViewFilter["value"]) => {
    const { categories: _, ...rest } = filter;
    onChange({ ...rest, value });
  };
  if (prop.type === "blocked") return null;
  if (prop.type === "page_type") return <PageTypeValue data={data} value={filter.value} onChange={setValue} />;
  if (prop.type === "relation" && isExactFilter(filter)) return <RowsValue data={data} prop={prop} filter={filter} onChange={onChange} compact={compact} />;
  if (prop.type === "status") return <StatusValue data={data} config={config} prop={prop} filter={filter} onChange={onChange} />;
  const value = <FilterValue data={data} config={config} prop={prop} kind={kind} filter={filter} onChange={setValue} compact={compact} />;
  if (prop.type !== "relation") return value;
  return (
    <>
      {value}
      <MakeExact prop={prop} filter={filter} onChange={onChange} />
    </>
  );
}

/** The rows a relation is filtered on. In a row of the advanced filter: their names, with the list in a menu. */
function RowsValue({
  compact,
  ...picker
}: {
  data: DatabaseData;
  prop: DatabaseProperty;
  filter: ViewFilter;
  onChange: (filter: ViewFilter) => void;
  compact?: boolean;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const list = <RowsPicker {...picker} />;
  if (!compact) return list;
  const names = (picker.filter.rowIds ?? []).map((id) => rowName(id, picker.data)).join(", ");
  return (
    <>
      <button
        type="button"
        aria-label={names ? `${t("filter.value")}: ${names}` : t("filter.value")}
        aria-haspopup="listbox"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        className={`${control} flex w-full items-center gap-1.5 text-left`}
      >
        <span className="truncate">{names || t("common.choose")}</span>
        <ChevronDown size={12} className="ml-auto shrink-0" />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} width={280}>
          {list}
        </Popover>
      )}
    </>
  );
}

function PageTypeValue({ data, value, onChange }: { data: DatabaseData; value?: ViewFilter["value"]; onChange: (value: string) => void }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const capabilities = useCapabilities();
  const options = [
    ...new Set([
      "document",
      ...capabilities.creatable,
      ...data.rows.map((row) => row.pageType ?? "document"),
      ...(typeof value === "string" && value ? [value] : []),
    ]),
  ];
  return (
    <>
      <button
        type="button"
        aria-label={t("filter.value")}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        className={`${control} flex w-full items-center gap-1.5 text-left`}
      >
        {value ? (
          <>
            <PageTypeIcon type={String(value)} className="size-3.5 shrink-0" />
            <span className="truncate">{filterTypeLabel(String(value))}</span>
          </>
        ) : (
          t("common.choose")
        )}
        <ChevronDown size={12} className="ml-auto shrink-0" />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} width={205}>
          <div role="menu" aria-label={t("filter.pageType")}>
            {options.map((type, i) => (
              <button
                key={type}
                type="button"
                role="menuitemradio"
                aria-checked={value === type}
                autoFocus={i === 0}
                className={menuItem}
                onClick={() => {
                  anchor.focus();
                  setAnchor(null);
                  onChange(type);
                }}
              >
                <PageTypeIcon type={type} className="size-4 shrink-0" />
                <span className="truncate">{filterTypeLabel(type)}</span>
                {value === type && <Check size={14} className="ml-auto shrink-0" />}
              </button>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}

/** Text typed in a filter, saved after a short pause so each key press doesn't save the view. */
function DebouncedInput({ value, onChange, numeric }: { value: string; onChange: (v: string | number | null) => void; numeric?: boolean }) {
  const [text, setText] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const commit = (s: string) => {
    if (!numeric) return onChange(s);
    const n = parseNumberInput(s);
    onChange(n === null || Number.isNaN(n) ? null : n);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <input
      autoFocus
      aria-label={t("filter.value")}
      inputMode={numeric ? "decimal" : undefined}
      value={text}
      placeholder={t("filter.valuePlaceholder")}
      onChange={(e) => {
        setText(e.target.value);
        clearTimeout(timer.current);
        const v = e.target.value;
        timer.current = setTimeout(() => commit(v), 350);
      }}
      onBlur={() => {
        clearTimeout(timer.current);
        commit(text);
      }}
      className={`${control} w-full`}
    />
  );
}

/** The options to filter on: those offered in the view, and the one that is chosen. */
function filterOptions(prop: DatabaseProperty, chosen: unknown, data: DatabaseData, config: ViewConfig) {
  const offered = new Set(
    offeredOptions(prop, offersOfView({ properties: data.properties, rows: data.rows, me: getSessionUser()?.id, page: data.linked?.pageId, within: data.linked?.section?.within }, config)).map(
      ({ id }) => id,
    ),
  );
  const options = orderedOptions(prop).filter(({ id }) => offered.has(id) || id === chosen);
  const apart = toldApart(options, data);
  return options.map(({ id, name }) => ({ value: id, label: apart.has(id) ? `${name} (${apart.get(id)})` : name }));
}

const CATEGORIES = "$";

/** A status to filter on, or a category: whichever status of it a row has. */
function StatusValue({ data, config, prop, filter, onChange }: { data: DatabaseData; config: ViewConfig; prop: DatabaseProperty; filter: ViewFilter; onChange: (filter: ViewFilter) => void }) {
  const { categories, value, ...condition } = filter;
  const keyOf = (set: StatusGroup[]) => CATEGORIES + set.join();
  const sets = filterCategories(prop, categories);
  const chosen = categories && sets.find((set) => sameCategories(set, categories));
  const choose = (key: string) => {
    const set = sets.find((one) => keyOf(one) === key);
    onChange(set ? { ...condition, categories: set } : { ...condition, value: key || null });
  };
  return (
    <select aria-label={t("filter.value")} value={chosen ? keyOf(chosen) : String(value ?? "")} onChange={(e) => choose(e.target.value)} className={`${control} w-full`}>
      <option value="">{t("common.choose")}</option>
      {filterOptions(prop, value, data, config).map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
      {sets.map((set) => (
        <option key={keyOf(set)} value={keyOf(set)}>
          {categoriesLabel(set)}
        </option>
      ))}
    </select>
  );
}

function FilterValue({
  data,
  config,
  prop,
  kind,
  filter,
  onChange,
  compact,
}: {
  data: DatabaseData;
  config: ViewConfig;
  prop: DatabaseProperty;
  kind: FilterKind;
  filter: ViewFilter;
  onChange: (v: string | number | null) => void;
  /** In a row of the advanced filter: no calendar. */
  compact?: boolean;
}) {
  const users = useUserDirectory();
  const value = filter.value ?? "";
  const select = (options: { value: string; label: string }[]) => (
    <select aria-label={t("filter.value")} value={String(value)} onChange={(e) => onChange(e.target.value || null)} className={`${control} w-full`}>
      <option value="">{t("common.choose")}</option>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );

  if (kind === "select" || kind === "multi_select") return select(filterOptions(prop, value, data, config));
  if (kind === "people") return select([{ value: "me", label: t("filter.me") }, ...(users.data ?? []).map((u) => ({ value: u.id, label: u.name }))]);
  if (kind === "date") {
    if (filter.operator === "within") return <RelativeDateValue value={filter.value} onChange={onChange} compact={compact} />;
    if (filter.operator === "between") return <DateRangeValue value={filter.value} onChange={onChange} compact={compact} />;
    return <SingleDateValue value={filter.value} onChange={onChange} compact={compact} />;
  }
  return (
    <DebouncedInput
      key={`${filter.propertyId} ${NUMBER_OPERATORS.includes(filter.operator)}`}
      value={String(value)}
      numeric={kind === "number" || (kind === "key" && NUMBER_OPERATORS.includes(filter.operator))}
      onChange={onChange}
    />
  );
}

/** "Is", "is before"…: a day, or a day that moves with today (tomorrow, a week ago…). */
function SingleDateValue({ value, onChange, compact }: { value: ViewFilter["value"]; onChange: (v: string | null) => void; compact?: boolean }) {
  const relative = isRelativeDate(value);
  const day = isDay(value) ? value : null;
  const today = localDay(new Date());
  return (
    <div className="space-y-1.5">
      <div className="flex gap-1">
        <select
          aria-label={t("filter.value")}
          value={relative ? String(value) : day ? "exact" : ""}
          onChange={(e) => onChange(e.target.value === "exact" ? (day ?? today) : e.target.value || null)}
          className={`${control} min-w-0 flex-1`}
        >
          {!relative && !day && <option value="">{t("common.choose")}</option>}
          {RELATIVE_DATES.map((r) => (
            <option key={r} value={r}>
              {relativeDateLabel(r)}
            </option>
          ))}
          <option value="exact">{t("filter.exactDate")}</option>
        </select>
        {compact && day && (
          <input
            type="date"
            aria-label={t("filter.exactDate")}
            value={day}
            onChange={(e) => onChange(e.target.value || null)}
            className={`${control} min-w-0 flex-1`}
          />
        )}
      </div>
      {!compact && <MiniCalendar key={relative ? String(value) : "exact"} start={relative ? resolveRelativeDay(String(value)) : day} onPick={onChange} />}
    </div>
  );
}

function resolveRelativeDay(value: string): string {
  const now = new Date();
  const shift = (days: number, months = 0) => localDay(new Date(now.getFullYear(), now.getMonth() + months, now.getDate() + days));
  switch (value) {
    case "tomorrow":
      return shift(1);
    case "yesterday":
      return shift(-1);
    case "one_week_ago":
      return shift(-7);
    case "one_week_from_now":
      return shift(7);
    case "one_month_ago":
      return shift(0, -1);
    case "one_month_from_now":
      return shift(0, 1);
    default:
      return shift(0);
  }
}

/** "Is between": a first day, then a last day, picked on the calendar (or typed). */
function DateRangeValue({ value, onChange, compact }: { value: ViewFilter["value"]; onChange: (v: string | null) => void; compact?: boolean }) {
  const [start, end] = rangeParts(value);
  const set = (a: string | null, b: string | null) => onChange(a && b ? formatDateRange(a, b) : a || b ? `${a ?? b}/` : null);
  if (compact)
    return (
      <div className="flex items-center gap-1">
        <input
          type="date"
          aria-label={t("filter.start")}
          value={isDay(start) ? start : ""}
          onChange={(e) => set(e.target.value || null, end)}
          className={`${control} min-w-0 flex-1`}
        />
        <span className="text-neutral-400">→</span>
        <input
          type="date"
          aria-label={t("filter.end")}
          value={isDay(end) ? end : ""}
          onChange={(e) => set(start, e.target.value || null)}
          className={`${control} min-w-0 flex-1`}
        />
      </div>
    );
  const picking = !start || !!end ? "start" : "end";
  const field = (label: string, day: string | null, on: boolean) => (
    <div
      className={`min-w-0 flex-1 rounded-md border px-2 py-1 transition-colors duration-150 ${
        on ? "border-blue-400 ring-2 ring-blue-500/20 dark:border-blue-500" : "border-neutral-200 dark:border-neutral-700"
      }`}
    >
      <div className="text-[10px] uppercase tracking-wide text-neutral-400">{label}</div>
      <div className={`truncate ${day ? "" : "text-neutral-400"}`}>{day ? dateLabel(day) : "—"}</div>
    </div>
  );
  return (
    <div className="space-y-1.5">
      <div className="flex items-stretch gap-1.5">
        {field(t("filter.start"), start, picking === "start")}
        {field(t("filter.end"), end, picking === "end")}
      </div>
      <MiniCalendar
        start={start && isDay(start) ? start : start ? resolveRelativeDay(start) : null}
        end={end && isDay(end) ? end : end ? resolveRelativeDay(end) : null}
        range
        onPick={(day) => (picking === "start" ? onChange(`${day}/`) : set(start, day))}
      />
      <p className="px-0.5 text-xs text-neutral-500" aria-live="polite">
        {picking === "start" ? t("filter.pickStart") : t("filter.pickEnd")}
      </p>
    </div>
  );
}

/** "Is relative to today": this week, the past 7 days, the next 2 months… */
function RelativeDateValue({ value, onChange, compact }: { value: ViewFilter["value"]; onChange: (v: string) => void; compact?: boolean }) {
  const period = parseRelativePeriod(value) ?? { direction: "this", count: 1, unit: "week" };
  const set = (patch: Partial<RelativePeriod>) => onChange(formatRelativePeriod({ ...period, ...patch }));
  const [countText, setCountText] = useState(String(period.count));
  const bounds = relativePeriodBounds(formatRelativePeriod(period));
  return (
    <div className="space-y-1.5">
      <div className="flex gap-1">
        <select
          aria-label={t("filter.dirLabel")}
          value={period.direction}
          onChange={(e) => set({ direction: e.target.value as RelativePeriod["direction"] })}
          className={`${control} min-w-0 flex-1 font-medium`}
        >
          {RELATIVE_DIRECTIONS.map((d) => (
            <option key={d} value={d}>
              {t(`filter.dir.${d}` as MessageKey)}
            </option>
          ))}
        </select>
        {period.direction !== "this" && (
          <input
            type="number"
            min={1}
            max={999}
            inputMode="numeric"
            aria-label={t("filter.count")}
            value={countText}
            onChange={(e) => {
              setCountText(e.target.value);
              const n = Math.round(Number(e.target.value));
              if (n >= 1 && n <= 999) set({ count: n });
            }}
            onBlur={() => setCountText(String(period.count))}
            className={`${control} w-14`}
          />
        )}
        <select
          aria-label={t("filter.unitLabel")}
          value={period.unit}
          onChange={(e) => set({ unit: e.target.value as RelativePeriod["unit"] })}
          className={`${control} min-w-0 flex-1`}
        >
          {RELATIVE_UNITS.map((u) => (
            <option key={u} value={u}>
              {t(`filter.unit.${u}` as MessageKey, { count: period.direction === "this" ? 1 : period.count })}
            </option>
          ))}
        </select>
      </div>
      {!compact && bounds && (
        <>
          <MiniCalendar key={formatRelativePeriod(period)} start={bounds[0]} end={bounds[1]} range />
          <p className="border-t border-neutral-200 px-0.5 pt-1.5 text-xs text-neutral-500 dark:border-neutral-700">{t("filter.followsToday")}</p>
        </>
      )}
    </div>
  );
}

// ---------- Calendar ----------

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A month of days, from the first day of the week (Monday or Sunday, see Administration). Shows a day or a range; picks days when onPick is given. */
function MiniCalendar({ start, end, range, onPick }: { start?: string | null; end?: string | null; range?: boolean; onPick?: (day: string) => void }) {
  const today = localDay(new Date());
  const [month, setMonth] = useState(() => (start ?? today).slice(0, 7));
  const [slide, setSlide] = useState(0);
  const [hover, setHover] = useState<string | null>(null);
  const [y, m] = month.split("-").map(Number) as [number, number];
  const first = new Date(y, m - 1, 1);
  const offset = daysIntoWeek(first);
  const days = Array.from({ length: 42 }, (_, i) => localDay(new Date(y, m - 1, 1 - offset + i)));
  const go = (delta: number) => {
    setSlide(delta);
    setMonth(localDay(new Date(y, m - 1 + delta, 1)).slice(0, 7));
  };
  // While the end of a range is being picked, the hovered day previews it.
  const previewEnd = range && start && !end && onPick ? hover : null;
  const lastDay = end ?? previewEnd;
  const [lo, hi] = start && lastDay ? ([start, lastDay].sort() as [string, string]) : [start ?? null, start ?? null];
  // 1 January 2024 was a Monday.
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    capitalize(new Date(2024, 0, 1 + i - (weekStartDay() === 0 ? 1 : 0)).toLocaleDateString(intlLocale(), { weekday: "short" }).replace(".", "").slice(0, 2)),
  );

  return (
    <div className="select-none" onMouseLeave={() => setHover(null)}>
      <div className="flex items-center justify-between px-1 py-1">
        <span className="font-semibold">{capitalize(first.toLocaleDateString(intlLocale(), { month: "short", year: "numeric" }).replace(".", ""))}</span>
        <div className="flex items-center gap-0.5 text-neutral-500">
          <button aria-label={t("filter.prevMonth")} onClick={() => go(-1)} className="rounded p-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <ChevronLeft size={15} />
          </button>
          <button aria-label={t("filter.nextMonth")} onClick={() => go(1)} className="rounded p-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <ChevronRight size={15} />
          </button>
        </div>
      </div>
      <div className="grid grid-cols-7 text-center text-xs text-neutral-400">
        {weekdays.map((d) => (
          <div key={d} className="py-1">
            {d}
          </div>
        ))}
      </div>
      <div key={month} className="nt-slide grid grid-cols-7 gap-y-0.5 text-center" style={{ "--nt-slide": `${slide * 14}px` } as CSSProperties}>
        {days.map((d) => {
          const inMonth = d.slice(0, 7) === month;
          const edge = d === lo || d === hi;
          const inside = !!lo && !!hi && d > lo && d < hi;
          const band = !!lo && !!hi && lo !== hi && (inside || edge);
          return (
            <div
              key={d}
              className={`${band ? "bg-blue-50 dark:bg-blue-500/15" : ""} ${band && d === lo ? "rounded-l-md" : ""} ${band && d === hi ? "rounded-r-md" : ""}`}
            >
              <button
                type="button"
                disabled={!onPick}
                aria-label={formatDateString(d)}
                aria-pressed={edge}
                onClick={() => onPick?.(d)}
                onMouseEnter={() => setHover(d)}
                className={`h-8 w-full rounded-md text-sm transition-colors duration-100 ${
                  edge
                    ? "bg-blue-600 font-medium text-white"
                    : `${inMonth ? "" : "text-neutral-400 dark:text-neutral-600"} ${d === today ? "font-semibold text-blue-600 dark:text-blue-400" : ""} ${onPick ? "hover:bg-neutral-100 dark:hover:bg-neutral-800" : ""}`
                } ${onPick ? "cursor-pointer" : "cursor-default"}`}
              >
                {Number(d.slice(8))}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
