import type { ReactNode } from "react";
import { t, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import type { ShowWhen } from "@nibloft/shared/presentation";
import { useUserDirectory } from "../lib/queries";
import { rowName } from "./Filters";
import { OptionChip } from "./OptionPicker";
import { RowsPicker } from "./RowFilter";

/** Values of a condition: of a section or property of a row's page (ArrangePage), or of an option of a column (OptionConditions). */

export const MAX_VALUES = 500;

/** What a value of a condition is called. */
export function useValueName(data: DatabaseData) {
  const users = useUserDirectory();
  return (property: DatabaseProperty, value: string): string => {
    switch (property.type) {
      case "relation":
        return rowName(value, data);
      case "person":
        return users.data?.find(({ id }) => id === value)?.name ?? data.people[value] ?? t("cell.unknownUser");
      case "checkbox":
        return t(value === "true" ? "arrange.checked" : "arrange.unchecked");
      default:
        return property.config.options?.find(({ id }) => id === value)?.name ?? t("arrange.goneValue");
    }
  };
}

/** The values with which a condition holds, to tick. */
export function WhenValues({
  data,
  property,
  when: { propertyId, isAnyOf },
  onChange,
  fixed,
  gone,
}: {
  data: DatabaseData;
  property: DatabaseProperty;
  when: ShowWhen;
  onChange: (values: string[]) => void;
  /** Rows that can't be taken off here. */
  fixed?: (id: string) => boolean;
  /** What a row is called that was deleted since. */
  gone?: string;
}) {
  const users = useUserDirectory(property.type === "person").data ?? [];
  const nameOf = useValueName(data);
  if (property.type === "relation")
    return (
      <RowsPicker
        data={data}
        prop={property}
        filter={{ propertyId, operator: "contains", rowIds: isAnyOf }}
        max={MAX_VALUES}
        fixed={fixed}
        gone={gone}
        onChange={({ rowIds = [] }) => onChange(rowIds)}
      />
    );
  const toggle = (value: string) => onChange(isAnyOf.includes(value) ? isAnyOf.filter((entry) => entry !== value) : [...isAnyOf, value]);
  const options = property.config.options ?? [];
  const all: { value: string; label: ReactNode }[] =
    property.type === "checkbox"
      ? ["true", "false"].map((value) => ({ value, label: nameOf(property, value) }))
      : property.type === "person"
        ? users.map(({ id, name }) => ({ value: id, label: name }))
        : options.map((option) => ({ value: option.id, label: <OptionChip option={option} status={property.type === "status"} /> }));
  // Those of people who left and of options deleted since stay until they are taken off.
  const others = isAnyOf.filter((value) => !all.some((entry) => entry.value === value)).map((value) => ({ value, label: nameOf(property, value) }));
  return (
    <div className="flex max-h-48 flex-wrap gap-1 overflow-y-auto p-0.5">
      {[...all, ...others].map(({ value, label }) => (
        <label
          key={value}
          className={`flex max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 ${isAnyOf.includes(value) ? "border-blue-500 bg-blue-50 dark:bg-blue-950/40" : "border-neutral-200 dark:border-neutral-700"}`}
        >
          <input
            type="checkbox"
            className="accent-blue-600"
            checked={isAnyOf.includes(value)}
            disabled={!isAnyOf.includes(value) && isAnyOf.length >= MAX_VALUES}
            onChange={() => toggle(value)}
          />
          <span className="min-w-0 truncate">{label}</span>
        </label>
      ))}
    </div>
  );
}
