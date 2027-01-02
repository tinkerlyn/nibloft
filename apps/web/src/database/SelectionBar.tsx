import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Loader2, Pencil, Trash2, X } from "lucide-react";
import { atLeast, t, type CellValue, type DatabaseData, type DatabaseProperty, type DatabaseRow } from "@nibloft/shared";
import { BULK_AUTOMATIONS_TOLD } from "@nibloft/shared/bulk-edit";
import { Button, CancelButton, Modal } from "../components/ui";
import { toast, toastError } from "../components/Toasts";
import { api } from "../lib/api";
import { useCapabilities } from "../lib/capabilities";
import { captureContentAccess } from "../lib/content-access";
import { useUserDirectory } from "../lib/queries";
import { canDuplicateTypes } from "../page-types/type";
import { automationsQuery } from "./Automations";
import { bulkColumns, bulkOptions, mayTryAgain, newBulkChange, resultOf, sendBulkChange, type BulkChange } from "./bulk";
import { DateEditor, PeopleList } from "./Cell";
import { parseNumberInput } from "./format";
import type { useDatabaseActions } from "./hooks";
import { PropertyIcon } from "./icons";
import { OptionPicker } from "./OptionPicker";
import { Popover } from "./Popover";
import { duplicateRows, trashRows } from "./rowActions";
import { mayAddTo } from "./rowRights";
import { backToBox, type RowSelection } from "./selection";

/** Titles named in a result; of the others, how many. */
const NAMED = 50;
const tool = "flex shrink-0 items-center gap-1.5 rounded px-2 py-1 hover:bg-neutral-100 aria-disabled:opacity-50 pointer-coarse:py-2 dark:hover:bg-neutral-800";

interface BarProps {
  data: DatabaseData;
  actions: ReturnType<typeof useDatabaseActions>;
  selection: RowSelection;
  rowHref: (row: DatabaseRow) => string;
}

/**
 * What can be done with the rows selected in a view, at its lower edge: a value for all of them, copies, the trash. What came of
 * a change is said in words, with the rows left as they were and why. A change that broke off is tried again as the same one,
 * which changes nothing twice.
 */
