import { useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, FileText, Target } from "lucide-react";
import {
  FILTER_MAX_ROWS,
  madeExact,
  offersThisPage,
  onlyTitled,
  t,
  THIS_PAGE,
  withRowToggled,
  type DatabaseData,
  type DatabaseProperty,
  type FoundRow,
  type ViewFilter,
} from "@nibloft/shared";
import { RowGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { rowName } from "./Filters";
import { dbKey } from "./hooks";
import { foundRows, useSettled } from "./rowSearch";

const choice = "flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-neutral-100 disabled:opacity-50 dark:hover:bg-neutral-800";

/** The rows a relation is filtered on: found by their title, kept by their id. */
export function RowsPicker({
  data,
  prop,
  filter,
  onChange,
  max = FILTER_MAX_ROWS,
  fixed,
  gone,
}: {
  data: DatabaseData;
  prop: DatabaseProperty;
  filter: Pick<ViewFilter, "propertyId" | "operator" | "value" | "rowIds">;
  onChange: (f: ViewFilter) => void;
  max?: number;
  /** Chosen rows that can't be taken off here. */
  fixed?: (id: string) => boolean;
  /** What a chosen row is called that isn't there. */
  gone?: string;
}) {
  const qc = useQueryClient();
  const [query, setQuery] = useState("");
  const text = useSettled(query.trim());
  const found = useQuery({ ...foundRows(prop.config.databaseId ?? "", text), placeholderData: keepPreviousData });
  const ids = filter.rowIds ?? [];
  // Listed first as they were when the menu was opened: what is chosen now stays where it is.
  const [listed] = useState(ids);
  // One of the database's own views is shown there too, where there is no page.
  const page = data.linked?.section?.shared ? undefined : data.linked?.pageId;
  // Offered where the view lies on a page that this column can name.
  const thisPage = offersThisPage(page ? data.related[page] : undefined, prop.config.databaseId) || listed.includes(THIS_PAGE);

  const toggle = (id: string, row?: FoundRow) => {
    if (row && prop.config.databaseId) {
      // Its title until the server's next answer brings it.
      const { title, icon, pageType } = row;
      const databaseId = prop.config.databaseId;
      qc.setQueriesData<DatabaseData>(
        { queryKey: dbKey(data.id) },
        (d) => d && { ...d, related: { ...d.related, [id]: { title, icon, pageType, databaseId } } },
      );
    }
    onChange(withRowToggled(filter, id));
  };
  const option = (id: string, row = found.data?.rows.find((r) => r.id === id), key = row?.key ?? Object.values(data.related[id]?.keys ?? {})[0]) => (
    <button
      key={id}
      type="button"
      role="option"
      aria-selected={ids.includes(id)}
      disabled={ids.includes(id) ? fixed?.(id) : ids.length >= max}
      className={choice}
      onClick={() => toggle(id, row)}
    >
      {id === THIS_PAGE ? (
        <Target size={14} className="shrink-0 text-neutral-400" />
      ) : (
        <RowGlyph row={row ?? data.related[id]} fallback={<FileText size={14} className="shrink-0 text-neutral-400" />} />
      )}
      <span className="min-w-0 flex-1 truncate">
        {key && <span className="mr-1.5 text-neutral-500 tabular-nums">{key}</span>}
        {row ? pageTitle(row.title) : gone && !data.related[id] ? gone : rowName(id, data)}
      </span>
      {ids.includes(id) && <Check size={14} className="shrink-0" />}
    </button>
  );
  const first = query.trim() ? [] : [...(thisPage ? [THIS_PAGE] : []), ...listed.filter((id) => id !== THIS_PAGE)];
  const rows = (found.data?.rows ?? []).filter(({ id }) => !first.includes(id));
  return (
    <div>
      <input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("filter.searchRows")}
        aria-label={t("filter.searchRows")}
        className="mb-1 w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      <div className="max-h-64 overflow-y-auto" role="listbox" aria-multiselectable aria-label={t("filter.value")}>
        {first.map((id) => option(id))}
        {rows.map((row) => option(row.id, row))}
      </div>
      {found.isError && <p className="px-2 py-1 text-neutral-500">{t("cell.relatedUnavailable")}</p>}
      {found.data && !rows.length && !first.length && <p className="px-2 py-1 text-neutral-500">{t("cell.noRows")}</p>}
      {found.data?.more && <p className="px-2 py-1 text-xs text-neutral-500">{t("filter.moreRows")}</p>}
    </div>
  );
}

/** Under a filter on a title: names the row, when there is a single one it can mean. The view keeps its rows. */
export function MakeExact({ prop, filter, onChange }: { prop: DatabaseProperty; filter: ViewFilter; onChange: (f: ViewFilter) => void }) {
  const text = String(filter.value ?? "").trim();
  const found = useQuery({ ...foundRows(prop.config.databaseId ?? "", text), enabled: !!text });
  const row = found.data && !found.data.more ? onlyTitled(found.data.rows, text) : undefined;
  if (!row) return null;
  return (
    <button
      type="button"
      className={`${choice} text-blue-600 dark:text-blue-400`}
      onClick={() => onChange(madeExact(filter, row.id))}
    >
      <Target size={14} className="shrink-0" />
      <span className="min-w-0 truncate">{t("filter.makeExact", { title: pageTitle(row.title) })}</span>
    </button>
  );
}
