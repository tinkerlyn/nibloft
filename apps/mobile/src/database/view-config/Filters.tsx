import { useState } from "react";
import { View } from "react-native";
import { colors } from "../../design/tokens";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import {
  BLOCKED_FILTER_ID,
  CLOSED_CATEGORIES,
  dayIn,
  localDay,
  dependencyProps,
  FILTER_OPERATORS_BY_KIND,
  firstOperator,
  isExactFilter,
  madeExact,
  NUMBER_OPERATORS,
  formatDateRange,
  formatRelativePeriod,
  PAGE_TYPE_FILTER_ID,
  PAGE_TYPES,
  parseNumberInput,
  parseRelativePeriod,
  RELATION_OPERATORS,
  relationOperator,
  relationOperatorKey,
  RELATIVE_DATES,
  RELATIVE_DIRECTIONS,
  RELATIVE_UNITS,
  STATUS_GROUPS,
  statusGroupOf,
  VALUELESS_OPERATORS,
  operatorKey,
  offeredOptions,
  offersOfView,
  orderedOptions,
  THIS_PAGE,
  withFilterOperator,
  withRelationOperator,
  type DatabaseProperty,
  type FilterKind,
  type FilterOperator,
  type FoundRow,
  type RelationOperator,
  type RelativePeriod,
  type StatusGroup,
  type ViewConfig,
  type ViewFilter,
} from "../../reuse/database";
import type { ViewEditorOptions } from "../model/types";
import type { Translate } from "../../sidebar/model";
import { toldApart } from "../offers";
import { optionName } from "../schema/options";
import { foreignFilter } from "./command";
import { Action, ChoiceField, Field, Heading, InputDraft, Note, styles, ValueButton, type OpenPicker } from "./controls";
import type { RelatedRows } from "./relatedRows";
import { MakeExact } from "./RowsPicker";

const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

export type FilterSetting = "simpleFilters" | "filters";

/** What a row named by a filter is called. Never its id: one without a title is one the web can't name either, or says so. */
export function rowName(id: string, { related, hiddenRows }: Pick<ViewEditorOptions, "related" | "hiddenRows">, t: Translate): string {
  if (id === THIS_PAGE) return t("filter.thisPage");
  const row = related[id];
  if (row) return row.title.trim() || t("common.untitled");
  return t(hiddenRows.includes(id) ? "filter.hiddenRow" : "mobileView.rowUnnamed");
}

const sameCategories = (a: readonly StatusGroup[], b: readonly StatusGroup[]) => a.length === b.length && a.every((category) => b.includes(category));

/** What a filter on the categories of a status column is on, in the words of the web: "Closed" for the two that close an item. */
export const categoriesLabel = (categories: readonly StatusGroup[], t: Translate): string =>
  sameCategories(categories, CLOSED_CATEGORIES)
    ? t("filter.statusClosed")
    : t("filter.statusCategory", { names: categories.map((category) => t(`status.group.${category}`)).join(", ") });

/** As on the web, the categories a status column has options of, "Closed" once it tells done from cancelled, and what is asked for already. */
export function filterCategories(prop: DatabaseProperty, chosen?: StatusGroup[]): StatusGroup[][] {
  const used = new Set((prop.config.options ?? []).map(statusGroupOf));
  const sets: StatusGroup[][] = STATUS_GROUPS.filter((category) => used.has(category)).map((category) => [category]);
  if (used.has("cancelled")) sets.push([...CLOSED_CATEGORIES]);
  return chosen && !sets.some((set) => sameCategories(set, chosen)) ? [...sets, chosen] : sets;
}

type Props = {
  properties: DatabaseProperty[];
  options: ViewEditorOptions;
  rows: RelatedRows;
  /** Opens the picker of the rows a condition names. */
  openRows: (setting: FilterSetting, index: number) => void;
  /** A row was chosen: its title is kept until the copy brings it. */
  choose: (databaseId: string, row: FoundRow) => void;
  creatable: readonly string[];
  config: ViewConfig;
  today: () => string;
  open: OpenPicker;
  update: (patch: ViewConfig) => void;
  /** Only the conditions that can be combined, under this heading: those for the columns of a board. */
  only?: { heading: string; max: number };
};

