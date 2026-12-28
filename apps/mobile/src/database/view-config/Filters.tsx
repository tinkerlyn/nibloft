import { useState } from "react";
import { View } from "react-native";
import { colors } from "../../design/tokens";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import {
  BLOCKED_FILTER_ID,
  dayIn,
  localDay,
  FILTER_OPERATORS_BY_KIND,
  NUMBER_OPERATORS,
  formatDateRange,
  formatRelativePeriod,
  PAGE_TYPE_FILTER_ID,
  PAGE_TYPES,
  parseNumberInput,
  parseRelativePeriod,
  RELATIVE_DATES,
  RELATIVE_DIRECTIONS,
  RELATIVE_UNITS,
  VALUELESS_OPERATORS,
  operatorKey,
  orderedOptions,
  THIS_PAGE,
  withFilterOperator,
  type DatabaseProperty,
  type FilterKind,
  type FilterOperator,
  type RelativePeriod,
  type ViewConfig,
  type ViewFilter,
} from "../../reuse/database";
import type { ViewEditorOptions } from "../model/types";
import { optionName } from "../schema/options";
import { Action, ChoiceField, Field, Heading, InputDraft, Note, styles, type OpenPicker } from "./controls";

const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

type Props = {
  properties: DatabaseProperty[];
  options: ViewEditorOptions;
  creatable: readonly string[];
  config: ViewConfig;
  today: () => string;
  open: OpenPicker;
  update: (patch: ViewConfig) => void;
};

export function Filters({ properties, options, creatable, config, today, open, update }: Props) {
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
  // Made on the web until C2.4 offers it here: read, turned around and removed.
  if ([...(config.filters ?? []), ...(config.simpleFilters ?? [])].some(({ propertyId }) => propertyId === BLOCKED_FILTER_ID)) {
    fields.push({ id: BLOCKED_FILTER_ID, label: t("filter.blocked") });
  }
  const kindFor = (id: string): FilterKind =>
    id === PAGE_TYPE_FILTER_ID ? "page_type" : id === BLOCKED_FILTER_ID ? "blocked" : (options.filterKinds[id] ?? "text");
  const rowName = (id: string) =>
    id === THIS_PAGE ? t("filter.thisPage") : options.related[id] ? options.related[id].title || t("common.untitled") : t("filter.hiddenRow");
  const ruleFor = (propertyId: string): ViewFilter => ({ propertyId, operator: FILTER_OPERATORS_BY_KIND[kindFor(propertyId)][0]!, value: null });
  return (
    <>
      {(["simpleFilters", "filters"] as const).map((setting) => {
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
            <Heading>{t(advanced ? "filter.advanced" : "view.filter")}</Heading>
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
              const choices = advanced ? fields : fields.filter(({ id }) => id === rule.propertyId || !rules.some((item) => item.propertyId === id));
              return (
                <View key={keys[index]} style={[styles.block, { borderColor: colors.separator[scheme] }]}>
                  <Heading>{t("filter.number", { n: index + 1 })}</Heading>
                  <ChoiceField label={t("filter.search")} value={rule.propertyId} options={choices} open={open} change={(id) => setRule(ruleFor(id))} />
                  <ChoiceField
                    label={t("filter.condition")}
                    value={rule.operator}
                    options={FILTER_OPERATORS_BY_KIND[kind].map((id) => ({ id, label: t(operatorKey(id, rule.rowIds, kind)) }))}
                    open={open}
                    change={(id) => setRule(withFilterOperator(rule, kind, id as FilterOperator))}
                  />
                  {/* A filter on exact rows is made on the web: here it can be read, inverted and removed. */}
                  {rule.rowIds && <Note>{rule.rowIds.map(rowName).join(", ")}</Note>}
                  {!rule.rowIds && !VALUELESS_OPERATORS.includes(rule.operator) && (
                    <FilterValue
                      key={rule.propertyId + ":" + rule.operator}
                      kind={kind}
                      rule={rule}
                      prop={prop}
                      pageTypes={pageTypes}
                      people={options.people}
                      today={today}
                      open={open}
                      change={(value) => setRule({ ...rule, value })}
                    />
                  )}
                  <Action label={t("filter.remove")} press={() => remove(index)} />
                </View>
              );
            })}
            <Action
              label={t(advanced ? "filter.addRule" : "filter.add")}
              disabled={rules.length >= 50 || !fields.some(({ id }) => advanced || !rules.some(({ propertyId }) => propertyId === id))}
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
  people,
  pageTypes,
  today,
  open,
  change,
}: {
  kind: FilterKind;
  rule: ViewFilter;
  prop?: DatabaseProperty;
  people: Record<string, string>;
  pageTypes: string[];
  today: () => string;
  open: OpenPicker;
  change: (value: ViewFilter["value"]) => void;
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
  if (kind === "select" || kind === "multi_select")
    return choose(prop ? orderedOptions(prop).map((option) => ({ id: option.id, label: optionName(option, t) })) : []);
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
