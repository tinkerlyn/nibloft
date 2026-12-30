import { useCallback, useMemo, useRef, useState, type DragEvent } from "react";
import { ChevronDown, ChevronRight, GripVertical } from "lucide-react";
import {
  canGroupBy,
  canMoveBetweenGroups,
  categoryOfGroup,
  initialValues,
  groupRows,
  groupsByCategory,
  moveGroup,
  t,
  type CellValue,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseRow,
  type DatabaseViewInfo,
  type RelatedGroupRows,
  type RowGroup,
  type ViewConfig,
  type ViewContext,
} from "@nibloft/shared";
import { RowGlyph } from "../lib/icons";
import { OptionChip } from "./OptionPicker";
import type { useDatabaseActions } from "./hooks";

const NONE: string[] = [];

/**
 * The groups of a list, gallery or timeline (as a table's): the rows split by the view's "Group by" column (or, on a
 * board, by its "sub-group" column, the rows of columns), without the empty groups (unless `related` asks for those of a
 * relation), in the view's order, and which ones
 * are folded. Folding is saved in the view when its settings can be changed, else it only lasts on this screen.
 * Groups are moved by hand (`move`) only when the view's settings can be changed.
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
  related,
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
  related?: RelatedGroupRows;
}) {
  const folded = by === "groupBy" ? "collapsedGroups" : "collapsedSubGroups";
  const ordered = by === "groupBy" ? "groupOrder" : "subGroupOrder";
  const id = view.config[by];
  const prop = data.properties.find((p) => p.id === id && p.id !== exclude && canGroupBy(p.type));
  const order = view.config[ordered];
  const byCategory = groupsByCategory(prop, view.config, by);
  const groups = useMemo(
    () => (prop ? groupRows(prop, rows, ctx, order, related, null, byCategory).filter((g) => g.rows.length || (related?.empty && g.key)) : null),
    [prop, rows, ctx, order, related, byCategory],
  );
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
  const move =
    viewEditable && actions && groups
      ? (key: string, target: string, after: boolean) => saveGroupOrder(actions, view, ordered, groups, key, target, after)
      : undefined;
  return { prop, groups, isOpen, toggle, move };
}

/** Saves the order of a view's groups once one of them (`key`) is dropped before or after another. */
export function saveGroupOrder(
  actions: ReturnType<typeof useDatabaseActions>,
  view: DatabaseViewInfo,
  field: "groupOrder" | "subGroupOrder",
  groups: RowGroup[],
  key: string,
  target: string,
  after: boolean,
) {
  const keys = groups.map((g) => g.key);
  const next = moveGroup(keys, key, target, after, view.config[field]);
  if (next.join("\n") === (view.config[field] ?? keys).join("\n")) return;
  actions.updateView.mutate({ viewId: view.id, config: { ...view.config, [field]: next } });
}

/** Where a dragged group would land: before or after a group. */
export type GroupDropSide = "before" | "after" | null;

/**
 * Groups moved by drag and drop: `source` goes on a group's title (what is grabbed), `target` on the whole group (where
 * it is dropped, before or after it depending on the half it's over). Other drags (rows, cards) are left alone.
 */
export function useGroupDrag(onMove: ((key: string, target: string, after: boolean) => void) | undefined, axis: "x" | "y" = "y") {
  const dragged = useRef<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [at, setAt] = useState<{ key: string; after: boolean } | null>(null);
  const end = () => {
    dragged.current = null;
    setActive(null);
    setAt(null);
  };
  const sideOf = (e: DragEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return axis === "x" ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
  };
  return {
    enabled: !!onMove,
    /** The group being dragged. */
    active,
    source: (key: string): { draggable?: boolean; onDragStart?: (e: DragEvent<HTMLElement>) => void; onDragEnd?: () => void } =>
      onMove
        ? {
            draggable: true,
            onDragStart: (e: DragEvent<HTMLElement>) => {
              e.stopPropagation();
              dragged.current = key;
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", key);
              setActive(key);
            },
            onDragEnd: end,
          }
        : {},
    target: (key: string): { onDragOver?: (e: DragEvent<HTMLElement>) => void; onDrop?: (e: DragEvent<HTMLElement>) => void } =>
      onMove
        ? {
            onDragOver: (e: DragEvent<HTMLElement>) => {
              if (!dragged.current) return;
              e.preventDefault();
              e.stopPropagation();
              e.dataTransfer.dropEffect = "move";
              const after = sideOf(e);
              if (at?.key !== key || at.after !== after) setAt({ key, after });
            },
            onDrop: (e: DragEvent<HTMLElement>) => {
              const from = dragged.current;
              if (!from) return;
              e.preventDefault();
              e.stopPropagation();
              const after = sideOf(e);
              end();
              if (from !== key) onMove(from, key, after);
            },
          }
        : {},
    /** Whether a dragged group would land before or after this one. */
    side: (key: string): GroupDropSide => (at && at.key === key && active !== key ? (at.after ? "after" : "before") : null),
  };
}

