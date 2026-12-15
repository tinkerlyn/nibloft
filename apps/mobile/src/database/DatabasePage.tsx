import { rowDefaults } from "./defaults";
import { FormControls } from "../forms/admin/FormControls";
import { canConfigureForms } from "../forms/admin/projection";
import { ViewControls } from "./view-config/ViewControls";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionSheetIOS, Alert, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import type { DatabaseRow, DatabaseViewInfo } from "../reuse/database";
import { usePluginCatalog } from "../plugins/usePluginCatalog";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { nativePageId } from "../sync/native";
import { AdvancedCellContext } from "./cells/advanced/context";
import { createReason } from "./cells/core/value";
import { commitDatabaseCell, createDatabaseRow, optionCreator } from "./writes";
import { ListView } from "./list/ListView";
import type { DatabaseModel, DatabaseSelection } from "./model";
import { canEditProperties, PropertySettings } from "./schema/PropertySettings";
import { NativeMenuButton, NativeSegmented, type NativeMenuItem } from "../../modules/popover";
import { newRowChoices, type RowActions } from "./rowActions";
import { TableView } from "./table/TableView";
import { useDatabase, useViewport } from "./useDatabase";
import type { Range } from "./table/window";

type Panel = "settings" | "create" | "properties" | "forms";
/** Menu id for "Add a view" in the views pull-down; view ids are UUIDs. */
const addViewItem = "add-view";

export type DatabasePageProps = {
  identity: AccountIdentity;
  databaseId: string;
  title: string;
  online: boolean;
  weekStartsOn: 0 | 1;
  viewCommands?: boolean;
  creatable?: readonly string[];
  rowTypes?: readonly string[];
  createFile?: (props?: string) => void;
  viewId?: string;
  selectView: (id?: string) => void;
  openRow: (id: string) => void;
  inspectRow: (id: string) => void;
  canEditRow: (id: string) => boolean;
  pendingCopies?: readonly { id: string; title: string }[];
  duplicateRow?: (row: DatabaseRow) => (() => void) | undefined;
  send: () => void;
};

export function DatabasePage(props: DatabasePageProps) {
  const selection = useMemo(() => ({ databaseId: props.databaseId }), [props.databaseId]);
  const { model, failed, refreshing } = useDatabase(props.identity, selection, props.online);
  return <DatabaseView {...props} selection={selection} model={model} failed={failed} refreshing={refreshing} />;
}