export function Filters({ properties, options, rows: source, openRows, choose, creatable, config, today, open, update, only }: Props) {
  const { t, scheme } = useAccountPresentation();
  const [ruleKeys, setRuleKeys] = useState(() => ({
    simpleFilters: (config.simpleFilters ?? []).map((_, index) => index),
    filters: (config.filters ?? []).map((_, index) => index),
  }));
  const pageTypes = [...new Set(["document", ...creatable, ...options.pageTypes])];
  const fields = properties.filter(({ type }) => type !== "button").map(({ id, name }) => ({ id, label: name }));
  if (pageTypes.length > 1 || [...(config.filters ?? []), ...(config.simpleFilters ?? [])].some(({ propertyId }) => propertyId === PAGE_TYPE_FILTER_ID)) {
    fields.push({ id: PAGE_TYPE_FILTER_ID, label: t("filter.pageType") });
  }
  // Only with dependencies: without them there is nothing to be blocked by.
  if (dependencyProps(properties) || [...(config.filters ?? []), ...(config.simpleFilters ?? [])].some(({ propertyId }) => propertyId === BLOCKED_FILTER_ID)) {
    fields.push({ id: BLOCKED_FILTER_ID, label: t("filter.blocked") });
  }
  const kindFor = (id: string): FilterKind =>
    id === PAGE_TYPE_FILTER_ID ? "page_type" : id === BLOCKED_FILTER_ID ? "blocked" : (options.filterKinds[id] ?? "text");
  /** The options a view with these filters can have in its rows, and the one chosen. Those of one name say whose they are. */
  const optionChoices = (prop: DatabaseProperty, chosen: string) => {
    const offered = new Set(offeredOptions(prop, options.offers ? offersOfView({ properties, ...options.offers }, config) : null).map(({ id }) => id));
    const listed = orderedOptions(prop).filter(({ id }) => offered.has(id) || id === chosen);
    // Of a related database, what its options are offered for isn't known here.
    const apart = toldApart(listed, properties, options.offers && options, t);
    return listed.map((option) => ({ id: option.id, label: optionName(option, t) + (apart.has(option.id) ? ` (${apart.get(option.id)})` : "") }));
  };
  const ruleFor = (propertyId: string): ViewFilter => ({
    propertyId,
    operator: firstOperator(
      kindFor(propertyId),
      properties.find(({ id }) => id === propertyId),
    ),
    value: null,
  });
  return (
    <>
      {(only ? (["filters"] as const) : (["simpleFilters", "filters"] as const)).map((setting) => {
        const advanced = setting === "filters";
        const rules = config[setting] ?? [];
        const set = (next: ViewFilter[]) => update({ [setting]: next });
        const keys = ruleKeys[setting];
        const remove = (index: number) => {
          setRuleKeys({ ...ruleKeys, [setting]: keys.filter((_, i) => i !== index) });
          set(rules.filter((_, i) => i !== index));
        };
        const add = (id: string) => {
          setRuleKeys({ ...ruleKeys, [setting]: [...keys, (keys.at(-1) ?? -1) + 1] });
          set([...rules, ruleFor(id)]);
        };
        return (
          <View key={setting} style={styles.content}>
            <Heading>{only?.heading ?? t(advanced ? "filter.advanced" : "view.filter")}</Heading>
            {advanced && rules.length > 1 && (
              <ChoiceField
                label={t("filter.combination")}
                value={config.filterMode ?? "and"}
                open={open}
                options={[
                  { id: "and", label: t("filter.and") },
                  { id: "or", label: t("filter.or") },
                ]}
                change={(id) => update({ filterMode: id === "or" ? "or" : "and" })}
              />
            )}
            {rules.map((rule, index) => {
              const kind = kindFor(rule.propertyId);
              const prop = properties.find(({ id }) => id === rule.propertyId);
              const setRule = (replacement: ViewFilter) => set(rules.map((item, i) => (i === index ? replacement : item)));
              if (foreignFilter(rule)) {
                return (
                  <View key={keys[index]} style={[styles.block, { borderColor: colors.separator[scheme] }]}>
                    <Heading>{t("filter.number", { n: index + 1 })}</Heading>
                    <Note>{[prop?.name, t("mobileView.keptCondition")].filter(Boolean).join(" · ")}</Note>
                    <Action label={t("filter.remove")} press={() => remove(index)} />
                  </View>
                );
              }
              const relation = prop?.type === "relation" ? prop : undefined;
              const choices = advanced ? fields : fields.filter(({ id }) => id === rule.propertyId || !rules.some((item) => item.propertyId === id));
              return (
                <View key={keys[index]} style={[styles.block, { borderColor: colors.separator[scheme] }]}>
                  <Heading>{t("filter.number", { n: index + 1 })}</Heading>
                  <ChoiceField label={t("filter.search")} value={rule.propertyId} options={choices} missing={t("mobileDatabase.deletedProperty")} open={open} change={(id) => setRule(ruleFor(id))} />
                  <ChoiceField
                    label={t("filter.condition")}
                    value={relation ? relationOperator(rule) : rule.operator}
                    options={
                      relation
                        ? RELATION_OPERATORS.map((id) => ({ id, label: t(relationOperatorKey(id, rule.rowIds)) }))
                        : FILTER_OPERATORS_BY_KIND[kind].map((id) => ({ id, label: t(operatorKey(id, rule.rowIds, kind)) }))
                    }
                    open={open}
                    change={(id) => setRule(relation ? withRelationOperator(rule, id as RelationOperator) : withFilterOperator(rule, kind, id as FilterOperator))}
                  />
                  {relation && isExactFilter(rule) && (
                    <ValueButton
                      label={t("filter.value")}
                      value={rule.rowIds?.map((id) => rowName(id, options, t)).join(", ")}
                      press={() => openRows(setting, index)}
                    />
                  )}
                  {/* The column is gone, or is no relation any more: what the condition named can still be read. */}
                  {!relation && rule.rowIds && <Note>{rule.rowIds.map((id) => rowName(id, options, t)).join(", ")}</Note>}
                  {!rule.rowIds && !(relation && isExactFilter(rule)) && !VALUELESS_OPERATORS.includes(rule.operator) && (
                    <FilterValue
                      key={rule.propertyId + ":" + rule.operator}
                      kind={kind}
                      rule={rule}
                      prop={prop}
                      optionChoices={optionChoices}
                      pageTypes={pageTypes}
                      people={options.people}
                      today={today}
                      open={open}
                      change={(value) => {
                        // Categories stay in a filter whose column is no status any more: a value takes their place.
                        const { categories: _, ...rest } = rule;
                        setRule({ ...rest, value });
                      }}
                      chooseCategories={(categories) => setRule({ propertyId: rule.propertyId, operator: rule.operator, categories })}
                    />
                  )}
                  {relation?.config.databaseId && typeof rule.value === "string" && !!rule.value.trim() && (
                    <MakeExact
                      source={source}
                      filter={rule}
                      databaseId={relation.config.databaseId}
                      change={(row) => {
                        choose(relation.config.databaseId!, row);
                        setRule(madeExact(rule, row.id));
                      }}
                    />
                  )}
                  <Action label={t("filter.remove")} press={() => remove(index)} />
                </View>
              );
            })}
            <Action
              label={t(advanced ? "filter.addRule" : "filter.add")}
              disabled={rules.length >= (only?.max ?? 50) || !fields.some(({ id }) => advanced || !rules.some(({ propertyId }) => propertyId === id))}
              press={() => open(t("filter.search"), "", advanced ? fields : fields.filter(({ id }) => !rules.some(({ propertyId }) => propertyId === id)), add)}
            />
          </View>
        );
      })}
    </>
  );
}

