import { rowDefaults } from "./defaults";
import { FormControls } from "../forms/admin/FormControls";
import { canConfigureForms } from "../forms/admin/projection";
import { viewField } from "./view-config/command";
import { relatedRowsOf } from "./view-config/relatedRows";
import { failureText } from "./refusals";
import { ViewControls } from "./view-config/ViewControls";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, ActionSheetIOS, Alert, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { isActiveFilter, needsPage, orderedColumns, subItemProps, viewFilters, type CellValue, type DatabaseRow, type DatabaseViewInfo, type ViewConfig } from "../reuse/database";
import { projectOf } from "../reuse/rowRights";
import { usePluginCatalog } from "../plugins/usePluginCatalog";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { PageAction } from "../design/PageAction";
import { colors, layout, space, typography } from "../design/tokens";
import { usePageInset } from "../shell/GutterFrame";
import { nativePageId } from "../sync/native";
import { AdvancedCellContext } from "./cells/advanced/context";
import { createReason, orderingNotice, writeReason } from "./cells/core/value";
import { canOrder, sortedBy } from "./ordering";
import { commitDatabaseCell, commitRowMove, createDatabaseRow, optionCreator, type RowMove } from "./writes";
import { BoardView } from "./board/BoardView";
import { CalendarView, type CalendarWrite } from "./calendar/CalendarView";
import { TimelineView } from "./timeline/TimelineView";
import { useKeyedWindows } from "./windows/useKeyedWindows";
import { GalleryView } from "./gallery/GalleryView";
import { ListView } from "./list/ListView";
import type { DatabaseModel, DatabaseSelection, ViewOptions } from "./model";
import { editsDatabase, making, mayChangeRow } from "./model/rights";
import { projectAsker } from "./askProject";
import { placeNewRow, withProject } from "./newRow";
import { canEditProperties, PropertySettings } from "./schema/PropertySettings";
import { ProjectionAction } from "./ProjectionAction";
import { CopyNotice } from "./CopyNotice";
import { DatabaseToolbar } from "./DatabaseToolbar";
import type { NativeMenuItem } from "../../modules/popover";
import { newRowChoices, type RowActions } from "./rowActions";
import { databaseRowHeight } from "./table/columns";
import { TableView } from "./table/TableView";
import { columnsForMany, SelectionBar } from "./manyRows/SelectionBar";
import { useRowSelection } from "./manyRows/selection";
import { useDatabase, useViewport } from "./useDatabase";
import type { Range } from "./table/window";

const LinkKindsSheet = lazy(async () => ({ default: (await import("./links/LinkKindsSheet")).LinkKindsSheet }));
const TaskListSheet = lazy(async () => ({ default: (await import("./schema/TaskListSheet")).TaskListSheet }));

type Panel = "settings" | "create" | "properties" | "forms" | "structure" | "tasks";

export type DatabasePageProps = {
  identity: AccountIdentity;
  databaseId: string;
  title: string;
  online: boolean;
  /** Set while this app is too old for the server, which keeps copies as they are. Asks the server again. */
  outdated?: () => Promise<unknown>;
  weekStartsOn: 0 | 1;
  viewCommands?: boolean;
  creatable?: readonly string[];
  rowTypes?: readonly string[];
  createFile?: (props?: string) => void;
  viewId?: string;
  selectView: (id?: string) => void;
  openRow: (id: string, databaseId?: string) => void;
  inspectRow: (id: string) => void;
  canEditRow: (id: string) => boolean;
  pendingCopies?: readonly { id: string; title: string }[];
  duplicateRow?: (row: DatabaseRow) => (() => void) | undefined;
  /** The bell of the view that is open. `filtered`: it has a filter. */
  bell?: (view: DatabaseViewInfo, filtered: boolean) => ReactNode;
  send: () => void;
};

export function DatabasePage(props: DatabasePageProps) {
  const selection = useMemo(() => ({ databaseId: props.databaseId }), [props.databaseId]);
  const { model, failed } = useDatabase(props.identity, selection);
  return <DatabaseView {...props} selection={selection} model={model} failed={failed} />;
}

