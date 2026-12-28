import { useQuery } from "@tanstack/react-query";
import { SlidersHorizontal } from "lucide-react";
import {
  GROUP_SETTINGS,
  relatedGroupsOf,
  relatedGroupsOnGrouping,
  t,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type GroupAxis,
  type RelatedGroups,
  type ViewConfig,
} from "@nibloft/shared";
import { api } from "../lib/api";
import { AdvancedFilterEditor, newFilter } from "./Filters";
import { Popover } from "./Popover";

interface Props {
  data: DatabaseData;
  view: DatabaseViewInfo;
  axis: GroupAxis;
  /** The relation the view is grouped by. */
  prop: DatabaseProperty;
  onChange: (patch: Partial<ViewConfig>) => void;
}

const saved = (axis: GroupAxis, chosen: RelatedGroups | undefined): Partial<ViewConfig> => ({ [GROUP_SETTINGS[axis].related]: chosen });

/** Which rows of the related database are columns of a board: all of them, those with cards, or those a filter keeps. */
export default function RelatedGroupsSetting({ view, axis, onChange, onEditFilter }: Pick<Props, "view" | "axis" | "onChange"> & { onEditFilter: () => void }) {
  const chosen = relatedGroupsOf(view, axis);
  const current = typeof chosen === "object" ? "filter" : chosen;
  const heading = t(axis === "groupBy" ? "view.relatedGroups.columns" : "view.relatedGroups.lanes");
  const item = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800";
  return (
    <div role="radiogroup" aria-label={heading}>
      <div className="px-2 py-1 text-xs text-neutral-500">{heading}</div>
      {(["all", "used", "filter"] as const).map((each) => (
        <button
          key={each}
          role="radio"
          aria-checked={current === each}
          className={item}
          onClick={() => (each === "filter" ? onEditFilter() : onChange(saved(axis, each)))}
        >
          {t(`view.relatedGroups.${each}`)}
          {current === each && <span className="ml-auto text-blue-600">✓</span>}
        </button>
      ))}
      {current === "filter" && (
        <button className={`${item} text-neutral-500`} onClick={onEditFilter}>
          <SlidersHorizontal size={14} className="shrink-0" /> {t("view.relatedGroups.editFilter")}
        </button>
      )}
    </div>
  );
}

/** Not on what is worked out or linked: that can change with rows of yet another database, which the board isn't told of. */
const FILTERED_BY = (p: DatabaseProperty) => !["relation", "rollup", "formula", "button"].includes(p.type);

/** The conditions on the columns of the related database. Its rows are not loaded for them. */
export function RelatedGroupsFilter({ data, view, axis, prop, onChange, anchor, onClose }: Props & { anchor: HTMLElement; onClose: () => void }) {
  const target = prop.config.databaseId ?? "";
  const columns = useQuery({
    queryKey: ["database-columns", target],
    queryFn: () => api<{ title: string; properties: DatabaseProperty[] }>(`/databases/${target}/properties`),
  });
  const chosen = relatedGroupsOf(view, axis);
  // Without a condition, every row meets them.
  const withoutFilter = relatedGroupsOnGrouping(prop, data.id);
  const properties = columns.data?.properties.filter(FILTERED_BY) ?? [];
  const related: DatabaseData = { ...data, id: target, properties, rows: [], related: {}, people: {} };
  const config =
    typeof chosen === "object" ? chosen : { filters: properties[0] ? [newFilter(properties.find((p) => p.type === "status") ?? properties[0], related)] : [] };
  return (
    <Popover anchor={anchor} onClose={onClose} width={600}>
      {columns.isError ? (
        <p className="px-2 py-1 text-neutral-500">{t("cell.relatedUnavailable")}</p>
      ) : (
        columns.data && (
          <AdvancedFilterEditor
            data={related}
            config={config}
            heading={t("view.relatedGroups.where", { name: columns.data.title || t("common.untitled") })}
            onChange={(patch) => {
              const { filters, filterMode } = { ...config, ...patch };
              onChange(saved(axis, filters?.length ? { filters, ...(filterMode && { filterMode }) } : withoutFilter));
            }}
            onDeleteAll={() => {
              onClose();
              onChange(saved(axis, withoutFilter));
            }}
          />
        )
      )}
    </Popover>
  );
}
