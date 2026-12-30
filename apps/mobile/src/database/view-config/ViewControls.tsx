import { useCallback, useEffect, useState } from "react";
import { Alert, FlatList, Keyboard, Modal, ScrollView, Text, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSheetContent } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors } from "../../design/tokens";
import {
  calcFunctionsFor,
  canGroupBy,
  canSortBy,
  filterKind,
  firstOperator,
  GROUP_SETTINGS,
  groupedBy,
  groupsByCategory,
  relatedGroupsOf,
  relatedGroupsOnGrouping,
  FILTER_MAX_ROWS,
  namedRowCount,
  offersThisPage,
  orderedColumns,
  THIS_PAGE,
  VIEW_FILTER_MAX_ROWS,
  withRowToggled,
  type CalcFunction,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type FoundRow,
  type GroupAxis,
  type MessageKey,
  type RelatedRow,
  type ViewConfig,
  type ViewSort,
} from "../../reuse/database";
import { equalValue, type FieldValues } from "../../sync/editValues";
import { boardGroupProperty, boardSubGroupProperty, viewGroupProperty } from "../model/board";
import { calendarProperty, calendarPropertyTypes } from "../model/calendar";
import { boardRelation } from "../model/relatedGroups";
import type { RelatedColumns, ViewEditorOptions, ViewInfo } from "../model/types";
import { failureKey } from "../refusals";
import { isNativeView, nativeViewTypes, viewField, viewIntent, withFields, type NativeViewType, type ViewPatch } from "./command";
import { Action, ChoiceField, Field, Heading, InputDraft, InputValidity, Note, SettingsGroup, SettingsRow, styles, type Choice, type OpenPicker } from "./controls";
import { editorToday, Filters, rowName, type FilterSetting } from "./Filters";
import type { RelatedRows } from "./relatedRows";
import { RowsPicker } from "./RowsPicker";
import { ViewChanged, type ViewAction } from "./writes";

type Mode = "layout" | "menu" | "rename" | "create" | "filter" | "sort" | "group" | "date" | "columns" | "calculations";
type Picker = { label: string; value: string; options: readonly Choice[]; change: (value: string) => void };
type Props = {
  info: ViewInfo;
  creatable: readonly string[];
  newId: () => string;
  submit: (action: ViewAction) => Promise<void>;
  editorOptions: () => Promise<ViewEditorOptions | undefined>;
  /** The rows of related databases to choose from in filters. */
  relatedRows: RelatedRows;
  /** What the rows of a related database can be filtered by, for the columns of a board. */
  relatedColumns: (databaseId: string) => Promise<RelatedColumns | undefined>;
};

/** Not on what is worked out or linked: that can change with rows of yet another database, which the board isn't told of. */
const filtersGroups = ({ type }: { type: string }) => !["relation", "rollup", "formula", "button"].includes(type);
/** As many conditions as `relatedGroupsSchema` takes. */
const maxGroupFilters = 20;

/** A setting that went back to what a view has without it is taken out of the view, not kept as "nothing". */
function withoutUnset(config: ViewConfig): ViewConfig {
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined));
}