function FilterValue({
  kind,
  rule,
  prop,
  optionChoices,
  people,
  pageTypes,
  today,
  open,
  change,
  chooseCategories,
}: {
  kind: FilterKind;
  rule: ViewFilter;
  prop?: DatabaseProperty;
  optionChoices: (prop: DatabaseProperty, chosen: string) => { id: string; label: string }[];
  people: Record<string, string>;
  pageTypes: string[];
  today: () => string;
  open: OpenPicker;
  change: (value: ViewFilter["value"]) => void;
  /** Status columns: whichever option of these categories a row has. */
  chooseCategories: (categories: StatusGroup[]) => void;
}) {
  const { t } = useAccountPresentation();
  const label = t("filter.value");
  const value = rule.value == null ? "" : String(rule.value);
  const choose = (choices: { id: string; label: string }[]) => (
    <ChoiceField label={label} value={value} open={open} options={[{ id: "", label: t("common.choose") }, ...choices]} change={(id) => change(id || null)} />
  );
  if (kind === "people") return choose([{ id: "me", label: t("filter.me") }, ...Object.entries(people).map(([id, label]) => ({ id, label }))]);
  if (kind === "page_type")
    return choose(
      [...new Set([...pageTypes, ...(value ? [value] : [])])].map((id) => ({
        id,
        label: PAGE_TYPES.find((type) => type === id) ? t(`pageType.${id as (typeof PAGE_TYPES)[number]}`) : id,
      })),
    );
  if (prop?.type === "status") {
    const sets = new Map(filterCategories(prop, rule.categories).map((set) => ["$" + set.join(), set]));
    const chosen = rule.categories && [...sets].find(([, set]) => sameCategories(set, rule.categories!))?.[0];
    return (
      <ChoiceField
        label={label}
        value={chosen ?? value}
        open={open}
        options={[
          { id: "", label: t("common.choose") },
          ...optionChoices(prop, value),
          ...[...sets].map(([id, set]) => ({ id, label: categoriesLabel(set, t) })),
        ]}
        change={(id) => {
          const set = sets.get(id);
          if (set) chooseCategories(set);
          else change(id || null);
        }}
      />
    );
  }
  if (kind === "select" || kind === "multi_select")
    return choose(prop ? optionChoices(prop, value) : []);
  if (kind === "date") {
    if (rule.operator === "within") {
      const current = parseRelativePeriod(value) ?? { direction: "this", unit: "week", count: 1 };
      const set = (patch: Partial<RelativePeriod>) => change(formatRelativePeriod({ ...current, ...patch }));
      return (
        <View style={styles.field}>
          <ChoiceField
            label={t("filter.dirLabel")}
            value={current.direction}
            open={open}
            change={(id) => set({ direction: id as RelativePeriod["direction"] })}
            options={RELATIVE_DIRECTIONS.map((id) => ({ id, label: t(`filter.dir.${id}`) }))}
          />
          <ChoiceField
            label={t("filter.unitLabel")}
            value={current.unit}
            open={open}
            change={(id) => set({ unit: id as RelativePeriod["unit"] })}
            options={RELATIVE_UNITS.map((id) => ({ id, label: t(`filter.unit.${id}`, { count: current.count }) }))}
          />
          {current.direction !== "this" && (
            <InputDraft
              label={t("filter.count")}
              keyboardType="number-pad"
              initial={String(current.count)}
              maxLength={3}
              valid={(text) => /^\d+$/.test(text) && !!parseRelativePeriod(`${current.direction}:${text}:${current.unit}`)}
              change={(text) => set({ count: Number(text) })}
            />
          )}
        </View>
      );
    }
    if (rule.operator === "between") {
      const [start = "", end = ""] = value.split("/");
      const set = (a: string, b: string) => change(a && b ? formatDateRange(a, b) : a || b ? `${a}/${b}` : null);
      return (
        <View style={styles.field}>
          <DateField label={t("filter.start")} value={start} today={today} open={open} change={(text) => set(text, end)} />
          <DateField label={t("filter.end")} value={end} today={today} open={open} change={(text) => set(start, text)} />
        </View>
      );
    }
    return <DateField label={label} value={value} today={today} open={open} change={(text) => change(text || null)} />;
  }
  if (kind === "number" || (kind === "key" && NUMBER_OPERATORS.includes(rule.operator)))
    return (
      <InputDraft
        label={label}
        initial={value}
        keyboardType="numbers-and-punctuation"
        placeholder={t("filter.valuePlaceholder")}
        valid={(text) => !text.trim() || Number.isFinite(parseNumberInput(text))}
        change={(text) => change(text.trim() ? parseNumberInput(text) : null)}
      />
    );
  return <Field label={label} value={value} maxLength={500} placeholder={t("filter.valuePlaceholder")} onChangeText={change} />;
}

function DateField({
  label,
  value,
  today,
  open,
  change,
}: {
  label: string;
  value: string;
  today: () => string;
  open: OpenPicker;
  change: (text: string) => void;
}) {
  const { t } = useAccountPresentation();
  const [exact, setExact] = useState(day(value));
  return (
    <View style={styles.field}>
      <ChoiceField
        label={label}
        value={exact ? "exact" : value}
        open={open}
        options={[
          { id: "", label: t("common.choose") },
          ...RELATIVE_DATES.map((id) => ({ id, label: t(`filter.relative.${id}`) })),
          { id: "exact", label: t("filter.exactDate") },
        ]}
        change={(id) => {
          setExact(id === "exact");
          change(id === "exact" ? (day(value) ? value : today()) : id);
        }}
      />
      {exact && (
        <InputDraft
          label={label === t("filter.value") ? t("filter.exactDate") : label}
          initial={value}
          placeholder={t("mobileView.dateFormat")}
          maxLength={10}
          valid={(text) => !text || day(text)}
          change={change}
        />
      )}
    </View>
  );
}

export const editorToday = (timeZone?: string, now = new Date()) => (timeZone ? dayIn(now, timeZone) : localDay(now));
