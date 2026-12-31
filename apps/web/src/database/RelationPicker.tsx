import { useContext, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, FileText } from "lucide-react";
import { filterText, t, type FoundRow, type RelatedRow } from "@nibloft/shared";
import { holdsOne } from "@nibloft/shared/property-meanings";
import { RowGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import type { CellProps } from "./Cell";
import { nameChosen } from "./hooks";
import { CellLimitsContext } from "./rowRights";
import { rowsToLink, useSettled } from "./rowSearch";

const asFound = (id: string, row: RelatedRow | undefined): FoundRow => ({
  id,
  title: row?.title ?? "",
  icon: row?.icon ?? null,
  pageType: row?.pageType ?? "document",
  key: Object.values(row?.keys ?? {})[0],
});

/** The rows of a relation cell: those it has first, then others by their title or key, some at a time. */
export default function RelationPicker({ prop, value, rowId, databaseId, related = {}, onChange }: CellProps) {
  const qc = useQueryClient();
  const target = prop.config.databaseId ?? "";
  const [query, setQuery] = useState("");
  const text = useSettled(query.trim());
  const found = useQuery({ ...rowsToLink(target, text, { rowId, propertyId: prop.id }), placeholderData: keepPreviousData });
  const selected = (value as string[] | null) ?? [];
  // Listed first as they were when it was opened: what is chosen or taken away now stays where it is.
  const [listed] = useState(selected);
  const [chosen, setChosen] = useState<Record<string, FoundRow>>({});

  const wanted = filterText(query);
  const first = [...new Set([...listed, ...selected])]
    .map((id) => chosen[id] ?? asFound(id, related[id]))
    .filter(({ title, key }) => !wanted || [pageTitle(title), key ?? ""].some((name) => filterText(name).includes(wanted)));
  const others = (found.data?.rows ?? []).filter(({ id }) => !first.some((row) => row.id === id));
  // Without a text, a row chosen now keeps its place among those found.
  const early = wanted ? first : first.filter(({ id }) => listed.includes(id));
  const rows = [...early, ...(found.data?.rows ?? []).filter(({ id }) => !early.some((row) => row.id === id))];

  // An entry that isn't theirs to take out: others can be added, or take its place.
  const kept = !!useContext(CellLimitsContext)?.kept?.includes(prop.id);
  const choose = (row: FoundRow) => {
    if (selected.includes(row.id)) return kept ? undefined : onChange({ remove: [row.id] });
    setChosen((now) => ({ ...now, [row.id]: row }));
    if (databaseId) nameChosen(qc, databaseId, rowId, target, row);
    onChange(holdsOne(prop) ? [row.id] : { add: [row.id] });
  };
  return (
    <div>
      <input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("links.search")}
        aria-label={t("links.search")}
        className="mb-1 w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      <div className="max-h-64 overflow-y-auto" role="listbox" aria-multiselectable={!holdsOne(prop)} aria-label={prop.name}>
        {rows.map((row) => (
          <button
            key={row.id}
            type="button"
            role="option"
            aria-selected={selected.includes(row.id)}
            disabled={kept && selected.includes(row.id)}
            onClick={() => choose(row)}
            className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left enabled:hover:bg-neutral-100 dark:enabled:hover:bg-neutral-800"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <RowGlyph row={row} fallback={<FileText size={14} className="shrink-0 text-neutral-400" />} />
              {row.key && <span className="shrink-0 tabular-nums text-neutral-500">{row.key}</span>}
              <span className="truncate">{pageTitle(row.title)}</span>
            </span>
            {selected.includes(row.id) && <Check size={14} className="shrink-0" />}
          </button>
        ))}
      </div>
      {found.isError && <p className="px-2 py-1 text-neutral-500">{t("cell.relatedUnavailable")}</p>}
      {found.data && !rows.length && <p className="px-2 py-1 text-neutral-500">{t("cell.noRows")}</p>}
      {found.data?.more && others.length > 0 && <p className="px-2 py-1 text-xs text-neutral-500">{t("filter.moreRows")}</p>}
    </div>
  );
}