/**
 * The line showing where a dragged group will land (its parent is `relative`): on the group's edge, or in the middle of
 * the space between groups (`gap`: 1rem between groups one above the other, 0.75rem between board columns).
 */
export function GroupDropLine({ side, axis = "y", gap = false }: { side: GroupDropSide; axis?: "x" | "y"; gap?: boolean }) {
  if (!side) return null;
  const place =
    axis === "x"
      ? `inset-y-0 w-0.5 ${side === "before" ? "-left-[7px]" : "-right-[7px]"}`
      : `inset-x-0 h-0.5 ${side === "before" ? (gap ? "-top-[9px]" : "-top-px") : gap ? "-bottom-[9px]" : "-bottom-px"}`;
  return <div aria-hidden className={`pointer-events-none absolute z-20 rounded bg-blue-500 ${place}`} data-group-drop={side} />;
}

/** The ⋮⋮ shown over a group's title that can be dragged: in the margin on its left, or in the title itself. */
export function GroupGrip({ inline = false, className = "" }: { inline?: boolean; className?: string }) {
  return (
    <span
      aria-hidden
      title={t("table.groupHandle")}
      className={`flex h-6 w-4 shrink-0 cursor-grab items-center justify-center rounded text-neutral-400 opacity-0 group-hover/group-title:opacity-100 hover:bg-neutral-100 hover:text-neutral-600 active:cursor-grabbing dark:hover:bg-neutral-800 dark:hover:text-neutral-300 ${inline ? "" : "absolute right-full top-1/2 -translate-y-1/2"} ${className}`}
      data-group-grip
    >
      <GripVertical size={15} />
    </span>
  );
}

/** Values a new row takes to land in a group (when rows can be moved into it), else none. */
export function groupValues(ctx: ViewContext, config: ViewConfig, prop: DatabaseProperty | undefined, key: string): Record<string, CellValue> {
  if (!prop || !canMoveBetweenGroups(prop.type)) return {};
  // Which status of a category it is depends on what else the view asks for.
  return initialValues(ctx, categoryOfGroup(prop, key) ? config : {}, { prop, key });
}

/** A group's name: its option, or its value; of a related row also the icon and the key. */
export function GroupTitle({ group, prop }: { group: RowGroup; prop: DatabaseProperty }) {
  if (group.option) return <OptionChip option={group.option} status={prop.type === "status"} />;
  const row = group.related;
  return (
    <span className="min-w-0 truncate font-medium" title={row && group.label}>
      {row && (row.icon || (row.pageType && row.pageType !== "document")) && (
        <span className="mr-1">
          <RowGlyph row={row} />
        </span>
      )}
      {row?.key && <span className="mr-1.5 font-normal text-neutral-500 tabular-nums">{row.key}</span>}
      {group.label}
    </span>
  );
}

/**
 * The title of a group: its arrow (to fold it), its value and how many rows it holds. With `drag`, the title can be
 * grabbed to move the group (its ⋮⋮ shows in the margin on the left, or `inline` where the margin is cut off).
 */
export function GroupHeader({
  group,
  prop,
  open,
  onToggle,
  className = "",
  drag,
  inline = false,
}: {
  group: RowGroup;
  prop: DatabaseProperty;
  open: boolean;
  onToggle: () => void;
  className?: string;
  drag?: ReturnType<typeof useGroupDrag>;
  inline?: boolean;
}) {
  const movable = !!drag?.enabled;
  return (
    <div
      {...drag?.source(group.key)}
      className={`group/group-title relative flex max-w-full items-center ${drag?.active === group.key ? "opacity-50" : ""} ${className}`}
    >
      {movable && <GroupGrip inline={inline} />}
      <button
        type="button"
        aria-label={open ? t("table.collapseGroup") : t("table.expandGroup")}
        aria-expanded={open}
        onClick={onToggle}
        data-group-header={group.key}
        className="flex min-w-0 max-w-full items-center gap-1.5 rounded px-1 py-0.5 hover:bg-neutral-100 dark:hover:bg-neutral-800"
      >
        {open ? <ChevronDown size={14} className="shrink-0" /> : <ChevronRight size={14} className="shrink-0" />}
        <GroupTitle group={group} prop={prop} />
        <span className="text-xs text-neutral-400">{group.rows.length}</span>
      </button>
    </div>
  );
}
