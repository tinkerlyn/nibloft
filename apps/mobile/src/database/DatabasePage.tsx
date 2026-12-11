import { FormControls } from "../forms/admin/FormControls";
import { canConfigureForms } from "../forms/admin/projection";
import { ViewControls } from "./view-config/ViewControls";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import type { DatabaseRow, DatabaseViewInfo } from "../reuse/database";
import { usePluginCatalog } from "../plugins/usePluginCatalog";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { nativePageId } from "../sync/native";
import { AdvancedCellContext } from "./cells/advanced/context";
import { createReason } from "./cells/core/value";
import { commitDatabaseCell, createDatabaseRow } from "./writes";
import { ListView } from "./list/ListView";
import type { DatabaseModel, DatabaseSelection } from "./model";
import { PropertySettings } from "./schema/PropertySettings";
import type { RowActions } from "./rowActions";
import { TableView } from "./table/TableView";
import { useDatabase, useViewport } from "./useDatabase";
import type { Range } from "./table/window";

export type DatabasePageProps = {
  identity: AccountIdentity;
  databaseId: string;
  title: string;
  online: boolean;
  weekStartsOn: 0 | 1;
  viewCommands?: boolean;
  creatable?: readonly string[];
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
  const retainDraft = useCallback(() => model?.protectViewing(selection) ?? (() => undefined), [model, selection]);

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
  const actions: RowActions = {
    open: openRow,
    inspect: inspectRow,
    canEdit: canEditRow,
    duplicate: duplicateRow,
    retainDraft,
    draft: (rowId, propertyId) => model?.cellDraft(selection, rowId, propertyId),
    async create(after, group) {
      if (!model) return;
      const id = await createDatabaseRow(model, selection, info!, identity.userId, weekStartsOn, nativePageId, after, group, plugins);
      if (!id) return;
      send();
      if (info?.view?.type === "list") inspectRow(id);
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
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          style={largeText ? styles.stackedTabs : styles.tabs}
          accessibilityLabel={t("view.tabs")}
          contentContainerStyle={styles.tabContent}
        >
          {info.views.map((view) => {
            const active = view.id === info.view?.id;
            return (
              <Pressable
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                key={view.id}
                onPress={() => {
                  if (!active) selectView(view.id);
                }}
                style={[styles.button, active && { backgroundColor: colors.fillSelected[scheme] }]}
              >
                <Text numberOfLines={1} style={active ? foreground : secondary}>
                  {view.name || t(viewLabel(view.type))}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
        {model && <PropertySettings {...{ model, selection, info, online, send }} />}
        {viewCommands && info.canConfigureViews && model && (
          <ViewControls
            info={info}
            creatable={creatable}
            newId={nativePageId}
            editorOptions={editorOptions}
            submit={async (action) => {
              const selected = await model.changeView(selection, action);
              if (action.kind === "delete") selectView(undefined);
              else selectView(selected);
              send();
            }}
          />
        )}
        {model?.supportsPropertyCommands() && canConfigureForms(selection, info.schema) && (
          <FormControls model={model} selection={selection} newId={nativePageId} send={send} />
        )}
        <Pressable
          accessibilityRole="button"
          disabled={!!createDisabled}
          accessibilityState={{ disabled: !!createDisabled }}
          accessibilityHint={createDisabled && t(createDisabled)}
          accessibilityLabel={t("table.newRow")}
          style={[styles.button, !createDisabled && { backgroundColor: colors.fillSecondary[scheme] }]}
          onPress={() => {
            void actions.create().catch(() => Alert.alert(t("mobileSidebar.editFailed")));
          }}
        >
          <Text style={createDisabled ? secondary : accent}>{"+ " + t("table.newRow")}</Text>
        </Pressable>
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
  tabs: { flex: 1, minWidth: 96 },
  stackedControls: { flexDirection: "column", alignItems: "stretch" },
  stackedTabs: { width: "100%" },
  tabContent: { alignItems: "center", gap: space[1] },
  button: { minHeight: hitTarget.min, paddingHorizontal: space[2], paddingVertical: space[1], justifyContent: "center", borderRadius: radius.control },
  note: { paddingHorizontal: space[4], paddingVertical: space[1] },
});