function moveItem<T>(list: readonly T[], index: number, step: -1 | 1) {
  const next = [...list];
  const target = index + step;
  if (target >= 0 && target < next.length) [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/**
 * View settings and Add a view. With `onClose`, the parent opens the sheet (from its "⋯" menu) and no buttons show.
 */
export function ViewControls({ open: shown, onClose, ...props }: Props & { open?: "menu" | "create"; onClose?: () => void }) {
  const { t } = useAccountPresentation();
  const [own, setOwn] = useState<"menu" | "create">();
  const viewId = props.info.view?.id;
  useEffect(() => setOwn(undefined), [viewId]);
  const controlled = !!onClose;
  const open = controlled ? shown : own;
  return (
    <>
      {!controlled && props.info.view && <Action label={t("mobileView.settings")} press={() => setOwn("menu")} />}
      {!controlled && <Action label={t("view.add")} press={() => setOwn("create")} disabled={props.info.views.length >= 64} />}
      {open && <ViewSheet {...props} initial={open} close={onClose ?? (() => setOwn(undefined))} />}
    </>
  );
}

function ViewSheet({ initial, close, info, creatable, newId, submit, editorOptions, relatedRows, relatedColumns }: Props & { initial: Mode; close: () => void }) {
  const { scheme, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [mode, setMode] = useState(initial);
  /** The view as it was when these settings were opened: a save says that it starts from this. The menu shows it as it is now. */
  const [read, setRead] = useState(info.view);
  const live = info.views.find(({ id }) => id === read?.id) ?? read;
  const base = mode === "menu" ? live : read;
  const [picker, setPicker] = useState<Picker>();
  const [loaded, setOptions] = useState<ViewEditorOptions>();
  /** The condition whose rows are being chosen. */
  const [rowsOf, setRowsOf] = useState<{ setting: FilterSetting; index: number }>();
  /** The rows chosen here: the copy has the title of one only when something names it already. */
  const [chosen, setChosen] = useState<Record<string, RelatedRow>>({});
  /** The grouping whose filter is open: which related rows are columns of the board. */
  const [filtering, setFiltering] = useState<GroupAxis>();
  const [relatedTo, setRelatedTo] = useState<{ databaseId: string; columns?: RelatedColumns }>();
  const options = loaded && { ...loaded, related: { ...chosen, ...loaded.related } };
  const [draft, setDraft] = useState<ViewConfig>({});
  const [name, setName] = useState(base?.name ?? "");
  const [type, setType] = useState<NativeViewType>("table");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey>();
  /** Fields that hold what is typed start anew when another version is loaded. */
  const [version, setVersion] = useState(0);
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(() => new Set());
  const markInvalid = useCallback((id: string, value: boolean) => {
    setInvalid((prior) => {
      if (prior.has(id) === value) return prior;
      const next = new Set(prior);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const initialConfig = base?.config ?? {};
  const config = withoutUnset({ ...initialConfig, ...draft });
  const supported = base && isNativeView(base.type);
  const placementId = info.schema.linked?.inherited ? newId : undefined;
  const labels = {
    layout: "view.layout",
    menu: "mobileView.settings",
    rename: "common.rename",
    create: "view.new",
    filter: "view.filter",
    sort: "view.sort",
    group: "view.groupBy",
    date: "view.dateProperty",
    columns: "view.columns",
    calculations: "table.calculations",
  } as const;
  const openPicker: OpenPicker = (label, value, options, change) => {
    Keyboard.dismiss();
    setPicker({ label, value, options, change });
  };
  const update = (patch: ViewConfig) => setDraft((prior) => ({ ...prior, ...patch }));
  const dismiss = () => {
    if (busy) return;
    if (picker) setPicker(undefined);
    else if (rowsOf) setRowsOf(undefined);
    else if (filtering) setFiltering(undefined);
    else close();
  };
  /** Somebody else changed the same setting while the sheet was open. */
  function chooseVersion(action: Extract<ViewAction, { kind: "update" }>, { current }: ViewChanged) {
    const theirs = base && otherVersion(withFields(live ?? base, current));
    Alert.alert(t("mobileView.conflict"), [theirs, t("mobileView.chooseVersion")].filter(Boolean).join("\n\n"), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("mobileView.loadTheirs"), onPress: () => loadTheirs(current) },
      { text: t("mobileView.useMine"), onPress: () => void run({ ...action, expected: { ...action.expected, ...current } }) },
    ]);
  }
  function loadTheirs(current: FieldValues) {
    if (!base) return;
    const theirs = withFields(live ?? base, current);
    setRead(theirs);
    setDraft({});
    setName(theirs.name);
    setInvalid(new Set());
    setPicker(undefined);
    setRowsOf(undefined);
    setFiltering(undefined);
    setVersion((prior) => prior + 1);
  }
  const run = async (action: ViewAction) => {
    setBusy(true);
    setError(undefined);
    try {
      await submit(action);
      close();
    } catch (error) {
      if (error instanceof ViewChanged && action.kind === "update") chooseVersion(action, error);
      else setError(failureKey(error));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (mode !== "filter" && mode !== "calculations") return;
    let active = true;
    void editorOptions().then(
      (result) => {
        if (active) {
          setOptions(result);
          setError(result ? undefined : "mobileDatabase.loadFailed");
        }
      },
      () => {
        if (active) setError("mobileDatabase.loadFailed");
      },
    );
    return () => {
      active = false;
    };
  }, [editorOptions, mode]);

  const props = info.schema.properties;
  const filteredBy = filtering && base && boardRelation({ ...base, config }, props, filtering);
  const filteredDatabase = filteredBy?.config.databaseId;
  useEffect(() => {
    if (!filteredDatabase) return;
    let active = true;
    const show = (columns?: RelatedColumns) => {
      if (active) setRelatedTo({ databaseId: filteredDatabase, columns });
    };
    void relatedColumns(filteredDatabase).then(show, () => show());
    return () => {
      active = false;
    };
  }, [filteredDatabase, relatedColumns]);

  const defaultName = (chosen: NativeViewType) => {
    const count = info.views.filter((view) => view.type === chosen).length;
    return t(`view.${chosen}`) + (count ? " " + (count + 1) : "");
  };

  function updateView(view: DatabaseViewInfo, patch: ViewPatch) {
    const intent = viewIntent({ type: "view.update", payload: { id: view.id, databaseId: info.schema.databaseId, ...patch }, base: {}, dependsOn: [] });
    const expected = Object.fromEntries(Object.keys(intent).map((key) => [key, viewField(view, key)]));
    return run({ kind: "update", id: view.id, patch, expected, placementId: placementId?.(), ...(Object.keys(chosen).length && { named: chosen }) });
  }

  function save() {
    if (mode === "create") {
      void run({ kind: "create", id: newId(), type, name: name.trim() || defaultName(type) });
    } else if (base && mode === "rename") {
      void updateView(base, { name });
    } else if (base) {
      const next = { ...base, config };
      const changed = (Object.keys(draft) as (keyof ViewConfig)[]).filter((key) => {
        const field = "config:" + key;
        return !equalValue(viewField(base, field), viewField(next, field));
      });
      const set = changed.filter((key) => config[key] !== undefined);
      const unset = changed.filter((key) => config[key] === undefined);
      const patch: ViewPatch = {
        ...(set.length && { config: Object.fromEntries(set.map((key) => [key, config[key]])) as ViewConfig }),
        ...(unset.length && { unsetConfig: unset }),
      };
      if (changed.length) void updateView(base, patch);
      else close();
    }
  }

  const changeMode = (next: Mode) => {
    setDraft({});
    setError(undefined);
    setRead(live);
    setName(live?.name ?? "");
    setMode(next);
  };
  const viewIndex = info.views.findIndex(({ id }) => id === base?.id);
  const saveDisabled = busy || invalid.size > 0 || (mode === "rename" && !name.trim()) || ((mode === "filter" || mode === "calculations") && !options);
  const sortChoices = props.filter(({ type }) => canSortBy(type)).map(({ id, name }) => ({ id, label: name }));
  const none = { id: "", label: t("calc.none") };
  const sorts = config.sorts ?? [];
  const unusedSorts = sortChoices.filter(({ id }) => !sorts.some(({ propertyId }) => propertyId === id));
  const columns = orderedColumns(props, config.columns).map(({ col }) => col);
  const setSort = (index: number, sort: ViewSort) => update({ sorts: sorts.map((item, i) => (i === index ? sort : item)) });
  const choose = (databaseId: string, { id, title, icon, pageType }: FoundRow) => setChosen((prior) => ({ ...prior, [id]: { title, icon, pageType, databaseId } }));
  const condition = rowsOf && config[rowsOf.setting]?.[rowsOf.index];
  const relation = condition && props.find(({ id, type }) => id === condition.propertyId && type === "relation");
  const relatedId = relation?.config.databaseId;
  const pageId = info.schema.linked?.pageId;
  const rowLimit =
    (condition?.rowIds?.length ?? 0) >= FILTER_MAX_ROWS
      ? t("filter.rowsLimit", { max: FILTER_MAX_ROWS })
      : namedRowCount(config) >= VIEW_FILTER_MAX_ROWS
        ? t("filter.viewRowsLimit", { max: VIEW_FILTER_MAX_ROWS })
        : undefined;
  const picking = !!picker || !!relatedId || !!filteredBy;
  const separator = { borderColor: colors.separator[scheme] };
  const propertyName = (id: string | null | undefined) => props.find((prop) => prop.id === id)?.name;
  const regroup = (axis: GroupAxis, prop: DatabaseProperty | null, byCategory = false) =>
    groupedBy(axis, prop, { type: base?.type ?? "table", databaseId: info.schema.databaseId }, byCategory);
  /** A status column can also be grouped by the categories of its options. */
  const groupName = ({ name }: DatabaseProperty, byCategory: boolean) => (byCategory ? t("view.groupByCategory", { name }) : name);

  /** What the rows can be grouped by. `without`: the column that is taken already; `more`: what else the choice changes. */
  function groupChoice(
    axis: GroupAxis,
    current: DatabaseProperty | undefined,
    { label = "view.groupBy", optional = true, without, more }: { label?: MessageKey; optional?: boolean; without?: string; more?: (id: string) => ViewConfig } = {},
  ) {
    const choices = props
      .filter(({ id, type }) => canGroupBy(type) && id !== without)
      .flatMap((prop) => (prop.type === "status" ? [false, true] : [false]).map((byCategory) => ({ id: (byCategory ? "$" : "") + prop.id, prop, byCategory })));
    const value = current ? (groupsByCategory(current, config, axis) ? "$" : "") + current.id : "";
    return (
      <ChoiceField
        label={t(label)}
        value={value}
        open={openPicker}
        options={[...(optional ? [none] : []), ...choices.map(({ id, prop, byCategory }) => ({ id, label: groupName(prop, byCategory) }))]}
        change={(id) => {
          if (id === value) return;
          const choice = choices.find((entry) => entry.id === id);
          update({ ...regroup(axis, choice?.prop ?? null, choice?.byCategory), ...(choice && more?.(choice.prop.id)) });
        }}
      />
    );
  }

  /** Which rows of the related database are columns, or groups of cards: all of them, those with cards, or those a filter keeps. */
  function groupsShown(axis: GroupAxis) {
    if (!base || !boardRelation({ ...base, config }, props, axis)) return null;
    const chosen = relatedGroupsOf({ type: base.type, config }, axis);
    const value = typeof chosen === "object" ? "filter" : chosen;
    return (
      <>
        <ChoiceField
          label={t(axis === "groupBy" ? "view.relatedGroups.columns" : "view.relatedGroups.lanes")}
          value={value}
          open={openPicker}
          options={(["all", "used", "filter"] as const).map((id) => ({ id, label: t(`view.relatedGroups.${id}`) }))}
          change={(id) => {
            if (id === "filter") setFiltering(axis);
            else update({ [GROUP_SETTINGS[axis].related]: id });
          }}
        />
        {value === "filter" && <Action label={t("view.relatedGroups.editFilter")} press={() => setFiltering(axis)} />}
      </>
    );
  }

  function groupsFilter(axis: GroupAxis) {
    if (!base || !filteredBy || !filteredDatabase) return null;
    const related = relatedTo?.databaseId === filteredDatabase ? relatedTo : undefined;
    if (!related) return <Heading>{t("common.loading")}</Heading>;
    if (!related.columns) return <Note alert>{t("cell.relatedUnavailable")}</Note>;
    const properties = related.columns.properties.filter(filtersGroups);
    const kinds = Object.fromEntries(properties.map((prop) => [prop.id, filterKind(prop, { rows: [] })]));
    const chosen = relatedGroupsOf({ type: base.type, config }, axis);
    const first = properties.find(({ type }) => type === "status") ?? properties[0];
    const shown =
      typeof chosen === "object" ? chosen : { filters: first ? [{ propertyId: first.id, operator: firstOperator(kinds[first.id]!, first), value: null }] : [] };
    return (
      <Filters
        key={axis}
        only={{ heading: t("view.relatedGroups.where", { name: related.columns.title || t("common.untitled") }), max: maxGroupFilters }}
        properties={properties}
        options={{ people: {}, related: {}, hiddenRows: [], pageTypes: [], filterKinds: kinds, calculationTypes: {} }}
        rows={relatedRows}
        openRows={() => undefined}
        choose={() => undefined}
        config={shown}
        creatable={creatable}
        today={() => editorToday(info.timeZone)}
        open={openPicker}
        update={(patch) => {
          const { filters, filterMode } = { ...shown, ...patch };
          // Without a condition, every row meets them.
          const next = filters?.length ? { filters, ...(filterMode && { filterMode }) } : relatedGroupsOnGrouping(filteredBy, info.schema.databaseId);
          update({ [GROUP_SETTINGS[axis].related]: next });
          if (!filters?.length) setFiltering(undefined);
        }}
      />
    );
  }

  /** The current value shown on each settings row, as in Settings. */
  function sectionValue(section: "filter" | "sort" | "group" | "date" | "columns" | "calculations", { type, config }: DatabaseViewInfo) {
    const none = t("calc.none");
    switch (section) {
      case "filter": {
        const count = (config.filters?.length ?? 0) + (config.simpleFilters?.length ?? 0);
        return count ? String(count) : none;
      }
      case "sort":
        return (
          (config.sorts ?? [])
            .map(({ propertyId }) => propertyName(propertyId))
            .filter(Boolean)
            .join(", ") || none
        );
      case "group": {
        const group = viewGroupProperty(type, props, config);
        const sub = type === "board" ? boardSubGroupProperty(props, config) : undefined;
        return [group ? groupName(group, groupsByCategory(group, config)) : none, ...(sub ? [groupName(sub, groupsByCategory(sub, config, "subGroupBy"))] : [])].join(", ");
      }
      case "date":
        return calendarProperty(props, config)?.name ?? none;
      case "columns": {
        const all = orderedColumns(props, config.columns);
        return all.filter(({ col }) => !col.hidden).length + " / " + all.length;
      }
      case "calculations": {
        const count = Object.values(config.calculations ?? {}).filter(Boolean).length;
        return count ? String(count) : none;
      }
    }
  }

  /** What the open setting is in somebody else's version, in a line. */
  function otherVersion(theirs: DatabaseViewInfo) {
    const { config } = theirs;
    const line = (setting: string, value: string) => t("mobileView.otherVersion", { setting, value });
    const named = (ids: string[]) => [...new Set(ids.map((id) => propertyName(id) ?? t("mobileDatabase.deletedProperty")))].join(", ");
    switch (mode) {
      case "menu":
      case "create":
        return;
      case "rename":
        return line(t("view.name"), theirs.name);
      case "layout":
        return line(
          t("view.layout"),
          [
            t(config.cardSize === "small" ? "view.cardSmall" : config.cardSize === "large" ? "view.cardLarge" : "view.cardMedium"),
            `${t("view.showPreview")}: ${t(config.showPreview === false ? "view.hidden" : "view.shown")}`,
          ].join(", "),
        );
      case "filter": {
        const rules = [...(config.filters ?? []), ...(config.simpleFilters ?? [])];
        const columns = named(rules.map(({ propertyId }) => propertyId));
        return line(t("view.filter"), rules.length ? `${t("filter.rules", { count: rules.length })} (${columns})` : t("calc.none"));
      }
      case "sort":
        return line(
          t("view.sort"),
          config.sorts?.map(({ propertyId, direction }) => `${named([propertyId])} (${t(direction === "desc" ? "sort.desc" : "sort.asc")})`).join(", ") ||
            t("calc.none"),
        );
      default:
        return line(t(labels[mode]), sectionValue(mode, theirs));
    }
  }

  return (
    <Modal visible animationType="slide" presentationStyle="formSheet" onRequestClose={dismiss}>
      <SafeAreaView style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
        <NativeSheetContent
          style={styles.sheet}
          prefersLargeDetent={fontScale >= 1.6}
          acceptsSubmit={!picking && mode !== "menu" && !saveDisabled}
          onSheetCommand={({ nativeEvent }) => (nativeEvent.command === "submit" ? save() : dismiss())}
          onAccessibilityEscape={dismiss}
        >
          <View style={styles.header}>
            <Action label={t(picking ? "common.back" : "common.cancel")} press={dismiss} disabled={busy} />
            <Heading>{picker?.label ?? relation?.name ?? filteredBy?.name ?? t(labels[mode])}</Heading>
            {!picking && mode !== "menu" && <Action label={t("common.save")} press={save} disabled={saveDisabled} />}
          </View>
          {picker && (
            <FlatList
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.content}
              data={picker.options}
              keyExtractor={({ id }) => id}
              renderItem={({ item: { id, label } }) => (
                <Action
                  label={label}
                  selected={id === picker.value}
                  press={() => {
                    picker.change(id);
                    setPicker(undefined);
                  }}
                />
              )}
            />
          )}
          {rowsOf && condition && relatedId && options && (
            <RowsPicker
              source={relatedRows}
              propertyId={condition.propertyId}
              databaseId={relatedId}
              ids={condition.rowIds ?? []}
              name={(id) => ({ label: rowName(id, options, t), keyText: id === THIS_PAGE ? undefined : Object.values(options.related[id]?.keys ?? {})[0] })}
              thisPage={offersThisPage(pageId ? options.related[pageId] : undefined, relatedId)}
              full={rowLimit}
              toggle={(id, row) => {
                if (row) choose(relatedId, row);
                update({ [rowsOf.setting]: config[rowsOf.setting]?.map((filter, index) => (index === rowsOf.index ? withRowToggled(filter, id) : filter)) });
              }}
            />
          )}
          {filtering && filteredBy && (
            <ScrollView
              style={picker ? { display: "none" } : undefined}
              accessibilityElementsHidden={!!picker}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
              contentContainerStyle={styles.content}
            >
              <InputValidity.Provider value={markInvalid}>{groupsFilter(filtering)}</InputValidity.Provider>
            </ScrollView>
          )}
          <ScrollView
            style={picking ? { display: "none" } : undefined}
            accessibilityElementsHidden={picking}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive"
            contentContainerStyle={styles.content}
          >
            {error && (
              <Text accessibilityRole="alert" style={{ color: colors.labelPrimary[scheme] }}>
                {t(error)}
              </Text>
            )}
            <InputValidity.Provider key={version} value={markInvalid}>
              {mode === "menu" && base && (
                <>
                  <Heading>{base.name}</Heading>
                  {supported && (
                    <SettingsGroup>
                      {base.type === "gallery" && (
                        <SettingsRow label={t("view.layout")} value={t("view.gallery")} press={() => changeMode("layout")} disabled={busy} />
                      )}
                      {(base.type === "board"
                        ? (["filter", "sort", "group", "columns"] as const)
                        : base.type === "calendar"
                          ? (["filter", "sort", "date"] as const)
                          : base.type === "timeline"
                            ? (["filter", "sort", "group", "date"] as const)
                            : (["filter", "sort", "group", "columns", "calculations"] as const)
                      ).map((section, index, all) => (
                        <SettingsRow
                          key={section}
                          label={t(labels[section])}
                          value={sectionValue(section, base)}
                          press={() => changeMode(section)}
                          disabled={busy}
                          last={index === all.length - 1}
                        />
                      ))}
                    </SettingsGroup>
                  )}
                  <SettingsGroup>
                    <SettingsRow label={t("common.rename")} value={base.name} press={() => changeMode("rename")} disabled={busy} />
                    <SettingsRow
                      label={t("view.duplicate")}
                      chevron={false}
                      disabled={busy || info.views.length >= 64}
                      press={() =>
                        void run({
                          kind: "create",
                          id: newId(),
                          type: base.type,
                          duplicateOf: base.id,
                          name: t("view.copyName", { name: base.name.slice(0, 80) }).slice(0, 100),
                        })
                      }
                    />
                    <SettingsRow
                      label={t("mobileSidebar.moveEarlier")}
                      chevron={false}
                      disabled={busy || viewIndex <= 0}
                      press={() => void run({ kind: "move", id: base.id, direction: -1 })}
                    />
                    <SettingsRow
                      label={t("mobileSidebar.moveLater")}
                      chevron={false}
                      disabled={busy || viewIndex < 0 || viewIndex >= info.views.length - 1}
                      press={() => void run({ kind: "move", id: base.id, direction: 1 })}
                      last
                    />
                  </SettingsGroup>
                  <SettingsGroup>
                    <SettingsRow
                      label={t("view.delete")}
                      chevron={false}
                      destructive
                      disabled={busy || info.views.length <= 1}
                      press={() =>
                        Alert.alert(t("view.delete"), t("view.confirmDelete", { name: base.name }), [
                          { text: t("common.cancel"), style: "cancel" },
                          { text: t("common.delete"), style: "destructive", onPress: () => void run({ kind: "delete", id: base.id }) },
                        ])
                      }
                      last
                    />
                  </SettingsGroup>
                </>
              )}
              {mode === "create" && (
                <ChoiceField
                  label={t("view.layout")}
                  value={type}
                  open={openPicker}
                  options={nativeViewTypes.map((id) => ({ id, label: t(`view.${id}`) }))}
                  change={(id) => {
                    if (isNativeView(id)) setType(id);
                  }}
                />
              )}
              {mode === "layout" && (
                <>
                  <ChoiceField
                    label={t("view.cardSize")}
                    value={config.cardSize ?? "medium"}
                    open={openPicker}
                    options={[
                      { id: "small", label: t("view.cardSmall") },
                      { id: "medium", label: t("view.cardMedium") },
                      { id: "large", label: t("view.cardLarge") },
                    ]}
                    change={(id) => update({ cardSize: id === "small" || id === "large" ? id : "medium" })}
                  />
                  <ChoiceField
                    label={t("view.showPreview")}
                    value={config.showPreview === false ? "hidden" : "shown"}
                    open={openPicker}
                    options={[
                      { id: "shown", label: t("view.shown") },
                      { id: "hidden", label: t("view.hidden") },
                    ]}
                    change={(id) => update({ showPreview: id === "shown" })}
                  />
                </>
              )}
              {(mode === "create" || mode === "rename") && (
                <Field
                  label={t("view.name")}
                  value={name}
                  placeholder={mode === "create" ? defaultName(type) : undefined}
                  onChangeText={setName}
                  maxLength={100}
                />
              )}
              {mode === "filter" && options && (
                <Filters
                  properties={props}
                  options={options}
                  rows={relatedRows}
                  openRows={(setting, index) => {
                    Keyboard.dismiss();
                    setRowsOf({ setting, index });
                  }}
                  choose={choose}
                  config={config}
                  creatable={creatable}
                  today={() => editorToday(info.timeZone)}
                  open={openPicker}
                  update={update}
                />
              )}
              {(mode === "filter" || mode === "calculations") && !options && !error && <Heading>{t("common.loading")}</Heading>}
              {mode === "sort" && (
                <>
                  {sorts.map((sort, index) => (
                    <View key={index} style={[styles.block, separator]}>
                      <ChoiceField
                        label={t("view.sort")}
                        value={sort.propertyId}
                        options={sortChoices}
                        open={openPicker}
                        change={(id) => setSort(index, { ...sort, propertyId: id })}
                      />
                      <ChoiceField
                        label={t("sort.direction")}
                        value={sort.direction}
                        open={openPicker}
                        options={[
                          { id: "asc", label: t("sort.asc") },
                          { id: "desc", label: t("sort.desc") },
                        ]}
                        change={(id) => setSort(index, { ...sort, direction: id === "desc" ? "desc" : "asc" })}
                      />
                      <View style={styles.row}>
                        <Action label={t("mobileSidebar.moveEarlier")} disabled={index === 0} press={() => update({ sorts: moveItem(sorts, index, -1) })} />
                        <Action
                          label={t("mobileSidebar.moveLater")}
                          disabled={index === sorts.length - 1}
                          press={() => update({ sorts: moveItem(sorts, index, 1) })}
                        />
                        <Action label={t("sort.remove")} press={() => update({ sorts: sorts.filter((_, i) => i !== index) })} />
                      </View>
                    </View>
                  ))}
                  <Action
                    label={t("sort.add")}
                    disabled={sorts.length >= 20 || !unusedSorts.length}
                    press={() => openPicker(t("view.sort"), "", unusedSorts, (propertyId) => update({ sorts: [...sorts, { propertyId, direction: "asc" }] }))}
                  />
                </>
              )}
              {mode === "group" && base?.type === "board" && (
                <>
                  {groupChoice("groupBy", boardGroupProperty(props, config), {
                    label: "view.columnPerValue",
                    optional: false,
                    // The cards can't be grouped by their columns' property.
                    more: (id) => (config.subGroupBy === id ? regroup("subGroupBy", null) : {}),
                  })}
                  {groupsShown("groupBy")}
                  {groupChoice("subGroupBy", boardSubGroupProperty(props, config), { without: boardGroupProperty(props, config)?.id })}
                  {groupsShown("subGroupBy")}
                  {!!(config.groupOrder?.length || config.subGroupOrder?.length) && (
                    <Action label={t("view.resetGroupOrder")} press={() => update({ groupOrder: [], subGroupOrder: [] })} />
                  )}
                </>
              )}
              {mode === "date" && (
                <ChoiceField
                  label={t("view.calendarBy")}
                  value={calendarProperty(props, config)?.id ?? ""}
                  open={openPicker}
                  options={props.filter(({ type }) => calendarPropertyTypes.includes(type)).map(({ id, name }) => ({ id, label: name }))}
                  change={(id) => update({ dateProperty: id })}
                />
              )}
              {mode === "group" && base?.type !== "board" && (
                <>
                  {groupChoice("groupBy", props.find(({ id }) => id === config.groupBy))}
                  {!!config.groupOrder?.length && <Action label={t("view.resetGroupOrder")} press={() => update({ groupOrder: [] })} />}
                </>
              )}
              {mode === "columns" &&
                orderedColumns(props, config.columns).map(({ col, prop }, index) => (
                  <View key={prop.id} style={[styles.block, separator]}>
                    <Heading>{prop.name}</Heading>
                    {base?.type !== "gallery" && base?.type !== "board" && (
                      <InputDraft
                        label={t("mobileView.columnWidth")}
                        initial={col.width?.toString() ?? ""}
                        maxLength={4}
                        keyboardType="number-pad"
                        placeholder={t("mobileView.defaultWidth")}
                        valid={(text) => !text || (/^\d+$/.test(text) && Number(text) >= 60 && Number(text) <= 1200)}
                        change={(text) =>
                          update({
                            columns: columns.map((entry) => (entry.propertyId === prop.id ? { ...col, width: text ? Number(text) : undefined } : entry)),
                          })
                        }
                      />
                    )}
                    {prop.type !== "title" && (
                      <View style={styles.row}>
                        <Action
                          label={t(col.hidden ? "view.hidden" : "view.shown")}
                          selected={!col.hidden}
                          press={() => update({ columns: columns.map((entry) => (entry.propertyId === prop.id ? { ...col, hidden: !col.hidden } : entry)) })}
                        />
                        <Action
                          label={t("mobileSidebar.moveEarlier")}
                          disabled={index <= (props.some(({ type }) => type === "title") ? 1 : 0)}
                          press={() => update({ columns: moveItem(columns, index, -1) })}
                        />
                        <Action
                          label={t("mobileSidebar.moveLater")}
                          disabled={index === columns.length - 1}
                          press={() => update({ columns: moveItem(columns, index, 1) })}
                        />
                      </View>
                    )}
                  </View>
                ))}
              {mode === "calculations" &&
                options &&
                props.map((prop) => {
                  const fns = calcFunctionsFor(options.calculationTypes[prop.id] ?? prop.type);
                  if (!fns.length) return null;
                  return (
                    <ChoiceField
                      key={prop.id}
                      label={t("table.calcOf", { name: prop.name })}
                      value={config.calculations?.[prop.id] ?? ""}
                      open={openPicker}
                      options={[none, ...fns.map((id) => ({ id, label: t(`calc.${id}`) }))]}
                      change={(id) => {
                        const calculations = { ...config.calculations };
                        if (id) calculations[prop.id] = id as CalcFunction;
                        else delete calculations[prop.id];
                        update({ calculations });
                      }}
                    />
                  );
                })}
            </InputValidity.Provider>
          </ScrollView>
        </NativeSheetContent>
      </SafeAreaView>
    </Modal>
  );
}