export function SelectionBar({ data, actions, selection, rowHref }: BarProps & { onClose: () => void }) {
  const { rows, hold, clear } = selection;
  const qc = useQueryClient();
  const [panel, setPanel] = useState<{ anchor: HTMLElement; prop: DatabaseProperty | null } | null>(null);
  const [done, setDone] = useState<number | null>(null);
  const [broken, setBroken] = useState<{ change: BulkChange; why: string } | null>(null);
  const [result, setResult] = useState<BulkChange | null>(null);
  const [total, setTotal] = useState(0);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => void (shown.current = false);
  }, []);
  const { own, others } = bulkColumns(data);
  const adds = rows.every((row) => mayAddTo(data, row));
  const { creatable } = useCapabilities(adds);
  const all = new Set(selection.spots().map(({ id }) => id)).size;
  /** Where the focus was in the view before it came to the bar. */
  const before = useRef<HTMLElement | null>(null);
  /** Lets go of all: the bar goes, and the focus, if it was in it, back to where it came from. */
  const leave = (from: HTMLElement) => {
    if (from.contains(document.activeElement)) backToBox(from, before.current);
    clear();
  };
  const closePanel = () => {
    panel?.anchor.focus({ preventScroll: true });
    setPanel(null);
  };

  async function run(change: BulkChange) {
    setBroken(null);
    setTotal(change.rows.length);
    setDone(change.results.length);
    hold(true);
    let failure: unknown;
    try {
      await sendBulkChange(change, setDone);
    } catch (error) {
      failure = error;
    }
    setDone(null);
    const touched = new Set(change.rows.map(({ id }) => id));
    void qc.invalidateQueries({
      predicate: ({ queryKey: [kind, of] }) =>
        kind === "database" || (kind === "database-row" && touched.has(of as string)) || (!!data.partial && kind === "presentation" && of === data.id),
    });
    if (failure !== undefined) {
      if (!shown.current || (!mayTryAgain(failure) && !change.results.length)) {
        hold(false);
        return toastError(failure);
      }
      return setBroken({ change, why: failure instanceof Error ? failure.message : String(failure) });
    }
    say(change);
  }
  /** In a line, or with the rows that were left as they were in a dialog. */
  function say(change: BulkChange) {
    const { refused } = resultOf(change);
    if (refused.length && shown.current) return setResult(change);
    hold(false);
    toast({ text: inWords(change) });
  }

  /** Not `disabled` while a change is under way: the button that has the focus would lose it. */
  const does = (act: (e: MouseEvent<HTMLButtonElement>) => void) => ({
    "aria-disabled": done !== null || undefined,
    onClick: (e: MouseEvent<HTMLButtonElement>) => {
      if (done === null) act(e);
    },
  });
  const column = (prop: DatabaseProperty) => (
    <button key={prop.id} type="button" className={tool} aria-haspopup="dialog" {...does((e) => setPanel({ anchor: e.currentTarget, prop }))}>
      <PropertyIcon type={prop.type} size={14} /> <span className="max-w-32 truncate">{prop.name}</span>
    </button>
  );
  return (
    <>
      <div
        role="toolbar"
        aria-label={t("bulk.label")}
        data-selection-bar
        data-print-hide
        onFocus={({ currentTarget, relatedTarget }) => {
          const view = currentTarget.closest("[data-selectable]");
          if (relatedTarget && !currentTarget.contains(relatedTarget) && view?.contains(relatedTarget)) before.current = relatedTarget as HTMLElement;
        }}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || e.defaultPrevented || done !== null || !e.currentTarget.contains(e.target as Node)) return;
          e.preventDefault();
          leave(e.currentTarget);
        }}
        className="sticky bottom-3 z-20 mx-auto mt-2 flex w-fit max-w-full flex-wrap items-center gap-x-1 rounded-lg border border-neutral-200 bg-white px-2 py-1 text-sm shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
      >
        {broken ? (
          <>
            <span role="alert" className="min-w-0 px-1 wrap-anywhere">
              {broken.why} {t("bulk.stopped", { count: broken.change.results.length, total })}
            </span>
            <button type="button" className={`${tool} font-medium text-blue-600 dark:text-blue-400`} onClick={() => void run(broken.change)}>
              {t("common.tryAgain")}
            </button>
            <button
              type="button"
              className={tool}
              aria-label={t("common.close")}
              onClick={() => {
                const { change } = broken;
                setBroken(null);
                if (change.results.length) say(change);
                else hold(false);
              }}
            >
              <X size={14} />
            </button>
          </>
        ) : (
          <>
            <span role="status" className="flex items-center gap-1.5 px-1 tabular-nums text-neutral-600 dark:text-neutral-300">
              {done !== null && <Loader2 size={14} className="animate-spin" />}
              {done !== null ? t("bulk.changing", { done, total }) : t("table.selected", { count: rows.length })}
            </span>
            {done === null && all > rows.length && (
              <button
                type="button"
                className={`${tool} text-blue-600 dark:text-blue-400`}
                // It goes when all are selected: the focus stays in the bar.
                onClick={(e) => {
                  (e.currentTarget.nextElementSibling as HTMLElement | null)?.focus();
                  selection.all();
                }}
              >
                {t("bulk.all", { count: all })}
              </button>
            )}
            {own.map(column)}
            {others.length > 0 && (
              <button type="button" className={tool} aria-haspopup="menu" {...does((e) => setPanel({ anchor: e.currentTarget, prop: null }))}>
                <Pencil size={14} /> {t("bulk.other")}
              </button>
            )}
            {adds && canDuplicateTypes(rows, creatable) && (
              <button
                type="button"
                className={tool}
                aria-label={t("page.duplicate")}
                title={t("page.duplicate")}
                {...does(() => {
                  clear();
                  void duplicateRows(rows, actions, captureContentAccess(data.id)).catch(toastError);
                })}
              >
                <Copy size={14} />
              </button>
            )}
            <button
              type="button"
              className={`${tool} text-red-600 dark:text-red-400`}
              aria-label={t("page.trash")}
              title={t("page.trash")}
              {...does(() => trashRows(data, rows, actions) && clear())}
            >
              <Trash2 size={14} />
            </button>
            <button type="button" className={tool} aria-label={t("bulk.clear")} title={t("bulk.clear")} {...does((e) => leave(e.currentTarget))}>
              <X size={14} />
            </button>
          </>
        )}
      </div>
      {panel && (
        <Popover anchor={panel.anchor} onClose={closePanel} width={panel.prop?.type === "date" ? 340 : 290}>
          {panel.prop ? (
            <ValuePanel
              key={panel.prop.id}
              data={data}
              prop={panel.prop}
              rows={rows}
              onApply={(value) => {
                closePanel();
                void run(newBulkChange(data.id, rows, { [panel.prop!.id]: value }));
              }}
            />
          ) : (
            <div role="menu" aria-label={t("bulk.other")} className="max-h-80 overflow-y-auto">
              {others.map((prop, at) => (
                <button
                  key={prop.id}
                  type="button"
                  role="menuitem"
                  autoFocus={!at}
                  onClick={() => setPanel({ ...panel, prop })}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 pointer-coarse:min-h-10 dark:hover:bg-neutral-800"
                >
                  <PropertyIcon type={prop.type} size={14} /> <span className="truncate">{prop.name}</span>
                </button>
              ))}
            </div>
          )}
        </Popover>
      )}
      {result && (
        <BulkResultDialog
          change={result}
          rowHref={rowHref}
          onClose={() => {
            setResult(null);
            hold(false);
          }}
        />
      )}
    </>
  );
}

