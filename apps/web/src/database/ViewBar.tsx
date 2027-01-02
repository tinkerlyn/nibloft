import { Fragment, useState } from "react";
import { captureContentAccess, contentLinkEvents } from "../lib/content-access";
import {
  ArrowUpDown,
  Copy,
  Download,
  Globe,
  ArrowDownUp,
  Eye,
  LayoutTemplate,
  EyeOff,
  ListFilter,
  ListTodo,
  Lock,
  MoreHorizontal,
  Plus,
  Rows3,
  CalendarDays,
  Star,
  Trash2,
  Upload,
  X,
  Zap,
} from "lucide-react";
import {
  t,
  canGroupBy,
  canSortBy,
  calendarDateProp,
  VIEW_TYPES,
  isActiveFilter,
  needsPage,
  type DatabaseData,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type NewRowValues,
  type ViewConfig,
  type ViewSort,
  atLeast,
  boardGroupProp,
  groupedBy,
  groupsByCategory,
  orderedColumns,
  type GroupAxis,
  UNSAVED_VIEW,
} from "@nibloft/shared";
import { viewTypeLabel } from "./viewTypeLabel";
import { useFavoriteViewActions } from "../lib/favoriteViews";
import { useFavoriteViews } from "../lib/queries";
import type { KeyImportPreview } from "@nibloft/shared/row-keys";
import { Popover } from "./Popover";
import { TemplatesMenu } from "./TemplatesMenu";
import { LinkKinds } from "./LinkKinds";
import { PropertyIcon, ViewIcon } from "./icons";
import { AddFilterMenu, FilterBar, newFilter, type FilterFocus } from "./Filters";
import { sectionQuery, type useDatabaseActions } from "./hooks";
import { api } from "../lib/api";
import { templatesFor } from "./rowRights";
import { toast, toastError } from "../components/Toasts";
import { useIsMobile } from "../lib/mobile";
import { code } from "../lib/screens";
import { lazyPart } from "../components/LazyPart";
import { ViewWatchButton } from "../notices/WatchButton";
import { AutomationsDialog, NumberPer, RelatedGroupsFilter, RelatedGroupsSetting, TaskList } from "../components/LateDialogs";

type Actions = ReturnType<typeof useDatabaseActions>;

/** Parts of the database's bar a block leaves out: the view tabs, and the filter, sort… buttons. */
export interface Chrome {
  hideViews?: boolean;
  hideTools?: boolean;
}

const DATE_TYPES = ["date", "created_time", "last_edited_time"];

const control =
  "rounded border border-neutral-200 bg-transparent px-1.5 py-1 outline-none focus:border-neutral-400 dark:border-neutral-700 dark:bg-neutral-900";
const menuItem = "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800";

// Only reached over a connection (the server reads the file first), so not loaded ahead.
const KeyImport = lazyPart(code(() => import("./KeyImport")), (m) => m.default, { closes: (props) => props.onClose });

