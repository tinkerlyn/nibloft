import {
  conditionOfRow,
  intlLocale,
  isOffered,
  t,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type OptionInput,
  type SelectOption,
} from "@nibloft/shared";
import type { ShowWhen } from "@nibloft/shared/presentation";
import { pageTitle } from "../lib/tree";

/** Options that are offered for some rows only, where a row shows them: see docs/TRACKER_CONTRACTS.md, "Options for some rows only". */

/** The row that options are chosen for, with the names of what it links to. */
export interface OfferedRow extends Pick<DatabaseData, "properties" | "related" | "people"> {
  values: DatabaseRow["values"];
}
/** Changes the options of a column, from those it has now. */
export type ChangeOptions = (change: (options: SelectOption[]) => OptionInput[]) => Promise<unknown>;

const listed = (names: string[], type: "conjunction" | "disjunction" = "conjunction") => new Intl.ListFormat(intlLocale(), { type }).format(names);

/** What a condition is about in this row, in words: "App", or "Urgent: checked". */
export function namesOf({ propertyId, isAnyOf }: ShowWhen, { properties, related, people }: Omit<OfferedRow, "values">): string {
  const column = properties.find(({ id }) => id === propertyId);
  if (!column) return "";
  if (column.type === "checkbox") {
    return listed(isAnyOf.map((value) => t("option.valueOf", { column: column.name, value: t(value === "true" ? "arrange.checked" : "arrange.unchecked") })));
  }
  return listed(
    isAnyOf.map((value) => {
      // A deleted one says so: "No project".
      const nothing = t("group.none", { name: column.name.toLowerCase() });
      if (column.type === "relation") return related[value] ? pageTitle(related[value].title) : nothing;
      if (column.type === "person") return people[value] ?? t("cell.unknownUser");
      return column.config.options?.find(({ id }) => id === value)?.name ?? nothing;
    }),
  );
}

/** Said of a value that its row isn't offered any more: "not offered for App". Null where it is offered. */
export function notOffered(option: SelectOption, row: OfferedRow | undefined): string | null {
  if (!row || !option.when || isOffered(option, row)) return null;
  const own = conditionOfRow(option.when.propertyId, row.properties, row.values);
  const name = own && namesOf(own, row);
  return name ? t("option.notOfferedFor", { name }) : t("option.notOffered");
}

/** Options of the same name, told apart by what they are offered for. */
export function toldApart(options: readonly SelectOption[], names: Omit<OfferedRow, "values">): Map<string, string> {
  const count = new Map<string, number>();
  for (const { name } of options) count.set(name.toLowerCase(), (count.get(name.toLowerCase()) ?? 0) + 1);
  return new Map(options.flatMap((one) => (one.when && count.get(one.name.toLowerCase())! > 1 ? [[one.id, namesOf(one.when, names)] as const] : [])));
}

/** The same options, those of one name next to each other. */
export const sideBySide = (options: readonly SelectOption[]): SelectOption[] => {
  const byName = new Map<string, SelectOption[]>();
  for (const option of options) {
    const name = option.name.toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), option]);
  }
  return [...byName.values()].flat();
};

/** The cells and columns that a cell needs to know which options are offered: only where some have a condition, so that others aren't drawn again. */
export const offeredIn = (prop: DatabaseProperty, properties: DatabaseProperty[], row: Pick<DatabaseRow, "values">) =>
  prop.config.options?.some(({ when }) => when) ? { properties, rowValues: row.values } : {};
