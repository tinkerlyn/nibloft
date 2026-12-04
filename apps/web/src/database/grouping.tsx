import { useCallback, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  canGroupBy,
  canMoveBetweenGroups,
  initialValues,
  groupRows,
  t,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type RowGroup,
  type ViewContext,
} from "@nibloft/shared";
import { OptionChip } from "./OptionPicker";
import type { useDatabaseActions } from "./hooks";

const NONE: string[] = [];

/**
 * The groups of a list, gallery or timeline (as a table's): the rows split by the view's "Group by" column (or, on a
 * board, by its "sub-group" column, the rows of columns), without the empty groups, and which ones are folded.
 * Folding is saved in the view when its settings can be changed, else it only lasts on this screen.
 */
export function useRowGroups({
  data,
  view,
  ctx,
  rows,
  actions,
  viewEditable,
  by = "groupBy",
  exclude,
}: {
  data: DatabaseData;
  view: DatabaseViewInfo;
  ctx: ViewContext;
  rows: DatabaseRow[];
  actions?: ReturnType<typeof useDatabaseActions>;
  viewEditable: boolean;
  by?: "groupBy" | "subGroupBy";
  /** A column the rows can't be grouped by here (a board's columns). */
  exclude?: string;
}) {
  const folded = by === "groupBy" ? "collapsedGroups" : "collapsedSubGroups";
  const id = view.config[by];
  const prop = data.properties.find((p) => p.id === id && p.id !== exclude && canGroupBy(p.type));
  const groups = useMemo(() => (prop ? groupRows(prop, rows, ctx).filter((g) => g.rows.length) : null), [prop, rows, ctx]);
  const [local, setLocal] = useState<{ view: string; keys: string[] } | null>(null);
  const saved = view.config[folded] ?? NONE;
  const keys = viewEditable && actions ? saved : local?.view === view.id ? local.keys : saved;
  const collapsed = useMemo(() => new Set(keys), [keys]);
  const isOpen = useCallback((g: RowGroup) => !collapsed.has(g.key), [collapsed]);
  const toggle = (key: string) => {
    const next = collapsed.has(key) ? keys.filter((k) => k !== key) : [...keys, key];
    if (viewEditable && actions) actions.updateView.mutate({ viewId: view.id, config: { ...view.config, [folded]: next } });
    else setLocal({ view: view.id, keys: next });
  };
  return { prop, groups, isOpen, toggle };
}

/** Values a new row takes to land in a group (when rows can be moved into it), else none. */
export function groupValues(ctx: ViewContext, prop: DatabaseProperty | undefined, key: string): Record<string, CellValue> {
  if (!prop || !canMoveBetweenGroups(prop.type)) return {};
  return initialValues(ctx, {}, { prop, key });
}

/** The title of a group: its arrow (to fold it), its value and how many rows it holds. */
export function GroupHeader({
  group,
  prop,
  open,
  onToggle,
  className = "",
}: {
  group: RowGroup;
  prop: DatabaseProperty;
  open: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={open ? t("table.collapseGroup") : t("table.expandGroup")}
      aria-expanded={open}
      onClick={onToggle}
      data-group-header={group.key}
      className={`flex max-w-full items-center gap-1.5 rounded px-1 py-0.5 hover:bg-neutral-100 dark:hover:bg-neutral-800 ${className}`}
    >
      {open ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
      {group.option ? <OptionChip option={group.option} status={prop.type === "status"} /> : <span className="truncate font-medium">{group.label}</span>}
      <span className="text-xs text-neutral-400">{group.rows.length}</span>
    </button>
  );
}