/** View tabs, and the buttons that set the filters, sorts, groups and visible properties of the current view. */
export function ViewBar({
  data,
  view,
  onSelect,
  actions,
  editable,
  rowsEditable = editable,
  chrome,
  newRow,
}: {
  data: DatabaseData;
  view: DatabaseViewInfo;
  onSelect: (viewId: string) => void;
  actions?: Actions;
  /** The views, columns and templates can be changed (not when the database is locked). */
  editable: boolean;
  /** The rows can be changed (still true when the database is locked). */
  rowsEditable?: boolean;
  /** Parts left out, for a database shown in a small space. */
  chrome?: Chrome;
  /** What a row added from this view starts with (its filters' values). */
  newRow?: () => NewRowValues;
}) {
  const [menu, setMenu] = useState<{ kind: "view" | "add" | "filter" | "sort" | "group" | "date" | "props" | "more" | "templates"; anchor: HTMLElement } | null>(null);
  const close = () => setMenu(null);
  const [groupFilter, setGroupFilter] = useState<{ axis: GroupAxis; anchor: HTMLElement } | null>(null);
  // A section on a page shows one view, chosen in "Customise page".
  const single = !!data.linked?.section;
  /** Whether the view can be starred: by its address somebody must be able to open it again. One that isn't stored has none,
   *  and somebody with a part of a database gets no view of its own. */
  const starrable = !!actions && !single && view.id !== UNSAVED_VIEW && !(data.partial && !data.linked);
  /** What an export is of: the view, and where it is shown if that takes saying, as for one that isn't stored yet. */
  const exported = (settings: Record<string, string>, ofView = true) => {
    const place = single ? sectionQuery(data) : ofView && view.id === UNSAVED_VIEW && data.linked ? { page: data.linked.pageId, block: data.linked.blockId } : {};
    return `/api/databases/${data.id}/export?${new URLSearchParams({ ...(ofView && view.id && { viewId: view.id }), ...settings, ...place })}`;
  };
  const exportEvents = contentLinkEvents(captureContentAccess(data.id), close);
  const [automations, setAutomations] = useState(false);
  const [taskList, setTaskList] = useState<HTMLElement | null>(null);
  const mobile = useIsMobile();
  const [numbering, setNumbering] = useState<string | null>(null);
  const [withKeys, setWithKeys] = useState<{ csv: string; preview: KeyImportPreview } | null>(null);
  const numbered = data.properties.find((p) => p.id === numbering && p.type === "unique_id");
  // In a linked view, `editable` comes from the page it lies on: the columns take the right on the database itself.
  const structure = editable && atLeast(data.role, "editor") && !data.locked;
  const config = view.config;
  const save = (patch: Partial<ViewConfig>) => actions?.updateView.mutate({ viewId: view.id, config: { ...config, ...patch } });
  // The chip whose popover is open, for the view it belongs to.
  const [focused, setFocused] = useState<{ viewId: string; focus: FilterFocus }>({ viewId: view.id, focus: null });
  // The first change of a view that wasn't stored gives it an id.
  const filterFocus = focused.viewId === view.id || focused.viewId === UNSAVED_VIEW ? focused.focus : null;
  const setFilterFocus = (focus: FilterFocus) => setFocused({ viewId: view.id, focus });
  const simpleFilters = config.simpleFilters ?? [];
  const advancedFilters = config.filters ?? [];
  const activeFilters = [...simpleFilters, ...advancedFilters].filter((f) => isActiveFilter(f, data)).length;
  const sorts = (config.sorts ?? []).filter((s) => data.properties.some((p) => p.id === s.propertyId)).length;
  const groupProp = view.type === "board" ? boardGroupProp(data, view) : data.properties.find((p) => p.id === config.groupBy && canGroupBy(p.type));
  // A board's cards can be grouped too, in rows across its columns.
  const subGroupProp = view.type === "board" ? data.properties.find((p) => p.id === config.subGroupBy && p.id !== groupProp?.id && canGroupBy(p.type)) : undefined;
  const dateProp = view.type === "calendar" || view.type === "timeline" ? calendarDateProp(data.properties, config.dateProperty) : undefined;
  const runImport = async (csv: string, keepKeys?: boolean) => {
    await importCsv(data.id, csv, keepKeys);
    void actions?.refresh();
  };
  const startImport = async () => {
    const csv = await chooseCsv();
    if (csv === null) return;
    // Keys of an ID column (WEB-7) can be kept, by people with full access: they are asked first.
    const asks = data.role === "full" && data.properties.some((p) => p.type === "unique_id");
    const preview = asks ? await api<KeyImportPreview>(`/databases/${data.id}/import/keys`, { method: "POST", body: { csv } }) : null;
    if (preview?.kept) setWithKeys({ csv, preview });
    else await runImport(csv);
  };
  const tool = (on: boolean) =>
    `flex items-center gap-1 rounded px-1.5 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-800 ${on ? "text-blue-600 dark:text-blue-400" : "text-neutral-500"}`;

  // Only one tab row when there is a single view and nothing to configure.
  if (!actions && data.views.length < 2) return null;
  const showViews = !chrome?.hideViews;
  // The filters, sorts… still apply when their buttons are hidden.
  const showTools = !!actions && !chrome?.hideTools;
  if (!showViews && !showTools) return null;

  const on = { type: view.type, databaseId: data.id };
  /** The columns to group by; a status column also by the categories of its options. `without`: the column that is taken already. */
  const groupChoices = (axis: GroupAxis, current: DatabaseProperty | undefined, without?: string) =>
    data.properties
      .filter((p) => canGroupBy(p.type) && p.id !== without)
      .flatMap((p) => (p.type === "status" ? [false, true] : [false]).map((byCategory) => ({ p, byCategory })))
      .map(({ p, byCategory }) => {
        const saved = groupsByCategory(p, config, axis);
        // A board's cards can't be grouped by their columns' property.
        const ungroup = axis === "groupBy" && config.subGroupBy === p.id && groupedBy("subGroupBy", null, on);
        const choose = () => {
          if (p.id !== config[axis] || byCategory !== saved) save({ ...groupedBy(axis, p, on, byCategory), ...ungroup });
          close();
        };
        return (
          <button key={`${p.id}${byCategory}`} className={menuItem} onClick={choose}>
            <PropertyIcon type={p.type} /> <span className="truncate">{byCategory ? t("view.groupByCategory", { name: p.name }) : p.name}</span>
            {current?.id === p.id && byCategory === saved && <span className="ml-auto text-blue-600">✓</span>}
          </button>
        );
      });
  /** Which rows of the related database are groups, under the list the relation was picked from. */
  const relatedSetting = (axis: GroupAxis, prop: DatabaseProperty | undefined, anchor: HTMLElement) =>
    prop?.type === "relation" && (
      <>
        <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
        <RelatedGroupsSetting
          view={view}
          axis={axis}
          onChange={save}
          onEditFilter={() => {
            setGroupFilter({ axis, anchor });
            close();
          }}
        />
      </>
    );

  return (
    <div className="flex flex-wrap items-center gap-1 border-b border-neutral-200 pb-1 text-sm dark:border-neutral-800">
      <div role="tablist" aria-label={t("view.tabs")} className={`${showViews ? "flex" : "hidden"} min-w-0 flex-wrap items-center gap-0.5`}>
        {data.views.map((v) => (
          <button
            key={v.id}
            role="tab"
            aria-selected={v.id === view.id}
            onClick={(e) => (v.id === view.id ? (editable || starrable) && setMenu({ kind: "view", anchor: e.currentTarget }) : onSelect(v.id))}
            className={`flex items-center gap-1.5 rounded px-2 py-1 ${v.id === view.id ? "bg-neutral-100 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100" : "text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"}`}
          >
            <ViewIcon type={v.type} /> <span className="max-w-40 truncate">{v.name || viewTypeLabel(v.type)}</span>
          </button>
        ))}
        {editable && !single && (
          <button
            data-print-hide
            aria-label={t("view.add")}
            onClick={(e) => setMenu({ kind: "add", anchor: e.currentTarget })}
            className="rounded p-1 text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <Plus size={16} />
          </button>
        )}
      </div>
      {/* Not one that depends on the page it is shown on: it lets no row in without it. */}
      {actions && showViews && !single && !data.partial && !needsPage(view.config) && (
        <span data-print-hide>
          <ViewWatchButton key={view.id} data={data} view={view} />
        </span>
      )}
      {data.locked && (
        <span
          title={t("lock.databaseHint")}
          data-database-locked
          className="ml-1 flex items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
        >
          <Lock size={12} /> {t("lock.badge")}
        </span>
      )}
      {actions && data.publicViews?.includes(view.id) && (
        <span
          title={t("view.publicHint")}
          data-view-public
          className="ml-1 flex items-center gap-1 rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-800 dark:bg-blue-950/60 dark:text-blue-300"
        >
          <Globe size={12} /> {t("view.public")}
        </span>
      )}
      {showTools && (
        // Wraps in narrow places (a pane of the split view) rather than overflowing.
        <div className="ml-auto flex flex-wrap items-center justify-end gap-0.5" data-print-hide>
          {!editable && rowsEditable && !data.createIn && (
            <button className={tool(false)} onClick={() => setAutomations(true)} data-automations-button>
              <Zap size={14} /> {t("automation.button")}
            </button>
          )}
          {data.createIn && rowsEditable && templatesFor(data).length > 0 && (
            <button className={tool(true)} onClick={(e) => setMenu({ kind: "templates", anchor: e.currentTarget })}>
              <LayoutTemplate size={14} /> {t("template.button")}
            </button>
          )}
          {editable && (
            <>
              <button className={tool(activeFilters > 0)} onClick={(e) => setMenu({ kind: "filter", anchor: e.currentTarget })}>
                <ListFilter size={14} /> {t("view.filter")}{activeFilters > 0 && ` (${activeFilters})`}
              </button>
              <button className={tool(sorts > 0)} onClick={(e) => setMenu({ kind: "sort", anchor: e.currentTarget })}>
                <ArrowUpDown size={14} /> {t("view.sort")}{sorts > 0 && ` (${sorts})`}
              </button>
              {view.type !== "calendar" && (
                <button className={tool(view.type === "board" ? !!subGroupProp : !!groupProp)} onClick={(e) => setMenu({ kind: "group", anchor: e.currentTarget })}>
                  <Rows3 size={14} /> {t("view.group")}
                </button>
              )}
              {(view.type === "calendar" || view.type === "timeline") && (
                <button className={tool(false)} onClick={(e) => setMenu({ kind: "date", anchor: e.currentTarget })}>
                  <CalendarDays size={14} /> {dateProp?.name ?? t("view.dateProperty")}
                </button>
              )}
              <button className={tool(false)} onClick={(e) => setMenu({ kind: "props", anchor: e.currentTarget })}>
                <Eye size={14} /> {t("row.properties")}
              </button>
              {/* Those of the whole database, which somebody with a part of it can't open, or change with the right to add rows in some projects. */}
              {!data.partial && !data.createIn && (
                <>
                  <button className={tool(data.templates.length > 0)} onClick={(e) => setMenu({ kind: "templates", anchor: e.currentTarget })}>
                    <LayoutTemplate size={14} /> {t("template.button")}
                  </button>
                  <button className={tool(false)} onClick={() => setAutomations(true)} data-automations-button>
                    <Zap size={14} /> {t("automation.button")}
                  </button>
                </>
              )}
            </>
          )}
          <button aria-label={t("view.exportImport")} className={tool(false)} onClick={(e) => setMenu({ kind: "more", anchor: e.currentTarget })}>
            <MoreHorizontal size={16} />
          </button>
        </div>
      )}
      {menu?.kind === "templates" && <TemplatesMenu data={data} anchor={menu.anchor} onClose={close} newRow={newRow} />}
      {withKeys && (
        <KeyImport preview={withKeys.preview} onImport={(keepKeys) => runImport(withKeys.csv, keepKeys)} onClose={() => setWithKeys(null)} />
      )}
      {automations && <AutomationsDialog data={data} onClose={() => setAutomations(false)} />}
      {taskList && actions && (
        <TaskList
          data={data}
          refresh={actions.refresh}
          onClose={() => {
            setTaskList(null);
            // The menu it was opened from is gone: people who use the keyboard go on from its button.
            taskList.focus();
          }}
        />
      )}
      {menu?.kind === "more" && actions && (
        <Popover anchor={menu.anchor} onClose={close} width={structure ? 300 : 260}>
          {structure && <LinkKinds data={data} actions={actions} />}
          {structure && (
            <button
              className={menuItem}
              onClick={() => {
                close();
                setTaskList(menu.anchor);
              }}
            >
              <ListTodo size={14} /> {t("taskList.use")}…
            </button>
          )}
          <a className={menuItem} href={exported({})} download {...exportEvents}>
            <Download size={14} /> {t("view.exportCsv")}
          </a>
          <a className={menuItem} href={exported({ sep: "semicolon" })} download {...exportEvents}>
            <Download size={14} /> {t("view.exportExcel")}
          </a>
          <a className={menuItem} href={exported({ format: "json" }, single)} download {...exportEvents}>
            <Download size={14} /> {t("view.exportJson")}
          </a>
          {editable && atLeast(data.role, "editor") && (
            <button
              className={menuItem}
              onClick={() => {
                close();
                void startImport().catch(toastError);
              }}
            >
              <Upload size={14} /> {t("view.importCsv")}
            </button>
          )}
        </Popover>
      )}

      {menu?.kind === "view" && actions && (
        <Popover anchor={menu.anchor} onClose={close} width={240}>
          <ViewMenu
            view={view}
            editable={editable}
            starrable={starrable}
            single={single}
            canDelete={data.views.length > 1}
            actions={actions}
            onDuplicated={onSelect}
            onClose={close}
          />
        </Popover>
      )}
      {menu?.kind === "add" && actions && (
        <Popover anchor={menu.anchor} onClose={close} width={200}>
          <div className="px-2 py-1 text-xs text-neutral-500">{t("view.new")}</div>
          {VIEW_TYPES.map((type) => (
            <button
              key={type}
              className={menuItem}
              onClick={async () => {
                close();
                const count = data.views.filter((v) => v.type === type).length;
                const name = count ? `${viewTypeLabel(type)} ${count + 1}` : viewTypeLabel(type);
                const { view: created } = await actions.createView.mutateAsync({ name, type });
                onSelect(created.id);
              }}
            >
              <ViewIcon type={type} /> {viewTypeLabel(type)}
            </button>
          ))}
        </Popover>
      )}
      {menu?.kind === "filter" && (
        <AddFilterMenu
          anchor={menu.anchor}
          data={data}
          config={config}
          onClose={close}
          onAdd={(p) => {
            close();
            save({ simpleFilters: [...simpleFilters, newFilter(p, data)] });
            setFilterFocus(simpleFilters.length);
          }}
          onAdvanced={() => {
            close();
            const first = data.properties.find((p) => p.type !== "button");
            if (!advancedFilters.length && first) save({ filters: [newFilter(first, data)] });
            setFilterFocus("advanced");
          }}
        />
      )}
      {showTools && (simpleFilters.length > 0 || advancedFilters.length > 0) && (
        <FilterBar data={data} config={config} editable={editable} onChange={save} focus={filterFocus} setFocus={setFilterFocus} />
      )}
      {menu?.kind === "sort" && (
        <Popover anchor={menu.anchor} onClose={close} width={380}>
          <SortEditor properties={data.properties} sorts={config.sorts ?? []} onChange={(sorts) => save({ sorts })} />
        </Popover>
      )}
      {menu?.kind === "group" && (
        <Popover anchor={menu.anchor} onClose={close} width={240}>
          <div className="max-h-[60dvh] overflow-y-auto">
            {view.type === "board" && (
              <>
                <div className="px-2 py-1 text-xs text-neutral-500">{t("view.columnPerValue")}</div>
                {groupChoices("groupBy", groupProp)}
                {relatedSetting("groupBy", groupProp, menu.anchor)}
                <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
              </>
            )}
            <div className="px-2 py-1 text-xs text-neutral-500">{t("view.groupBy")}</div>
            {(() => {
              const axis = view.type === "board" ? "subGroupBy" : "groupBy";
              const current = view.type === "board" ? subGroupProp : groupProp;
              return (
                <>
                  <button className={menuItem} onClick={() => (save(groupedBy(axis, null, on)), close())}>
                    <span className="w-3.5" /> {t("calc.none")} {!current && <span className="ml-auto text-blue-600">✓</span>}
                  </button>
                  {groupChoices(axis, current, view.type === "board" ? groupProp?.id : undefined)}
                </>
              );
            })()}
            {view.type === "board" && relatedSetting("subGroupBy", subGroupProp, menu.anchor)}
            {/* Groups moved by hand (by dragging their titles) go back to their natural order. */}
            {(config.groupOrder?.length || config.subGroupOrder?.length) && (groupProp || subGroupProp) ? (
              <>
                <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
                <button className={menuItem} onClick={() => (save({ groupOrder: [], subGroupOrder: [] }), close())}>
                  <ArrowDownUp size={14} className="shrink-0 text-neutral-400" /> {t("view.resetGroupOrder")}
                </button>
              </>
            ) : null}
          </div>
        </Popover>
      )}
      {groupFilter && (groupFilter.axis === "groupBy" ? groupProp : subGroupProp)?.type === "relation" && (
        <RelatedGroupsFilter
          data={data}
          view={view}
          axis={groupFilter.axis}
          prop={(groupFilter.axis === "groupBy" ? groupProp : subGroupProp)!}
          onChange={save}
          anchor={groupFilter.anchor}
          onClose={() => setGroupFilter(null)}
        />
      )}
      {menu?.kind === "date" && (
        <Popover anchor={menu.anchor} onClose={close} width={240}>
          <div className="px-2 py-1 text-xs text-neutral-500">{t("view.calendarBy")}</div>
          {data.properties
            .filter((p) => DATE_TYPES.includes(p.type))
            .map((p) => (
              <button key={p.id} className={menuItem} onClick={() => (save({ dateProperty: p.id }), close())}>
                <PropertyIcon type={p.type} /> <span className="truncate">{p.name}</span>
                {dateProp?.id === p.id && <span className="ml-auto text-blue-600">✓</span>}
              </button>
            ))}
        </Popover>
      )}
      {menu?.kind === "props" && (
        <Popover anchor={menu.anchor} onClose={close} width={260}>
          {view.type === "gallery" && (
            <label className={`${menuItem} cursor-pointer`}>
              <input type="checkbox" className="accent-blue-600" checked={config.showPreview !== false} onChange={(e) => save({ showPreview: e.target.checked })} />
              {t("view.showPreview")}
            </label>
          )}
          {view.type === "gallery" && (
            <div className="px-2 py-1.5">
              <div className="mb-1 text-xs text-neutral-500">{t("view.cardSize")}</div>
              <div className="flex rounded-md border border-neutral-200 p-0.5 dark:border-neutral-700" role="radiogroup" aria-label={t("view.cardSize")}>
                {(["small", "medium", "large"] as const).map((size) => (
                  <button
                    key={size}
                    role="radio"
                    aria-checked={(config.cardSize ?? "medium") === size}
                    onClick={() => save({ cardSize: size })}
                    className={`flex-1 rounded px-2 py-1 text-xs ${
                      (config.cardSize ?? "medium") === size
                        ? "bg-neutral-100 font-medium text-neutral-900 dark:bg-neutral-700 dark:text-neutral-100"
                        : "text-neutral-500 hover:bg-neutral-50 dark:hover:bg-neutral-800"
                    }`}
                  >
                    {t(size === "small" ? "view.cardSmall" : size === "medium" ? "view.cardMedium" : "view.cardLarge")}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="px-2 py-1 text-xs text-neutral-500">{t("view.shownProperties")}</div>
          <div className="max-h-80 overflow-y-auto">
            {orderedColumns(data.properties, config.columns)
              .filter((c) => c.prop.type !== "title")
              .map((c, _, all) => (
                <Fragment key={c.prop.id}>
                  <button
                    className={menuItem}
                    onClick={() => save({ columns: all.map((x) => (x.prop.id === c.prop.id ? { ...x.col, hidden: !x.col.hidden } : x.col)) })}
                  >
                    <PropertyIcon type={c.prop.type} /> <span className="truncate">{c.prop.name}</span>
                    <span className="ml-auto text-neutral-400" aria-label={c.col.hidden ? t("view.hidden") : t("view.shown")}>
                      {c.col.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
                    </span>
                  </button>
                  {/* On a phone the rows are cards: there is no header with the menu of the column. */}
                  {mobile && c.prop.type === "unique_id" && (
                    <button className={`${menuItem} pl-8 text-neutral-500`} onClick={() => setNumbering(c.prop.id)}>
                      {t("numberPer.title")}
                      <span className="ml-auto truncate">
                        {data.properties.find((p) => p.id === c.prop.config.numberBy?.relationPropertyId)?.name ?? (c.prop.config.numberBy ? "⚠" : t("numberPer.all"))}
                      </span>
                    </button>
                  )}
                </Fragment>
              ))}
          </div>
          {numbered && actions && (
            <NumberPer
              prop={numbered}
              properties={data.properties}
              databaseId={data.id}
              onSetMeaning={(change) => actions.setMeaning.mutateAsync({ propId: numbered.id, ...change })}
              onClose={() => setNumbering(null)}
            />
          )}
        </Popover>
      )}
    </div>
  );
}

/** Stars a view, or takes the star away: for each person alone, whatever they may change. */
function FavoriteViewItem({ viewId, autoFocus, onClose }: { viewId: string; autoFocus: boolean; onClose: () => void }) {
  const favorites = useFavoriteViews();
  const { setStarred } = useFavoriteViewActions();
  const starred = !!favorites.data?.some(({ id }) => id === viewId);
  return (
    <button
      autoFocus={autoFocus}
      className={menuItem}
      onClick={() => {
        onClose();
        void setStarred(viewId, !starred);
      }}
    >
      <Star size={14} className={starred ? "fill-amber-400 text-amber-400" : ""} /> {t(starred ? "favorites.remove" : "favorites.add")}
    </button>
  );
}

function ViewMenu({
  view,
  editable,
  starrable,
  single,
  canDelete,
  actions,
  onDuplicated,
  onClose,
}: {
  view: DatabaseViewInfo;
  /** The view can be changed; else the menu has only what is one's own. */
  editable: boolean;
  starrable: boolean;
  /** Neither copied nor deleted here. */
  single: boolean;
  canDelete: boolean;
  actions: Actions;
  onDuplicated: (id: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(view.name);
  const rename = () => name.trim() && name.trim() !== view.name && actions.updateView.mutate({ viewId: view.id, name: name.trim() });
  const favorite = starrable && <FavoriteViewItem viewId={view.id} autoFocus={!editable} onClose={onClose} />;
  if (!editable) return <div>{favorite}</div>;
  return (
    <div>
      <input
        autoFocus
        aria-label={t("view.name")}
        value={name}
        placeholder={viewTypeLabel(view.type)}
        onChange={(e) => setName(e.target.value)}
        onBlur={rename}
        onKeyDown={(e) => e.key === "Enter" && (rename(), onClose())}
        className={`${control} mb-1 w-full`}
      />
      <div className="px-2 py-1 text-xs text-neutral-500">{t("view.layout")}</div>
      {VIEW_TYPES.map((type) => (
        <button key={type} className={menuItem} onClick={() => actions.updateView.mutate({ viewId: view.id, type })}>
          <ViewIcon type={type} /> {viewTypeLabel(type)}
          {view.type === type && <span className="ml-auto text-blue-600">✓</span>}
        </button>
      ))}
      {!single && <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />}
      {favorite}
      {!single && <button
        className={menuItem}
        onClick={async () => {
          onClose();
          const { view: copy } = await actions.createView.mutateAsync({ name: t("view.copyName", { name: view.name || viewTypeLabel(view.type) }), type: view.type, duplicateOf: view.id });
          onDuplicated(copy.id);
        }}
      >
        <Copy size={14} /> {t("view.duplicate")}
      </button>}
      {canDelete && !single && (
        <button
          className={`${menuItem} text-red-600`}
          onClick={() => {
            if (!confirm(t("view.confirmDelete", { name: view.name }))) return;
            actions.deleteView.mutate(view.id);
            onClose();
          }}
        >
          <Trash2 size={14} /> {t("view.delete")}
        </button>
      )}
    </div>
  );
}

function PropertySelect({
  properties,
  value,
  onChange,
  filter,
}: {
  properties: DatabaseProperty[];
  value: string;
  onChange: (id: string) => void;
  filter?: (p: DatabaseProperty) => boolean;
}) {
  return (
    <select aria-label={t("rollup.property")} value={value} onChange={(e) => onChange(e.target.value)} className={`${control} w-36 min-w-0`}>
      {properties.filter(filter ?? (() => true)).map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </select>
  );
}

function SortEditor({ properties, sorts, onChange }: { properties: DatabaseProperty[]; sorts: ViewSort[]; onChange: (sorts: ViewSort[]) => void }) {
  const sortable = (p: DatabaseProperty) => canSortBy(p.type);
  const unused = properties.filter((p) => sortable(p) && !sorts.some((s) => s.propertyId === p.id));
  return (
    <div className="space-y-1.5 p-1">
      {!sorts.length && <p className="px-1 text-neutral-500">{t("sort.none")}</p>}
      {sorts.map((s, i) => (
        <div key={i} role="group" aria-label={`Tri ${i + 1}`} className="flex items-center gap-1.5">
          <PropertySelect
            properties={properties}
            filter={sortable}
            value={s.propertyId}
            onChange={(propertyId) => onChange(sorts.map((x, j) => (j === i ? { ...x, propertyId } : x)))}
          />
          <select
            aria-label={t("sort.direction")}
            value={s.direction}
            onChange={(e) => onChange(sorts.map((x, j) => (j === i ? { ...x, direction: e.target.value as "asc" | "desc" } : x)))}
            className={`${control} flex-1`}
          >
            <option value="asc">{t("sort.asc")}</option>
            <option value="desc">{t("sort.desc")}</option>
          </select>
          <button
            aria-label={t("sort.remove")}
            onClick={() => onChange(sorts.filter((_, j) => j !== i))}
            className="rounded p-1 text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <X size={14} />
          </button>
        </div>
      ))}
      {unused.length > 0 && (
        <button
          className="flex items-center gap-1 rounded px-2 py-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          onClick={() => onChange([...sorts, { propertyId: unused[0]!.id, direction: "asc" }])}
        >
          <Plus size={14} /> {t("sort.add")}
        </button>
      )}
    </div>
  );
}

/** Asks for a CSV file; null when none is chosen. */
function chooseCsv(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".csv,text/csv,text/plain";
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) file.text().then(resolve, reject);
      else resolve(null);
    };
    input.click();
  });
}

/** Adds the rows of a CSV file to the database, and says what became of its columns. */
async function importCsv(databaseId: string, csv: string, keepKeys?: boolean) {
  const res = await api<{ imported: number; createdColumns: string[]; ignoredColumns: string[] }>(`/databases/${databaseId}/import`, {
    method: "POST",
    body: { csv, keepKeys },
  });
  const lines = [t("import.done", { count: res.imported })];
  if (res.createdColumns.length) lines.push(t("import.created", { names: res.createdColumns.join(", ") }));
  if (res.ignoredColumns.length) lines.push(t("import.ignored", { names: res.ignoredColumns.join(", ") }));
  toast({ text: lines.join("\n") });
}
