import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { columnsForOptions, hasConditions, t, type DatabaseData, type DatabaseProperty, type SelectOption } from "@nibloft/shared";
import type { ShowWhen } from "@nibloft/shared/presentation";
import { canControl } from "@nibloft/shared/show-when";
import { namesOf } from "./offers";
import { Popover } from "./Popover";
import { useValueName, WhenValues } from "./WhenValues";

/**
 * In the settings of a column: in which rows each of its options is offered. One column decides for all of them, which keeps it
 * to a list of values per option. Each option is stored with its own (docs/TRACKER_CONTRACTS.md, "Options for some rows only").
 */

/** The column that decides. Another one, or none, takes away what was said. */
export function OfferBy({
  prop,
  data,
  by,
  onChange,
}: {
  prop: DatabaseProperty;
  data: DatabaseData;
  by: string | null;
  onChange: (id: string | null) => void;
}) {
  const columns = columnsForOptions(data.properties, prop.id);
  if (!columns.length && !by) return null;
  const known = columns.some(({ id }) => id === by);
  return (
    <div className="mt-1 border-t border-neutral-200 pt-2 dark:border-neutral-700">
      <label className="block">
        <span className="mb-0.5 block text-xs text-neutral-500">{t("option.offerBy")}</span>
        <select
          className="w-full rounded border border-neutral-200 bg-transparent px-2 py-1 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900"
          value={by ?? ""}
          onChange={(event) => {
            const next = event.target.value || null;
            if (next !== by && (!hasConditions(prop) || confirm(t("option.confirmOfferBy", { name: prop.name })))) onChange(next);
          }}
        >
          <option value="">{t("option.offerByNone")}</option>
          {by && !known && <option value={by}>{data.properties.find(({ id }) => id === by)?.name ?? t("arrange.goneColumn")}</option>}
          {columns.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {by && <p className="mt-1 text-xs text-neutral-500">{t("option.offerHelp")}</p>}
    </div>
  );
}

/** Under an option: what it is offered for, and a list to choose from. */
export function OfferedFor({
  option,
  by,
  data,
  onChange,
}: {
  option: SelectOption;
  by: string;
  data: DatabaseData;
  onChange: (when: ShowWhen | null) => void;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const nameOf = useValueName(data);
  // One set by a tool may depend on another column than the rest.
  const when = option.when ?? { propertyId: by, isAnyOf: [] };
  const column = data.properties.find(({ id }) => id === when.propertyId);
  const people = column?.type === "person" ? Object.fromEntries(when.isAnyOf.map((id) => [id, nameOf(column, id)])) : data.people;
  const names = option.when && (column ? namesOf(when, { ...data, people }) : t("arrange.goneColumn"));
  const text = names ? t("option.offeredFor", { names }) : t("option.offeredForAll");
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-label={`${option.name}: ${text}`}
        title={text}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
        className="flex max-w-full items-center gap-1 rounded px-1 py-0.5 text-left text-xs text-neutral-500 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
        data-offered-for={option.id}
      >
        <span className="min-w-0 truncate">{text}</span>
        <ChevronDown size={11} className="shrink-0" />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} width={280}>
          <div role="group" aria-label={t("option.offeredForLabel", { name: option.name })}>
            <p className="px-1 pb-1 text-xs text-neutral-500">{t("option.offeredForLabel", { name: option.name })}</p>
            {column && canControl(column.type) && (
              <WhenValues
                data={data}
                property={column}
                when={when}
                gone={t("group.none", { name: column.name.toLowerCase() })}
                onChange={(isAnyOf) => onChange(isAnyOf.length ? { ...when, isAnyOf } : null)}
              />
            )}
            {option.when && (
              <button
                type="button"
                className="mt-1 w-full rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
                onClick={() => {
                  setAnchor(null);
                  onChange(null);
                }}
              >
                {t("option.offerForAll")}
              </button>
            )}
          </div>
        </Popover>
      )}
    </>
  );
}
