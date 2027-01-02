import { useState } from "react";
import { Check, Plus, X } from "lucide-react";
import {
  conditionOfNewOption,
  conditionOfRow,
  hasConditions,
  offeredOptions,
  OPTION_COLORS,
  STATUS_GROUPS,
  orderedOptions,
  statusGroupOf,
  type DatabaseProperty,
  type SelectOption,
  type StatusGroup,
} from "@nibloft/shared";
import type { ShowWhen } from "@nibloft/shared/presentation";
import { OPTION_CLASSES } from "./format";
import { namesOf, notOffered, type ChangeOptions, type OfferedRow } from "./offers";
import { t } from "@nibloft/shared";
import { randomId } from "../lib/browser";

/** The mark of a status: a ring, dashed before it is planned, that fills as work advances, or a cross for what won't be done. */
function StatusDot({ group }: { group: StatusGroup }) {
  if (group === "cancelled") return <X aria-hidden size={10} strokeWidth={3} className="-mx-px shrink-0" />;
  const ring = `border border-current opacity-70 ${group === "backlog" ? "border-dashed" : ""}`;
  return <span aria-hidden className={`size-2 shrink-0 rounded-full ${group === "done" ? "bg-current" : group === "in_progress" ? "bg-current opacity-60" : ring}`} />;
}

/** A status pill has the mark of its category before its name. */
export function OptionChip({ option, status }: { option: SelectOption; status?: boolean }) {
  if (!status) return <span className={`inline-block max-w-full truncate rounded px-1.5 py-0.5 text-xs ${OPTION_CLASSES[option.color]}`}>{option.name}</span>;
  return (
    <span className={`inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-xs ${OPTION_CLASSES[option.color]}`}>
      <StatusDot group={statusGroupOf(option)} />
      <span className="truncate">{option.name}</span>
    </span>
  );
}

export const statusGroupLabel = (g: StatusGroup) => t(`status.group.${g}`);

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/**
 * Choose (or create) one or several options of a select column: those offered in the row, and what it has already. An option
 * made here is offered for what the row is of ("App"), once the column has options for some rows only.
 */
export function OptionPicker({
  prop,
  selected,
  multi,
  onChange,
  onOptions,
  row,
  note,
}: {
  prop: DatabaseProperty;
  selected: string[];
  multi: boolean;
  onChange: (ids: string[]) => void;
  /** Absent: only existing options can be picked (a locked database). */
  onOptions?: ChangeOptions;
  /** Absent: all options are offered. */
  row?: OfferedRow;
  /** Said beside an option. */
  note?: (option: SelectOption) => string | null;
}) {
  const [query, setQuery] = useState("");
  const all = orderedOptions(prop);
  const offered = new Set(offeredOptions(prop, row ?? null).map(({ id }) => id));
  const options = all.filter(({ id }) => offered.has(id) || selected.includes(id));
  const status = prop.type === "status";
  const called = (o: SelectOption) => norm(o.name) === norm(query);
  const filtered = options.filter((o) => norm(o.name).includes(norm(query)));
  const exact = options.find((o) => called(o) && offered.has(o.id)) ?? options.find(called);
  const limited = !!row && hasConditions(prop);
  const mine = limited ? conditionOfNewOption(prop, row.properties, row.values) : undefined;
  const mineName = mine && namesOf(mine, row!);
  // There is one of that name, for other rows.
  const elsewhere = query.trim() && !exact ? all.find((o) => called(o)) : undefined;

  const toggle = (id: string) => {
    if (multi) onChange(selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id]);
    else onChange(selected[0] === id ? [] : [id]);
  };
  const choose = (id: string) => {
    onChange(multi ? [...selected, id] : [id]);
    setQuery("");
  };
  const create = async (when?: ShowWhen) => {
    const o: SelectOption = { ...newOption(query.trim(), prop.config.options ?? []), ...(when && { when }) };
    await onOptions!((now) => [...now, o]);
    choose(o.id);
  };
  /** Offers an option that is there for others here too: for what this row is of, or everywhere when it is of nothing. */
  const offer = async ({ id, when }: SelectOption) => {
    const own = when && conditionOfRow(when.propertyId, row!.properties, row!.values);
    const wider = own ? { ...own, isAnyOf: [...new Set([...when.isAnyOf, ...own.isAnyOf])] } : null;
    await onOptions!((now) => now.map((o) => (o.id === id ? { ...o, when: wider } : o)));
    choose(id);
  };
  const action = (label: string, act: () => Promise<void>, icon = true) => (
    <button
      type="button"
      onClick={() => void act()}
      className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800"
    >
      {icon ? <Plus size={14} className="shrink-0" /> : <span className="w-3.5 shrink-0" />} <span className="min-w-0 break-words">{label}</span>
    </button>
  );
  const name = query.trim();
  const elsewhereFor = elsewhere?.when && conditionOfRow(elsewhere.when.propertyId, row!.properties, row!.values);

  return (
    <div>
      <input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={async (e) => {
          if (e.key !== "Enter" || !name) return;
          e.preventDefault();
          if (exact) toggle(exact.id);
          else if (onOptions) await (elsewhere ? offer(elsewhere) : create(mine));
          setQuery("");
        }}
        placeholder={!onOptions ? t("option.search") : multi ? t("option.searchMany") : t("option.searchOne")}
        className="mb-1 w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      <div className="max-h-64 overflow-y-auto">
        {(status ? STATUS_GROUPS.map((g) => ({ g, list: filtered.filter((o) => statusGroupOf(o) === g) })) : [{ g: null, list: filtered }]).map(
          ({ g, list }) =>
            (!g || list.length > 0) && (
              <div key={g ?? "all"}>
                {g && <p className="px-2 pb-0.5 pt-1.5 text-xs text-neutral-500">{statusGroupLabel(g)}</p>}
                {list.map((o) => {
                  const mark = offered.has(o.id) ? note?.(o) : notOffered(o, row);
                  return (
                    <button
                      key={o.id}
                      type="button"
                      onClick={() => toggle(o.id)}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                    >
                      {mark ? (
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-left">
                          <OptionChip option={o} status={status} />
                          <span className="text-xs text-neutral-500">{mark}</span>
                        </span>
                      ) : (
                        <OptionChip option={o} status={status} />
                      )}
                      {selected.includes(o.id) && <Check size={14} />}
                    </button>
                  );
                })}
              </div>
            ),
        )}
        {name && !exact && onOptions && (
          <>
            {elsewhere &&
              action(
                elsewhereFor
                  ? t("option.offerFor", { name: elsewhere.name, for: namesOf(elsewhereFor, row!) })
                  : t("option.offerEverywhere", { name: elsewhere.name }),
                () => offer(elsewhere),
              )}
            {mine ? (
              <>
                {action(t("option.createFor", { name, for: mineName! }), () => create(mine))}
                {!elsewhere && action(t("option.createForAll", { name }), () => create(), false)}
              </>
            ) : (
              !elsewhere && action(t("option.create", { name }), () => create())
            )}
          </>
        )}
        {!filtered.length && !query && (
          <p className="px-2 py-1 text-neutral-500">
            {!all.length ? t("option.none") : mineName ? t("option.noneOfferedFor", { name: mineName }) : t("option.noneOffered")}
          </p>
        )}
      </div>
    </div>
  );
}

export function newOption(name: string, existing: SelectOption[], group?: StatusGroup): SelectOption {
  return { id: randomId().slice(0, 8), name, color: OPTION_COLORS[(existing.length + 1) % OPTION_COLORS.length], ...(group ? { group } : {}) };
}