/** "198 rows changed. 2 had this value already." */
function inWords(change: BulkChange): string {
  const { changed, unchanged, refused } = resultOf(change);
  const left = refused.reduce((n, { rows }) => n + rows.length, 0);
  return [
    (changed > 0 || !unchanged) && t("bulk.changed", { count: changed }),
    unchanged > 0 && t("bulk.unchanged", { count: unchanged }),
    left > 0 && t("bulk.refused", { count: left }),
  ]
    .filter(Boolean)
    .join(" ");
}

function BulkResultDialog({ change, rowHref, onClose }: { change: BulkChange; rowHref: BarProps["rowHref"]; onClose: () => void }) {
  return (
    <Modal title={t("bulk.result")} onClose={onClose} trapFocus>
      <div className="space-y-3 text-sm" data-bulk-result>
        <p>{inWords(change)}</p>
        {resultOf(change).refused.map(({ why, rows }) => (
          <section key={why}>
            <h3 className="font-medium">{why}</h3>
            <ul className="mt-1 max-h-48 overflow-y-auto">
              {rows.slice(0, NAMED).map((row) => (
                <li key={row.id} className="truncate">
                  <Link to={rowHref(row as DatabaseRow)} className="text-blue-600 hover:underline dark:text-blue-400">
                    {row.title || t("common.untitled")}
                  </Link>
                </li>
              ))}
              {rows.length > NAMED && <li className="text-neutral-500">{t("bulk.more", { count: rows.length - NAMED })}</li>}
            </ul>
          </section>
        ))}
        <div className="flex justify-end">
          <CancelButton onClose={onClose} label={t("common.close")} />
        </div>
      </div>
    </Modal>
  );
}

