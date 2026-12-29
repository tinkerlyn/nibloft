import { createContext, useContext, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { COMPUTED_TYPES, t, type DatabaseProperty, type MessageKey, type SearchResult } from "@nibloft/shared";
import { api } from "../lib/api";
import { PropertyIcon } from "../database/icons";
import { wholePresentation } from "../database/presentation";
import { HiddenProperties } from "../database/PropertySections";
import { hiddenInDraft, offeredInDraft } from "./draft-columns";
import { pageIcon } from "../lib/icons";

// Fields of the button editor (ButtonEditor.tsx) that quick capture and repeating pages use too. Apart from it, since it
// is loaded with the dialogs and they aren't.

export const inputClass =
  "w-full rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm outline-none focus:border-blue-500 dark:border-neutral-700 dark:bg-neutral-900";

// The text field last focused, so that clicking a variable inserts it there.
export const InsertContext = createContext<{ focus: (insert: (text: string) => void) => void; insert: (text: string) => void }>({
  focus: () => undefined,
  insert: () => undefined,
});

/** A text that may hold variables: clicking a variable below inserts it where the cursor is. */
export function TemplateInput({
  value,
  onChange,
  multiline,
  placeholder,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  multiline?: boolean;
  placeholder?: string;
  label: string;
}) {
  const { focus } = useContext(InsertContext);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  // Variables are inserted later, after other changes: always into the latest text, through the latest callback.
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const onFocus = () =>
    focus((text) => {
      const el = ref.current;
      const current = latest.current.value;
      const start = el?.selectionStart ?? current.length;
      const end = el?.selectionEnd ?? current.length;
      latest.current.onChange(current.slice(0, start) + text + current.slice(end));
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(start + text.length, start + text.length);
      });
    });
  const props = {
    ref,
    value,
    placeholder,
    "aria-label": label,
    className: inputClass,
    onFocus,
    onChange: (e: { target: { value: string } }) => onChange(e.target.value),
  };
  return multiline ? <textarea rows={3} {...props} /> : <input {...props} />;
}

const VALUE_HINTS: Partial<Record<DatabaseProperty["type"], MessageKey>> = {
  date: "button.hint.date",
  checkbox: "button.hint.checkbox",
  select: "button.hint.select",
  status: "button.hint.select",
  multi_select: "button.hint.multiSelect",
  person: "button.hint.person",
  relation: "button.hint.relation",
};

/** A text per column: what the step writes there (empty leaves the cell as it is). */
export function ColumnValues({
  properties,
  newRowOf,
  values,
  onChange,
}: {
  properties: DatabaseProperty[];
  /** The values are for a new row of this database: columns that its page wouldn't show with them aren't asked for. */
  newRowOf?: string;
  values: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
}) {
  const arranged = useQuery({ ...wholePresentation(newRowOf ?? ""), ...(!newRowOf && { enabled: false }) }).data?.document;
  const [all, setAll] = useState(false);
  const editable = properties.filter((p) => !COMPUTED_TYPES.includes(p.type) && p.type !== "file");
  const hidden = hiddenInDraft(newRowOf ? arranged : null, properties, values);
  const field = (p: DatabaseProperty) => {
    const hint = VALUE_HINTS[p.type];
    // For a row that is there already, any: which row it will be isn't known.
    const offered = newRowOf ? offeredInDraft(p, properties, values) : (p.config.options ?? []);
    const options = [...new Set(offered.map((o) => o.name))].join(", ");
    return (
      <div key={p.id} className="flex items-start gap-2">
        <span className="flex w-28 shrink-0 items-center gap-1 truncate pt-1.5 text-xs text-neutral-600 sm:w-36 dark:text-neutral-400">
          <PropertyIcon type={p.type} size={12} /> <span className="truncate">{p.name}</span>
        </span>
        <div className="min-w-0 flex-1">
          <TemplateInput
            label={p.name}
            value={values[p.id] ?? ""}
            placeholder={hint ? `${t(hint)}${options ? ` : ${options}` : ""}` : undefined}
            onChange={(v) => {
              const next = { ...values };
              if (v) next[p.id] = v;
              else delete next[p.id];
              onChange(next);
            }}
          />
        </div>
      </div>
    );
  };
  const below = editable.filter((p) => hidden.has(p.id));
  return (
    <div className="space-y-1.5" data-column-values>
      {editable.filter((p) => !hidden.has(p.id)).map(field)}
      <HiddenProperties count={below.length} open={all} onToggle={() => setAll(!all)}>
        {below.map(field)}
      </HiddenProperties>
    </div>
  );
}

/** Picks a page by searching for it. */
export function PagePicker({
  value,
  onChange,
  emptyLabel,
  documentsOnly = false,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  emptyLabel: string;
  documentsOnly?: boolean;
}) {
  const [query, setQuery] = useState("");
  const current = useQuery({
    queryKey: ["page", value],
    queryFn: async () => (await api<{ page: { id: string; title: string; icon: string | null } }>(`/pages/${value}`)).page,
    enabled: !!value,
  });
  const results = useQuery({
    queryKey: ["page-picker", query, documentsOnly],
    queryFn: async () =>
      (await api<{ results: SearchResult[] }>(`/search?q=${encodeURIComponent(query)}&limit=8`)).results.filter(
        (r) => r.kind !== "row" && (!documentsOnly || r.kind === "database" || r.pageType === "document"),
      ),
    enabled: query.trim().length > 0,
  });
  return (
    <div className="space-y-1" data-page-picker>
      <div className="flex items-center gap-2 text-sm">
        <span className="min-w-0 flex-1 truncate">
          {value ? (
            <>
              {current.data?.icon && <>{pageIcon(current.data.icon)} </>}
              {current.data?.title || t("common.untitled")}
            </>
          ) : (
            <span className="text-neutral-500">{emptyLabel}</span>
          )}
        </span>
        {value && (
          <button type="button" className="text-xs text-neutral-500 hover:underline" onClick={() => onChange(null)}>
            {t("button.clear")}
          </button>
        )}
      </div>
      <input
        className={inputClass}
        value={query}
        placeholder={t("button.searchPage")}
        aria-label={t("button.searchPage")}
        onChange={(e) => setQuery(e.target.value)}
      />
      {query && (results.data ?? []).length > 0 && (
        <ul className="rounded-md border border-neutral-200 dark:border-neutral-700">
          {results.data!.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                className="block w-full truncate px-2 py-1 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
                onClick={() => {
                  onChange(r.id);
                  setQuery("");
                }}
              >
                {r.icon && <>{pageIcon(r.icon)} </>}
                {r.title || t("common.untitled")}
                {r.path.length > 0 && <span className="ml-1 text-xs text-neutral-500">· {r.path.join(" / ")}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