/** As high as a section's view gets before it is opened in full: 28rem, as on the web. */
const SECTION_HEIGHT = 448;
/** What stays free above and below one that is opened in full, so that the page can still be scrolled past it. */
const SECTION_MARGIN = 128;
const NO_GROUPS: ReadonlySet<string> = new Set();

/** The view stands in a section on the page of a row: it alone, in a box of limited height, and never set up from there. */
type InSection = {
  at: NonNullable<ViewOptions["section"]>;
  /** Of what the page is scrolled in. */
  paneHeight: () => Promise<number>;
  onEditing: () => () => void;
};

export function DatabaseView({
  identity,
  title,
  online,
  outdated,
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
  bell,
  send,
  selection,
  model,
  failed,
  section,
}: DatabasePageProps & {
  selection: DatabaseSelection;
  model?: DatabaseModel;
  failed: boolean;
  section?: InSection;
}) {
  const { scheme, t } = useAccountPresentation();
  const plugins = usePluginCatalog();
  const { fontScale } = useWindowDimensions();
  const inset = usePageInset();
  const sideInset = inset ? { paddingHorizontal: inset } : undefined;
  const [subFolds, setSubFolds] = useState<ReadonlySet<string>>(() => new Set());
  const [groupFolds, setGroupFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const options = useMemo(() => ({ viewId, folded: subFolds, weekStartsOn, section: section?.at }), [viewId, subFolds, weekStartsOn, section?.at]);
  const { viewport, snapshot, editorOptions } = useViewport(model, selection, options);
  const { info, layout, rows, range, anchor, ready } = snapshot;
  const isBoard = info?.view?.type === "board";
  const isCalendar = info?.view?.type === "calendar";
  const isTimeline = info?.view?.type === "timeline";
  const keyed = isBoard || isCalendar;
  // A board reads its own windows, one per column, and a calendar one per day on screen; the page's viewport then
  // only follows the view's state.
  const board = useKeyedWindows(keyed ? viewport : undefined);
  useEffect(() => {
    if (keyed) viewport?.setRange({ start: 0, end: 0 });
  }, [keyed, viewport]);
  const closedGroups = useMemo(
    () => new Set(layout?.segments.flatMap(({ supplement }) => (supplement?.kind === "group" && supplement.folded ? [supplement.group.key] : []))),
    [layout],
  );
  const picking = useRowSelection(
    viewport,
    info?.view ? JSON.stringify([viewId, weekStartsOn, info.view.id, info.view.type]) : undefined,
    isBoard ? NO_GROUPS : closedGroups,
    (row) => !!info && mayChangeRow(info.schema, row) && canEditRow(row.id),
  );
  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const [panel, setPanel] = useState<Panel>();
  /** The column whose header opened the Properties sheet. */
  const [editedColumn, setEditedColumn] = useState<string>();
  const closePanel = useCallback(() => {
    setPanel(undefined);
    setEditedColumn(undefined);
  }, []);
  const onEditing = section?.onEditing;
  const retainDraft = useCallback(() => {
    const release = model?.protectViewing(selection);
    const done = onEditing?.();
    return () => {
      release?.();
      done?.();
    };
  }, [model, selection, onEditing]);
  /** Opened in full: as high as the page leaves. */
  const [full, setFull] = useState<number>();
  const relatedRows = useMemo(() => model && relatedRowsOf(model, selection, online), [model, online, selection]);
  const relatedColumns = useCallback((databaseId: string) => model?.relatedColumns(databaseId, online) ?? Promise.resolve(undefined), [model, online]);
  const latestInfo = useRef(info);
  latestInfo.current = info;

  const groupedViewId = info?.view?.id;
  const groupProperty = info?.view?.config.groupBy;
  const folded = useRef<{ viewport: typeof viewport; grouping: string }>(undefined);
  useEffect(() => {
    // Without a view the copy is being read anew, after a change of access: the folds stay for when it is back.
    if (groupedViewId === undefined) return;
    const grouping = JSON.stringify([groupedViewId, groupProperty]);
    if (folded.current?.viewport === viewport && folded.current?.grouping === grouping) return;
    folded.current = { viewport, grouping };
    const next = new Map<string, boolean>();
    setGroupFolds(next);
    viewport?.setFolds(next);
  }, [groupedViewId, groupProperty, viewport]);

  // The empty columns of the board on screen: asked for when it opens, when its columns change, and when a connection is back.
  const relations = info?.relatedGroups && JSON.stringify([info.view?.id, info.relatedGroups.groupBy?.chosen, info.relatedGroups.subGroupBy?.chosen, info.view?.config.groupBy, info.view?.config.subGroupBy]);
  const boardId = relations && info?.view?.id;
  useEffect(() => {
    if (!model || !online || !relations || !boardId) return;
    const controller = new AbortController();
    const hide = model.relatedGroups.show(selection, boardId);
    void model.relatedGroups.refresh(selection, boardId, controller.signal).catch(() => undefined);
    return () => {
      hide();
      controller.abort();
    };
  }, [model, online, relations, boardId, selection]);

  if (section && (!info || !layout)) return <ProjectionAction key="projection" {...{ model, selection, online }} />;
  if (!info || !layout) {
    return (
      <View style={[styles.empty, sideInset]}>
        <Text accessibilityRole="header" accessibilityLabel={title} maxFontSizeMultiplier={2} style={[styles.title, foreground]}>
          {title}
        </Text>
        <ProjectionAction key="projection" {...{ model, selection, online }} />
        {(failed || snapshot.failed) && <Text style={secondary}>{t("mobileDatabase.loadFailed")}</Text>}
        {ready && viewId && <PageAction scheme={scheme} label={t("view.tabs")} title={t("view.tabs")} onPress={() => selectView(undefined)} />}
      </View>
    );
  }

  const draftOf = (group?: string, lane?: string, values?: Record<string, CellValue>) => {
    const defaults = rowDefaults(info, identity.userId, weekStartsOn, group, plugins, lane);
    return { ...defaults, values: { ...defaults.values, ...values } };
  };
  /** Whether a row can be made there: in the project that the place names, if they may make rows in some only. */
  const creates = (group?: string, lane?: string, values?: Record<string, CellValue>, near?: DatabaseRow) =>
    editsDatabase(info.schema) || placeNewRow(info, draftOf(group, lane, values), near) !== null;
  const createDisabled = createReason(info);
  const newDisabled = createDisabled ?? (creates() ? undefined : "mobileDatabase.noNewRowHere");
  const ask = projectAsker(t, scheme);
  const rowChoices = newRowChoices(t, rowTypes, !!createFile && !createDisabled);
  const createRow = async (choice: string, near?: DatabaseRow, group?: string, lane?: string, values?: Record<string, CellValue>, after = near?.id) => {
    if (!model) return;
    const pageType = rowChoices.find(({ id }) => id === choice)?.id;
    if (!pageType) return;
    if (pageType === "file") {
      const draft = await withProject(info, draftOf(group, lane, values), ask);
      return draft && createFile?.(JSON.stringify(draft.values));
    }
    const id = await createDatabaseRow(model, selection, info, identity.userId, weekStartsOn, nativePageId, { after, near, group, lane, plugins, pageType, values, ask });
    if (!id) return;
    send();
    if (pageType !== "document" || info.view?.type === "gallery") openRow(id);
    else if (info.view?.type === "list" || info.view?.type === "board" || info.view?.type === "calendar" || info.view?.type === "timeline") inspectRow(id);
  };
  const insert = (choice: string, ...place: [near?: DatabaseRow, group?: string, lane?: string, values?: Record<string, CellValue>, after?: string]) =>
    void createRow(choice, ...place).catch((error: unknown) => Alert.alert(failureText(error, t)));
  /** `values`: a calendar's new row takes the day it was added on. */
  function chooseRow(near?: DatabaseRow, group?: string, lane?: string, values?: Record<string, CellValue>) {
    const choices = near ? newRowChoices(t, rowTypes) : rowChoices;
    if (choices.length === 1) return insert("document", near, group, lane, values);
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: t(near ? "table.addRowBelow" : "table.newRow"),
        options: [...choices.map(({ title }) => title), t("common.cancel")],
        cancelButtonIndex: choices.length,
        userInterfaceStyle: scheme,
      },
      (index) => {
        const choice = choices[index];
        if (choice) insert(choice.id, near, group, lane, values);
      },
    );
  }
  const actions: RowActions = {
    open: openRow,
    inspect: inspectRow,
    canEdit: (row) => mayChangeRow(info.schema, row) && canEditRow(row.id),
    duplicate: duplicateRow,
    retainDraft,
    draft: (rowId, propertyId) => model?.cellDraft(selection, rowId, propertyId),
    createOption: optionCreator(model, selection, info, () => latestInfo.current, nativePageId, send),
    create: createDisabled ? undefined : (group, lane) => chooseRow(undefined, group, lane),
    creates,
    createBelow: chooseRow,
    createsBelow: (row, group) => creates(group, undefined, undefined, row),
    addSubItem: createDisabled ? undefined : addSubItem,
    async commit(rowId, prop, value, expected, relatedRows, live, links) {
      if (!model) return;
      await commitDatabaseCell(model, selection, info!, canEditRow(rowId), rowId, prop, value, undefined, expected, relatedRows, live, links);
      send();
    },
  };
  const editable = !writeReason(info);
  /**
   * One edit through the account's offline queue: its groups and its place change together, or not at all. Done once the
   * view has been read again: until then the row is drawn where it was let go.
   */
  async function moveRow(move: RowMove) {
    if (!model) return;
    const moved = viewport?.still();
    try {
      await commitRowMove(model, selection, info!, canEditRow(move.rowId), move);
      send();
      await Promise.all([viewport?.settled(), board.windows?.settled()]);
    } finally {
      moved?.();
    }
  }
  if (editable) actions.move = moveRow;
  if (canOrder(info)) {
    actions.step = ({ row }, step, group) => {
      const run = async () => {
        const to = await viewport?.reader().stepOf?.(row.id, step, group);
        if (!to) return;
        await moveRow({ rowId: row.id, place: to.place });
        if (!keyed) await viewport?.show(row.id, group);
        AccessibilityInfo.announceForAccessibility(t("order.now", { name: row.title || t("common.untitled"), place: to.index + 1, count: to.count }));
      };
      void run().catch((error: unknown) => Alert.alert(failureText(error, t)));
    };
  }
  /** As "Add a sub-item" on the web: a row whose parent is `parent`, placed after its last sub-item. */
  function addSubItem(parent: DatabaseRow) {
    const sub = subItemProps(info!.schema.properties);
    if (!sub) return;
    // The device knows the sub-items' ids in the order they were added, the most recent last.
    const children = parent.values[sub.children.id];
    const after = (Array.isArray(children) ? (children as string[]) : []).filter((id) => id !== parent.id).at(-1) ?? parent.id;
    // It goes with its parent: into the same project, wherever the view would put a new one.
    const rights = making(info!.schema);
    const project = editsDatabase(info!.schema) ? null : projectOf(rights, parent);
    insert("document", parent, undefined, undefined, { ...(project && { [rights.accessPropertyId!]: [project] }), [sub.parent.id]: [parent.id] }, after);
  }
  const Renderer = info.view?.type === "gallery" ? GalleryView : info.view?.type === "list" ? ListView : TableView;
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

  const canChangeViews = !!(!section && viewCommands && info.canConfigureViews && model);
  const configureView =
    canChangeViews && info.view
      ? async (config: ViewConfig) => {
          const view = info.view!;
          const expected = Object.fromEntries(Object.keys(config).map((key) => ["config:" + key, viewField(view, "config:" + key)]));
          const placementId = info.schema.linked?.inherited ? nativePageId() : undefined;
          const selected = await model!.changeView(selection, { kind: "update", id: view.id, patch: { config }, expected, placementId });
          if (selected !== view.id) selectView(selected);
          send();
        }
      : undefined;
  const viewType = info.view?.type;
  const showsColumns = viewType === "table" || viewType === "board" || viewType === "list" || viewType === "gallery";
  const viewColumns = orderedColumns(info.schema.properties, info.view?.config.columns).map(({ col }) => col);
  const visibility = configureView && showsColumns ? {
    hidden: (id: string) => !!viewColumns.find(({ propertyId }) => propertyId === id)?.hidden,
    setHidden: (id: string, hidden: boolean) =>
      configureView({ columns: viewColumns.map((col) => (col.propertyId === id ? { ...col, hidden } : col)) })
        .catch((error: unknown) => Alert.alert(failureText(error, t))),
  } : undefined;
  // Not of one that depends on the page it is shown on: it lets no row in without it.
  const watched = !section && info.view && !needsPage(info.view.config) ? info.view : undefined;
  const filterContext = { properties: info.schema.properties, rows: [] };
  const canEditForms = !!(!section && model?.supportsPropertyCommands() && canConfigureForms(selection, info.schema));
  const canEditColumns = !section && !!model && canEditProperties(model, selection, info);
  const editColumn = canEditColumns ? (id: string) => {
    setEditedColumn(id);
    setPanel("properties");
  } : undefined;
  const manyColumns = columnsForMany(info.schema);
  const canSelect =
    !!model?.supportsManyRows() &&
    (viewType === "table" || viewType === "list" || viewType === "board") &&
    info.count > 0 &&
    manyColumns.own.length + manyColumns.others.length > 0;
  const moreMenu = JSON.stringify(
    [
      canSelect && !picking.selecting && { id: "select", title: t("mobileDatabase.select"), symbol: "checkmark.circle", group: "rows" },
      canChangeViews && info.view && { id: "settings", title: t("mobileView.settings"), symbol: "slider.horizontal.3", group: "view" },
      canChangeViews && { id: "create", title: t("view.add"), symbol: "plus.rectangle.on.rectangle", group: "view", disabled: info.views.length >= 64 },
      canEditColumns && { id: "properties", title: t("row.properties"), symbol: "list.bullet.rectangle", group: "database" },
      canEditColumns && model.linkKinds.supported() && { id: "structure", title: t("subItems.section"), symbol: "list.bullet.indent", group: "database" },
      canEditColumns && { id: "tasks", title: t("taskList.use"), symbol: "checklist", group: "database" },
      canEditForms && { id: "forms", title: t("mobileForm.title"), symbol: "doc.text", group: "database" },
    ].filter(Boolean) satisfies (NativeMenuItem | false | undefined | null)[],
  );

  // A table or list is as high as its rows. The others have none: they fill the box, and scroll in it.
  const lines = viewType === "table" || viewType === "list" ? layout.count + (viewType === "table" ? 1 : 0) + (sortedBy(info).length ? 1 : 0) : undefined;
  const needed = lines === undefined ? Infinity : lines * databaseRowHeight(fontScale) + space[1];
  const openFull = async () => {
    const pane = await section!.paneHeight();
    setFull(Math.max(SECTION_HEIGHT, pane - SECTION_MARGIN));
  };
  return (
    <View style={[!section && styles.page, { backgroundColor: colors.background[scheme] }]}>
      {!section && (
        <Text
          accessibilityRole="header"
          accessibilityLabel={info.schema.database?.title || title}
          numberOfLines={2}
          maxFontSizeMultiplier={2}
          style={[styles.title, styles.titleInset, sideInset, foreground]}
        >
          {info.schema.database?.title || title}
        </Text>
      )}
      <DatabaseToolbar
        info={section ? { views: [], view: info.view } : info}
        lead={
          section &&
          (full !== undefined || needed > SECTION_HEIGHT) && (
            <PageAction
              scheme={scheme}
              label={t(full === undefined ? "view.sectionFull" : "view.sectionLess")}
              title={t(full === undefined ? "view.sectionFull" : "view.sectionLess")}
              symbol={full === undefined ? "arrow.up.left.and.arrow.down.right" : "arrow.down.right.and.arrow.up.left"}
              onPress={() => (full === undefined ? void openFull() : setFull(undefined))}
            />
          )
        }
        scale={fontScale}
        selectView={selectView}
        addView={canChangeViews ? () => setPanel("create") : undefined}
        rowChoices={rowChoices}
        disabledReason={newDisabled && t(newDisabled)}
        insert={insert}
        bell={watched && bell?.(watched, viewFilters(watched.config).some((filter) => isActiveFilter(filter, filterContext)))}
        moreMenu={moreMenu}
        showPanel={(id) => (id === "select" ? picking.start() : setPanel(id as Panel))}
      />
      {model && !section && (
        <PropertySettings {...{ model, selection, info, online, send, visibility, openRow }} column={editedColumn} open={panel === "properties"} onClose={closePanel} />
      )}
      {canEditColumns && panel === "structure" && (
        <Suspense fallback={null}>
          <LinkKindsSheet {...{ model, selection, online, send, openRow }} close={closePanel} />
        </Suspense>
      )}
      {canEditColumns && panel === "tasks" && (
        <Suspense fallback={null}>
          <TaskListSheet {...{ model, selection, send }} close={closePanel} />
        </Suspense>
      )}
      {canChangeViews && model && relatedRows && (
        <ViewControls
          info={info}
          creatable={creatable}
          newId={nativePageId}
          editorOptions={editorOptions}
          relatedRows={relatedRows}
          relatedColumns={relatedColumns}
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
      <CopyNotice {...{ model, online, outdated }} shown={selection} style={[styles.note, sideInset]} />
      {createDisabled && <Text style={[styles.note, sideInset, secondary]}>{t(createDisabled)}</Text>}
      {orderingNotice(info) && (
        <Text accessibilityLiveRegion="polite" style={[styles.note, sideInset, secondary]}>
          {t(orderingNotice(info)!)}
        </Text>
      )}
      {!!pendingCopies?.length && (
        <ScrollView style={{ maxHeight: 180 }} contentContainerStyle={[styles.tabContent, sideInset]}>
          {pendingCopies.map((copy) => (
            <Text key={copy.id} accessibilityLiveRegion="polite" style={[styles.note, secondary]}>
              {copy.title || t("common.untitled")} · {t("sync.pending", { count: 1 })}
            </Text>
          ))}
        </ScrollView>
      )}
      {!info.count && !pendingCopies?.length && <Text style={[styles.note, sideInset, secondary]}>{t("view.noRows")}</Text>}
      <ProjectionAction key="projection" {...{ model, selection, online }} silent />
      <AdvancedCellContext.Provider value={{ model, selection, weekStartsOn, online }}>
        <View style={section ? { height: Math.min(full ?? SECTION_HEIGHT, needed) } : [styles.views, !isBoard && sideInset]}>
        {isCalendar ? (
          <CalendarView
            info={info}
            rowActions={actions}
            scale={fontScale}
            weekStartsOn={weekStartsOn}
            windows={board.windows}
            snapshot={board.snapshot}
            move={(rowId, writes: readonly CalendarWrite[]) => moveRow({ rowId, writes })}
            configure={configureView}
            createWith={createDisabled ? undefined : (values) => chooseRow(undefined, undefined, undefined, values)}
          />
        ) : isBoard ? (
          <BoardView
            info={info}
            rowActions={actions}
            scale={fontScale}
            windows={board.windows}
            snapshot={board.snapshot}
            showMore={model ? (axis) => Promise.resolve(viewport?.reader().showMoreGroups?.(axis)) : undefined}
            online={online}
            configure={configureView}
            inset={inset}
            selecting={picking.selecting}
          />
        ) : isTimeline ? (
          <TimelineView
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
            weekStartsOn={weekStartsOn}
            configure={configureView}
          />
        ) : (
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
            editColumn={picking.selecting ? undefined : editColumn}
            configure={configureView}
            selecting={picking.selecting}
          />
        )}
        </View>
        {model && picking.selecting && (
          <SelectionBar
            {...{ model, selection, info, send }}
            rows={picking.rows}
            count={picking.count}
            selectAll={picking.all}
            end={picking.selecting.end}
            inset={inset || space[2]}
          />
        )}
      </AdvancedCellContext.Provider>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { ...layout.page, flex: 1 },
  empty: { paddingVertical: space[4], gap: space[2] },
  title: { fontSize: typography.pageTitle.size, fontWeight: typography.pageTitle.weight },
  titleInset: { paddingTop: space[2] },
  tabContent: { alignItems: "center", gap: space[1] },
  note: { paddingVertical: space[1] },
  views: { flex: 1, minWidth: 0 },
});