/** Chooses one value for all the rows; nothing is changed before the button says for how many. */
function ValuePanel({ data, prop, rows, onApply }: { data: DatabaseData; prop: DatabaseProperty; rows: DatabaseRow[]; onApply: (value: unknown) => void }) {
  const [choice, setChoice] = useState<{ value: CellValue } | null>(null);
  const many = rows.length > BULK_AUTOMATIONS_TOLD;
  // Somebody with a part of the database isn't told which automations there are.
  const reads = atLeast(data.role, "editor") && !data.partial;
  const automations = useQuery({ ...automationsQuery(data.id), enabled: many && reads });
  const watched = automations.data?.filter(({ enabled, trigger }) => enabled && trigger.type === "property_changed" && trigger.propertyId === prop.id).length;
  const options = prop.type === "select" || prop.type === "status" ? bulkOptions(prop, data.properties, rows) : [];
  const picked = options.find(({ value }) => value === choice?.value);
  const choose = (value: CellValue | undefined) => setChoice(value === undefined ? null : { value });
  return (
    <form
      role="dialog"
      aria-label={t("bulk.title", { column: prop.name, count: rows.length })}
      data-bulk-panel
      onSubmit={(e) => {
        e.preventDefault();
        if (choice) onApply(choice.value);
      }}
      className="space-y-2 p-1"
    >
      <p className="px-1 font-medium">{t("bulk.title", { column: prop.name, count: rows.length })}</p>
      {options.length > 0 || prop.type === "select" || prop.type === "status" ? (
        <OptionPicker
          prop={{ ...prop, config: { ...prop.config, options } }}
          multi={false}
          selected={picked ? [picked.id] : []}
          onChange={([id]) => choose(options.find((option) => option.id === id)?.value)}
          note={({ id }) => {
            const without = options.find((option) => option.id === id)?.without;
            return without ? t("bulk.notOffered", { count: without }) : null;
          }}
        />
      ) : prop.type === "person" ? (
        <BulkPeople data={data} rows={rows} selected={(choice?.value as string[] | null) ?? []} onChange={(ids) => choose(ids.length ? ids : undefined)} />
      ) : prop.type === "date" ? (
        // Half a date is none: it isn't taken for an empty one.
        <DateEditor prop={prop} value={null} onChange={(value) => choose((value as CellValue) ?? undefined)} clearable={false} />
      ) : prop.type === "checkbox" ? (
        <div role="radiogroup" aria-label={prop.name}>
          {[true, false].map((value) => (
            <label key={String(value)} className="flex items-center gap-2 rounded px-1 py-1.5 hover:bg-neutral-100 dark:hover:bg-neutral-800">
              <input
                type="radio"
                name="bulk-checkbox"
                autoFocus={value}
                checked={choice?.value === value}
                onChange={() => choose(value)}
                className="accent-blue-600"
              />
              {t(value ? "arrange.checked" : "arrange.unchecked")}
            </label>
          ))}
        </div>
      ) : (
        <PlainValue prop={prop} onChange={choose} />
      )}
      {prop.type !== "checkbox" && (
        <label className="flex items-center gap-2 border-t border-neutral-200 px-1 pt-2 dark:border-neutral-800">
          <input type="checkbox" checked={choice?.value === null} onChange={(e) => choose(e.target.checked ? null : undefined)} className="accent-blue-600" />
          {t("bulk.empty")}
        </label>
      )}
      {!!picked?.without && <Note>{t("bulk.notOfferedNote", { count: picked.without })}</Note>}
      {many && watched !== 0 && <Note>{t(watched ? "bulk.automations" : "bulk.automationsMaybe", { count: rows.length })}</Note>}
      <Button type="submit" disabled={!choice} className="w-full justify-center">
        <Check size={14} /> {t("bulk.apply", { count: rows.length })}
      </Button>
    </form>
  );
}

const Note = ({ children }: { children: ReactNode }) => <p className="px-1 text-xs text-neutral-500">{children}</p>;

/** A text, a number, an address. */
function PlainValue({ prop, onChange }: { prop: DatabaseProperty; onChange: (value: CellValue | undefined) => void }) {
  const number = prop.type === "number" || prop.type === "currency" || prop.type === "percent";
  const [text, setText] = useState("");
  const invalid = number && Number.isNaN(parseNumberInput(text));
  return (
    <>
      <input
        autoFocus
        type={prop.type === "email" ? "email" : prop.type === "phone" ? "tel" : "text"}
        inputMode={number ? "decimal" : undefined}
        aria-label={prop.name}
        aria-invalid={invalid || undefined}
        value={text}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const value = number ? parseNumberInput(next) : next.trim();
          onChange(value === null || value === "" || Number.isNaN(value) ? undefined : value);
        }}
        className={`w-full rounded border bg-transparent px-2 py-1.5 outline-none ${invalid ? "border-red-500" : "border-neutral-200 focus:border-neutral-400 dark:border-neutral-700"}`}
      />
      {invalid && <Note>{t("cell.invalidNumber")}</Note>}
    </>
  );
}

/** Everybody, or where only those who can read a row can be put into it, those who can read any of these. */
function BulkPeople({ data, rows, selected, onChange }: { data: DatabaseData; rows: DatabaseRow[]; selected: string[]; onChange: (ids: string[]) => void }) {
  const limited = !!data.limits?.readers;
  const everybody = useUserDirectory(!limited);
  const project = (row: DatabaseRow) => JSON.stringify(data.accessPropertyId ? (row.values[data.accessPropertyId] ?? null) : null);
  // Who can read a row goes by its project: one of each is asked about.
  const ofEach = limited ? [...new Map(rows.map((row) => [project(row), row.id])).values()] : [];
  const readers = useQueries({
    queries: ofEach.map((rowId) => ({
      queryKey: ["row-people", rowId],
      queryFn: async () => (await api<{ people: { id: string; name: string }[] }>(`/databases/${data.id}/rows/${rowId}/people`)).people,
    })),
  });
  const people = limited ? [...new Map(readers.flatMap(({ data: found }) => found ?? []).map((one) => [one.id, one])).values()] : everybody.data;
  return <PeopleList people={people} selected={selected} one onChange={onChange} />;
}
