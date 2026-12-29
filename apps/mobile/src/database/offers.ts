import {
  conditionOfNewOption,
  conditionOfRow,
  hasConditions,
  isOffered,
  offeredOptions,
  orderedOptions,
  type DatabaseProperty,
  type DatabaseRow,
  type SelectOption,
} from "../reuse/database";
import type { ShowWhen } from "../reuse/presentation";
import type { Translate } from "../sidebar/model";
import { normalizeChoice } from "./model/relationChoices";
import type { OfferNames } from "./model/types";
import { optionName } from "./schema/options";

/**
 * Options that are offered for some rows only, where the iPad shows them. What is offered where is decided in
 * `@nibloft/shared` (docs/TRACKER_CONTRACTS.md, "Options for some rows only"); the words are those of
 * apps/web/src/database/offers.tsx.
 */

/** The row that options are chosen for. */
export type OfferRow = OfferNames & { properties: readonly DatabaseProperty[]; values: DatabaseRow["values"] };

/** The row a cell needs to know which options are offered: only in a column where some have a condition. */
export const offersIn = (
  prop: DatabaseProperty,
  properties: readonly DatabaseProperty[],
  values: DatabaseRow["values"],
  { related = {}, people = {} }: Partial<OfferNames>,
): OfferRow | undefined => (hasConditions(prop) ? { properties, values, related, people } : undefined);

/** What a value of a condition is called. A row without a title here is deleted: whatever else this person may not see isn't sent. */
export function offerValueName(column: DatabaseProperty, value: string, { related, people }: OfferNames, t: Translate): string {
  const nothing = t("group.none", { name: column.name.toLowerCase() });
  switch (column.type) {
    case "checkbox":
      return t(value === "true" ? "arrange.checked" : "arrange.unchecked");
    case "relation":
      return related[value] ? related[value].title.trim() || t("common.untitled") : nothing;
    case "person":
      return people[value] ?? t("cell.unknownUser");
    default: {
      const option = column.config.options?.find(({ id }) => id === value);
      return option ? optionName(option, t) : nothing;
    }
  }
}

/** What a condition is about, in words: "App", or "Urgent: checked". Hermes has no `Intl.ListFormat`. */
export function offerNames({ propertyId, isAnyOf }: ShowWhen, properties: readonly DatabaseProperty[], names: OfferNames, t: Translate): string {
  const column = properties.find(({ id }) => id === propertyId);
  if (!column) return t("arrange.goneColumn");
  return isAnyOf
    .map((value) => {
      const name = offerValueName(column, value, names, t);
      return column.type === "checkbox" ? t("option.valueOf", { column: column.name, value: name }) : name;
    })
    .join(", ");
}

/** Said of a value that its row isn't offered any more: "not offered for App". */
export function notOffered(option: Pick<SelectOption, "when">, row: OfferRow | undefined, t: Translate): string | undefined {
  if (!row || !option.when || isOffered(option, row)) return;
  const own = conditionOfRow(option.when.propertyId, row.properties, row.values);
  return own ? t("option.notOfferedFor", { name: offerNames(own, row.properties, row, t) }) : t("option.notOffered");
}

/** What is said beside a cell of the values in it that aren't offered there. */
export function offerMark(prop: DatabaseProperty, row: OfferRow | undefined, t: Translate): string | undefined {
  if (!row) return;
  const held = [row.values[prop.id]].flat();
  const marks = (prop.config.options ?? []).flatMap((option) => (held.includes(option.id) ? (notOffered(option, row, t) ?? []) : []));
  return [...new Set(marks)].join(", ") || undefined;
}

/** Options of the same name, told apart by what they are offered for. */
export function toldApart(
  options: readonly SelectOption[],
  properties: readonly DatabaseProperty[],
  names: OfferNames | undefined,
  t: Translate,
): Map<string, string> {
  if (!names) return new Map();
  const count = new Map<string, number>();
  const called = ({ name }: SelectOption) => (name ?? "").toLowerCase();
  for (const option of options) count.set(called(option), (count.get(called(option)) ?? 0) + 1);
  return new Map(
    options.flatMap((option) => (option.when && count.get(called(option))! > 1 ? [[option.id, offerNames(option.when, properties, names, t)] as const] : [])),
  );
}

/** The options to choose from in a row: those offered there, and what it has already. */
export function optionsToChoose(prop: DatabaseProperty, selected: readonly string[], row: OfferRow | undefined): SelectOption[] {
  const offered = new Set(offeredOptions(prop, row ?? null).map(({ id }) => id));
  // One whose name isn't known here can't be chosen, only be there already.
  return orderedOptions(prop).filter(({ id, name }) => selected.includes(id) || (offered.has(id) && name));
}

/** How an option comes to be chosen that isn't among those offered. `when`: of what the row is, or everywhere without. */
export type NewOption = { kind: "create"; when?: ShowWhen } | { kind: "offer"; id: string; when: ShowWhen | null };
export type OptionAction = { id: "createFor" | "create" | "offer"; title: string; option: NewOption };

/**
 * What can be done with a name typed in a row, the first of them with Return, or the option it stands for already. One of
 * that name that is there for other rows is offered here too: a second one is made only when asked for.
 */
export function optionActions(
  prop: DatabaseProperty,
  selected: readonly string[],
  row: OfferRow,
  text: string,
  t: Translate,
): { exact?: SelectOption; actions: OptionAction[] } {
  const name = text.trim();
  if (!name) return { actions: [] };
  const called = (option: SelectOption) => normalizeChoice((option.name ?? "").trim()) === normalizeChoice(name);
  const shown = optionsToChoose(prop, selected, row);
  const exact = shown.find((option) => called(option) && isOffered(option, row)) ?? shown.find(called);
  if (exact) return { exact, actions: [] };
  const named = (when: ShowWhen) => offerNames(when, row.properties, row, t);
  const mine = conditionOfNewOption(prop, row.properties, row.values);
  const elsewhere = orderedOptions(prop).find(called);
  const actions: OptionAction[] = [];
  if (elsewhere?.when) {
    const own = conditionOfRow(elsewhere.when.propertyId, row.properties, row.values) ?? null;
    actions.push({
      id: "offer",
      title: own ? t("option.offerFor", { name: elsewhere.name, for: named(own) }) : t("option.offerEverywhere", { name: elsewhere.name }),
      option: { kind: "offer", id: elsewhere.id, when: own },
    });
  }
  if (mine) actions.push({ id: "createFor", title: t("option.createFor", { name, for: named(mine) }), option: { kind: "create", when: mine } });
  if (!elsewhere) actions.push({ id: "create", title: t(mine ? "option.createForAll" : "option.create", { name }), option: { kind: "create" } });
  return { actions };
}