function DatabaseView({
  identity,
  title,
  online,
  weekStartsOn,
  viewCommands,
  creatable = [],
  rowTypes = [],
  createFile,
  viewId,
  selectView,
  openRow,
  inspectRow,
  canEditRow,
  duplicateRow,
  pendingCopies,
  send,
  selection,
  model,
  failed,
  refreshing,
}: DatabasePageProps & {
  selection: DatabaseSelection;
  model?: DatabaseModel;
  failed: boolean;
  refreshing: boolean;
}) {
  const { scheme, t } = useAccountPresentation();
  const plugins = usePluginCatalog();
  const { fontScale } = useWindowDimensions();
  const [subFolds, setSubFolds] = useState<ReadonlySet<string>>(() => new Set());
  const [groupFolds, setGroupFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const options = useMemo(() => ({ viewId, folded: subFolds, weekStartsOn }), [viewId, subFolds, weekStartsOn]);
  const { viewport, snapshot, editorOptions } = useViewport(model, selection, options);
  const { info, layout, rows, range, anchor, ready } = snapshot;
  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const accent = { color: colors.tint[scheme] };
  const largeText = fontScale >= 1.6;
  const [panel, setPanel] = useState<Panel>();
  const [segmentWidth, setSegmentWidth] = useState(240);
  const closePanel = useCallback(() => setPanel(undefined), []);
  const retainDraft = useCallback(() => model?.protectViewing(selection) ?? (() => undefined), [model, selection]);
  const latestInfo = useRef(info);
  latestInfo.current = info;

  const groupedViewId = info?.view?.id;
  const groupProperty = info?.view?.config.groupBy;
  useEffect(() => {
    const next = new Map<string, boolean>();
    setGroupFolds(next);
    viewport?.setFolds(next);
  }, [groupedViewId, groupProperty, viewport]);

  if (!info || !layout) {
    return (
      <View style={styles.empty}>
        <Text accessibilityRole="header" accessibilityLabel={title} maxFontSizeMultiplier={2} style={[styles.title, foreground]}>
          {title}
        </Text>
        <Text style={secondary}>
          {refreshing || (!failed && model && !ready)
            ? t("common.loading")
            : failed || snapshot.failed
              ? t("mobileSidebar.loadFailed")
              : online
                ? t("database.notFound")
                : t("mobileSidebar.notDownloaded")}
        </Text>
        {ready && viewId && (
          <Pressable onPress={() => selectView(undefined)} accessibilityRole="button" style={styles.button}>
            <Text style={accent}>{t("view.tabs")}</Text>
          </Pressable>
        )}
      </View>
    );
  }

  const createDisabled = createReason(info);
  const rowChoices = newRowChoices(t, rowTypes, !!createFile);
  const createRow = async (choice: string, after?: string, group?: string) => {
    if (!model) return;
    const pageType = rowChoices.find(({ id }) => id === choice)?.id;
    if (!pageType) return;
    if (pageType === "file") return createFile?.(JSON.stringify(rowDefaults(info, identity.userId, weekStartsOn, group, plugins).values));
    const id = await createDatabaseRow(model, selection, info, identity.userId, weekStartsOn, nativePageId, { after, group, plugins, pageType });
    if (!id) return;
    send();
    if (pageType !== "document") openRow(id);
    else if (info.view?.type === "list") inspectRow(id);
  };
  const insert = (choice: string, after?: string, group?: string) =>
    void createRow(choice, after, group).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
  const actions: RowActions = {
    open: openRow,
    inspect: inspectRow,
    canEdit: canEditRow,
    duplicate: duplicateRow,
    retainDraft,
    draft: (rowId, propertyId) => model?.cellDraft(selection, rowId, propertyId),
    createOption: optionCreator(model, selection, info, () => latestInfo.current, nativePageId, send),
    createBelow(after, group) {
      const choices = newRowChoices(t, rowTypes);
      if (choices.length === 1) return insert("document", after, group);
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: t("table.addRowBelow"),
          options: [...choices.map(({ title }) => title), t("common.cancel")],
          cancelButtonIndex: choices.length,
          userInterfaceStyle: scheme,
        },
        (index) => {
          const choice = choices[index];
          if (choice) insert(choice.id, after, group);
        },
      );
    },
    async commit(rowId, prop, value, expected, relatedRows) {
      if (!model) return;
      await commitDatabaseCell(model, selection, info!, canEditRow(rowId), rowId, prop, value, undefined, expected, relatedRows);
      send();
    },
  };
  const available = !info.view || info.view.type === "list" || info.view.type === "table";
  const Renderer = info.view?.type === "list" ? ListView : TableView;

  function groupFold(key: string, folded: boolean) {
    const next = new Map(groupFolds).set(key, folded);
    setGroupFolds(next);
    viewport?.setFolds(next);
  }
  function subItemFold(id: string) {
    const next = new Set(subFolds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSubFolds(next);
  }
  function changeRange(next: Range, anchorIndex?: number) {
    viewport?.setFolds(groupFolds);
    viewport?.setRange(next, anchorIndex);
  }

  const canChangeViews = !!(viewCommands && info.canConfigureViews && model);
  const canEditForms = !!(model?.supportsPropertyCommands() && canConfigureForms(selection, info.schema));
  const moreMenu = JSON.stringify(
    [
      canChangeViews && info.view && { id: "settings", title: t("mobileView.settings"), symbol: "slider.horizontal.3", group: "view" },
      canChangeViews && { id: "create", title: t("view.add"), symbol: "plus.rectangle.on.rectangle", group: "view", disabled: info.views.length >= 64 },
      model &&
        canEditProperties(model, selection, info) && { id: "properties", title: t("row.properties"), symbol: "list.bullet.rectangle", group: "database" },
      canEditForms && { id: "forms", title: t("mobileForm.title"), symbol: "doc.text", group: "database" },
    ].filter(Boolean) satisfies (NativeMenuItem | false | undefined | null)[],
  );
  const viewsMenu = JSON.stringify([
    ...info.views.map((view): NativeMenuItem => ({
      id: view.id,
      title: view.name || t(viewLabel(view.type)),
      symbol: view.id === info.view?.id ? "checkmark" : undefined,
      group: "views",
    })),
    ...(canChangeViews ? [{ id: addViewItem, title: t("view.add"), symbol: "plus", group: "add", disabled: info.views.length >= 64 }] : []),
  ]);

  return (
    <View style={[styles.page, { backgroundColor: colors.background[scheme] }]}>
      <Text
        accessibilityRole="header"
        accessibilityLabel={info.schema.database?.title || title}
        numberOfLines={2}
        maxFontSizeMultiplier={2}
        style={[styles.title, styles.titleInset, foreground]}
      >
        {info.schema.database?.title || title}
      </Text>
      <View style={[styles.controls, largeText && styles.stackedControls, { borderColor: colors.separator[scheme] }]}>
        {/* Views: a segmented control for a few, a pull-down otherwise (DB-6). */}
        {info.views.length <= 4 && !largeText ? (
          <View style={styles.tabs}>
            <NativeSegmented
              accessibilityLabel={t("view.tabs")}
              items={JSON.stringify(info.views.map((view) => ({ id: view.id, title: view.name || t(viewLabel(view.type)) })))}
              selected={info.view?.id ?? ""}
              onSelect={({ nativeEvent }) => {
                if (nativeEvent.id !== info.view?.id) selectView(nativeEvent.id);
              }}
              onContentWidth={({ nativeEvent }) => setSegmentWidth(nativeEvent.width)}
              style={{ height: 32, width: segmentWidth, maxWidth: "100%" }}
            />
          </View>
        ) : (
          <View style={largeText ? styles.stackedTabs : styles.tabs}>
            <NativeMenuButton
              accessibilityLabel={t("view.tabs")}
              label={t("view.tabs")}
              title={info.view ? info.view.name || t(viewLabel(info.view.type)) : t("view.tabs")}
              symbol="chevron.down"
              color={colors.labelPrimary[scheme]}
              menu={viewsMenu}
              onMenuAction={({ nativeEvent }) => {
                if (nativeEvent.id === addViewItem) setPanel("create");
                else if (nativeEvent.id !== info.view?.id) selectView(nativeEvent.id);
              }}
              style={styles.viewsButton}
            />
          </View>
        )}
        {model && <PropertySettings {...{ model, selection, info, online, send }} open={panel === "properties"} onClose={closePanel} />}
        {canChangeViews && model && (
          <ViewControls
            info={info}
            creatable={creatable}
            newId={nativePageId}
            editorOptions={editorOptions}
            open={panel === "settings" ? "menu" : panel === "create" ? "create" : undefined}
            onClose={closePanel}
            submit={async (action) => {
              const selected = await model.changeView(selection, action);
              if (action.kind === "delete") selectView(undefined);
              else selectView(selected);
              send();
            }}
          />
        )}
        {canEditForms && model && (
          <FormControls model={model} selection={selection} newId={nativePageId} send={send} open={panel === "forms"} onClose={closePanel} />
        )}
        {rowChoices.length > 1 && !createDisabled ? (
          <NativeMenuButton
            accessibilityLabel={t("table.newRow")}
            label={t("table.newRow")}
            title={t("table.newRow")}
            symbol="plus"
            color={colors.tint[scheme]}
            style={styles.viewsButton}
            menu={JSON.stringify(rowChoices)}
            onMenuAction={({ nativeEvent }) => insert(nativeEvent.id)}
          />
        ) : (
          <Pressable
            accessibilityRole="button"
            disabled={!!createDisabled}
            accessibilityState={{ disabled: !!createDisabled }}
            accessibilityHint={createDisabled && t(createDisabled)}
            accessibilityLabel={t("table.newRow")}
            style={styles.button}
            onPress={() => insert("document")}
          >
            <Text style={createDisabled ? secondary : accent}>{"+ " + t("table.newRow")}</Text>
          </Pressable>
        )}
        {/* View settings, Add a view, Properties and Forms share one menu (DB-6). */}
        {moreMenu !== "[]" && (
          <NativeMenuButton
            accessibilityLabel={t("mobileSidebar.more")}
            label={t("mobileSidebar.more")}
            symbol="ellipsis.circle"
            color={colors.tint[scheme]}
            menu={moreMenu}
            onMenuAction={({ nativeEvent }) => setPanel(nativeEvent.id as Panel)}
            style={styles.more}
          />
        )}
      </View>
      {createDisabled && <Text style={[styles.note, secondary]}>{t(createDisabled)}</Text>}
      {!available && (
        <Text style={[styles.note, secondary]} numberOfLines={1} accessibilityLabel={t("mobileDatabase.fallback", { view: t(viewLabel(info.view!.type)) })}>
          {t("mobileDatabase.fallback", { view: t(viewLabel(info.view!.type)) })}
        </Text>
      )}
      {!!pendingCopies?.length && (
        <ScrollView style={{ maxHeight: 180 }} contentContainerStyle={styles.tabContent}>
          {pendingCopies.map((copy) => (
            <Text key={copy.id} accessibilityLiveRegion="polite" style={[styles.note, secondary]}>
              {copy.title || t("common.untitled")} · {t("sync.pending", { count: 1 })}
            </Text>
          ))}
        </ScrollView>
      )}
      {!info.count && !pendingCopies?.length && <Text style={[styles.note, secondary]}>{t("view.noRows")}</Text>}
      <AdvancedCellContext.Provider value={{ model, selection, weekStartsOn, online }}>
        <Renderer
          info={info}
          source={layout}
          rows={rows}
          range={range}
          anchor={anchor}
          onRange={changeRange}
          groupFold={groupFold}
          subItemFold={subItemFold}
          subItemFolded={subFolds}
          rowActions={actions}
          scale={fontScale}
        />
      </AdvancedCellContext.Provider>
    </View>
  );
}

function viewLabel(type: DatabaseViewInfo["type"]) {
  return `view.${type}` as const;
}

const styles = StyleSheet.create({
  page: { flex: 1, minWidth: 0 },
  empty: { padding: space[4], gap: space[2] },
  title: { fontSize: typography.pageTitle.size, fontWeight: typography.pageTitle.weight },
  titleInset: { paddingHorizontal: space[4], paddingTop: space[2] },
  controls: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    paddingHorizontal: space[2],
    gap: space[1],
    paddingVertical: space[1],
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabs: { flex: 1, minWidth: 96, flexDirection: "row", alignItems: "center" },
  viewsButton: { height: hitTarget.min, minWidth: 120, maxWidth: 320 },
  more: { width: hitTarget.min, height: hitTarget.min },
  stackedControls: { flexDirection: "column", alignItems: "stretch" },
  stackedTabs: { width: "100%" },
  tabContent: { alignItems: "center", gap: space[1] },
  button: { minHeight: hitTarget.min, paddingHorizontal: space[2], paddingVertical: space[1], justifyContent: "center", borderRadius: radius.control },
  note: { paddingHorizontal: space[4], paddingVertical: space[1] },
});
