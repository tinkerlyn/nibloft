import { Fragment, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePageInset } from "../shell/GutterFrame";
import { Alert, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { NativeMenuButton } from "../../modules/popover";
import { useLinks } from "../pageLinks/host";
import { PROPERTIES_VIEWS, spokenKey, type CellValue, type DatabaseProperty, type LinkChange } from "../reuse/database";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { InspectorHeader, InspectorMessage } from "../design/InspectorSection";
import { PageAction } from "../design/PageAction";
import { colors, hitTarget, layout, space, typeScale, typography } from "../design/tokens";
import { askForThread } from "../discussion/asked";
import { DiscussionPanel } from "../discussion/DiscussionPanel";
import { AdvancedCellContext } from "./cells/advanced/context";
import { scopedCellReason } from "./cells/advanced/registry";
import { Cell, CellEditor, type CellEditorHandle } from "./cells";
import { cellFormat, cellKey, cellValue, cellWriteReason, rowKey, writeReason } from "./cells/core/value";
import { usePageReader } from "../downloads/ReaderActions";
import { DocumentReader, rowFrame, useDocumentEditable, type CatalogPages } from "../document/read/DocumentReader";
import { PluginPage } from "../plugins/fallback/PluginPage";
import { fallbackPageType } from "../plugins/fallback/page";
import { hasDocumentBody } from "../reuse/sidebar";
import { commitDatabaseCell, optionCreator } from "./writes";
import type { Place } from "../document/places";
import type { DiscoveryReplica } from "../library/replica";
import { headerOf, isPropertiesSection, layoutSections, resolveLayout, sectionApplies, type PresentationDocument, type PresentationLayout } from "../reuse/presentation";
import { FeaturesContext } from "../features/context";
import { drawsSection, type PluginSection as PluginSectionOf } from "../features/places";
import { PluginSection } from "../features/PluginSection";
import { GutterBleed } from "../shell/GutterFrame";
import type { NotSent } from "../sync";
import { nativePageId } from "../sync/native";
import type { DatabaseSelection, RelatedRowDraft } from "./model";
import { making, mayChangeRow } from "./model/rights";
import { ProjectionAction, ProjectionStatus, useProjection } from "./ProjectionAction";
import { CopyNotice } from "./CopyNotice";
import { offerMark, offersIn } from "./offers";
import { useDatabase, useDatabaseRow } from "./useDatabase";
import { canConfigureProperties } from "./schema/choices";
import { HiddenPropertiesLine, SectionHeading } from "./PropertySections";
import { hasAdded, LinksSection } from "./links/LinksSection";
import { isLinkColumn } from "../reuse/links";
import { rowSections, type EditedProperty, type RowSection } from "./rowSections";
import { GalleryIcon } from "./gallery/GalleryPreview";
import { ActivitySection } from "./page/ActivitySection";
import { usePageFilesSupported } from "./files/useFileCells";
import { BacklinksSection } from "./page/BacklinksSection";
import { FilesSection } from "./page/FilesSection";
import { itemContents, itemLayout, type ItemPart } from "./page/contents";
import { ItemCover } from "./page/ItemCover";
import { ItemPage, itemPageTop, type ItemText, type PartPlace } from "./page/ItemPage";
import { ViewSection, type ShownRows } from "./page/ViewSection";

const ArrangeSheet = lazy(async () => ({ default: (await import("./presentation/ArrangeSheet")).ArrangeSheet }));

type Props = {
  identity: AccountIdentity;
  databaseId: string;
  rowId: string;
  held: readonly NotSent[];
  online: boolean;
  /** Set while this app is too old for the server, which keeps copies as they are. Asks the server again. */
  outdated?: () => Promise<unknown>;
  weekStartsOn: 0 | 1;
  canEdit: boolean;
  scoped?: boolean;
  send: () => void;
  /** Opens another row of the database, from the links of this one. */
  openRow?: (rowId: string) => void;
} & (
  | { openFull: () => void }
  | {
      openFull?: undefined;
      pages: CatalogPages;
      pendingFileTitle?: string;
      offline: boolean;
      /** Where in the row's page to open it. */
      place?: Place;
      /** `visible`: it is on the open tab. */
      renderSurface: (pageId: string, type: "file" | "notebook" | "whiteboard", visible: boolean) => ReactNode;
      /** The server has comments on pages. Without, a section with them isn't offered. */
      comments?: boolean;
      /** What links here, from this iPad's copy. */
      discovery?: DiscoveryReplica;
      openPage?: (id: string, databaseId?: string) => void;
      /** Shows the comments of the page beside it. */
      openComments?: () => void;
      /** For the rows of other databases, which sections show. */
      shownRows?: ShownRows;
    }
);

export function DatabaseRowPage(props: Props) {
  const { identity, databaseId, rowId, online, outdated, weekStartsOn, scoped, openFull, send, openRow } = props;
  const inset = usePageInset();
  // In a page frame the frame's gutter replaces the properties' own inset, and the scrolling content applies it.
  const framed = inset ? { paddingHorizontal: inset } : undefined;
  const { locale, dateOrder, t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const stackFields = !!openFull && fontScale >= typeScale.accessibility;
  const single = useMemo(() => ({ databaseId, rowId }), [databaseId, rowId]);
  const parent = useMemo(() => ({ databaseId }), [databaseId]);
  const { model, failed } = useDatabase(identity, single);
  const state = useDatabaseRow(model, scoped ? single : parent, rowId, weekStartsOn);
  const origin = state?.window?.rowOrigin;
  const pages = props.openFull ? undefined : props.pages;
  // Most rows are not in the catalog: they are there through their database, whose copy on this device lists them.
  const listed = !!origin?.databaseHasRow && state?.window?.rows[0]?.row;
  const throughDatabase = useMemo(() => (listed ? rowFrame(databaseId, pages, listed) : undefined), [listed, databaseId, pages]);
  // A full row whose body opens in the native editor: its title and properties stay above the editor.
  const editable = useDocumentEditable(rowId, pages, throughDatabase);
  // Its pages and web links: asked of the server, also where the database has no kind of link.
  const pageLinks = useLinks(rowId);
  const fromSource = !!origin && !origin.individual;
  // Asked for once, whatever the page draws meanwhile.
  const narrow = useProjection({ model, selection: single, online, follow: !fromSource });
  const selection: DatabaseSelection = fromSource ? parent : single;
  const [editing, setEditing] = useState<EditedProperty>();
  const onItems = useCallback((id: string, listener: () => void) => model?.subscribeItems(id, listener) ?? (() => undefined), [model]);
  const retainDraft = useCallback(() => model?.protectViewing(selection) ?? (() => undefined), [model, selection]);
  const editor = useRef<CellEditorHandle>(null);
  const window = state?.window;
  const latestInfo = useRef(window?.info);
  latestInfo.current = window?.info;
  const row = window?.rows[0];
  const preference = window?.rowProperties;
  const features = useContext(FeaturesContext);
  const view = preference?.view ?? "all";
  const [reveal, setReveal] = useState(false);
  useEffect(() => setReveal(false), [model, databaseId, rowId, preference?.workspaceId, view]);
  // For this visit of the page: another row starts without them.
  const [opened, setOpened] = useState<string>();
  const [arranging, setArranging] = useState(false);
  const closeArranging = useCallback(() => setArranging(false), []);
  useEffect(() => setArranging(false), [model, databaseId]);
  // A field that writes with a tap has no editor: it stays where it is until something else is touched.
  const [tapped, setTapped] = useState<EditedProperty>();
  const touched = useRef<string>(undefined);
  /** How the page is arranged, which waits while somebody is at a field, writes a comment or links an item. */
  const held = useRef<{ document: PresentationDocument | null; layout: PresentationLayout | null; absent: readonly string[] }>(undefined);
  const rest = useRef<string>(undefined);
  const filesSupported = usePageFilesSupported(identity);
  const [commenting, setCommenting] = useState(false);
  const [linking, setLinking] = useState(false);
  /** How many cells are open in the views that sections show. */
  const [inViews, setInViews] = useState(0);
  const editsInView = useCallback(() => {
    setInViews((count) => count + 1);
    return () => setInViews((count) => count - 1);
  }, []);
  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const bodyGranted = origin?.databaseHasRow || (!props.openFull && props.pages?.has(rowId));
  const needSourceBody = row && !openFull && !bodyGranted && hasDocumentBody({ kind: "row", pageType: row.row.pageType });
  const source = row && !scoped && (
    <ProjectionAction model={model} selection={parent} online={online} silent={!needSourceBody || (online && origin?.databaseCached)} />
  );
  if ((!row || !model) && !props.openFull && props.pendingFileTitle !== undefined) {
    return (
      <View style={styles.flex}>
        <View style={[styles.inset, framed]}>
          <Text accessibilityRole="header" style={[styles.pageTitle, foreground]}>{props.pendingFileTitle}</Text>
          <Text style={secondary}>{t("mobileDatabase.pendingFileProperties")}</Text>
        </View>
        {props.renderSurface(rowId, "file", true)}
      </View>
    );
  }
  if (!window || !row || !model) {
    const refused = props.held.some(
      ({ command }) => command.type === "row.create" && command.payload.databaseId === databaseId && command.payload.id === rowId,
    );
    const message = refused
      ? [t("mobileDatabase.createFailed"), t("mobileDatabase.reviewCreation")].join(" ")
      : failed || state?.failed
        ? t("mobileDatabase.loadFailed")
        : !model || !state
          ? t("common.loading")
          : window
            ? t("mobileSidebar.accessLost")
            : undefined;
    if (!openFull && refused) return <Text style={[styles.inset, framed, secondary]}>{message}</Text>;
    return (
      <ScrollView style={styles.flex} contentContainerStyle={openFull ? styles.preview : { ...styles.inset, ...framed }}>
        {message && (openFull ? <InspectorMessage message={message} /> : <Text style={secondary}>{message}</Text>)}
        {!refused && !window && <ProjectionStatus {...narrow} />}
      </ScrollView>
    );
  }
  const { schema, rollupTargets } = window.info;
  const canEdit = props.canEdit && mayChangeRow(schema, row.row);
  const pageType = row.row.pageType;
  const typedRow = { kind: "row", pageType };
  const pluginType = fallbackPageType(typedRow);
  const format = cellFormat(locale, dateOrder, { people: window.people, related: window.related, rollupTargets });
  const createOption = optionCreator(model, selection, window.info, () => latestInfo.current, nativePageId, send);
  // The inspector keeps its compact properties preview. On a full page a native canvas owns its gestures.
  const canvas = !props.openFull && (pageType === "file" || pageType === "notebook" || pageType === "whiteboard") && pageType;
  const propertyInset = !openFull && !framed && styles.propertyInset;
  let text: ItemText | undefined;
  if (canvas) text = { kind: "canvas", draw: ({ visible }) => props.renderSurface(rowId, canvas, visible) };
  else if (!props.openFull && pluginType) text = { kind: "reader", draw: () => <PluginPage type={pluginType} pageId={rowId} /> };
  else if (!props.openFull && hasDocumentBody(typedRow) && bodyGranted)
    text = {
      kind: editable ? "editor" : "reader",
      loads: !editable,
      draw: ({ scroller, control, onTyping, onReady }) => (
        <DocumentReader
          pageId={rowId}
          pages={props.pages}
          row={throughDatabase}
          otherwise={<Text style={secondary}>{t(props.offline ? "mobileDownloads.unavailableOffline" : "mobileSidebar.notAvailable")}</Text>}
          fill={editable}
          place={props.place}
          scroller={editable ? undefined : scroller}
          control={control}
          onTyping={onTyping}
          onReady={onReady}
        />
      ),
    };
  const title = schema.properties.find((prop) => prop.type === "title");
  // The links to other items have a section of their own.
  const { links } = window;
  const properties = schema.properties.filter((prop) => prop.type !== "title");
  const elsewhere = (id: string) => !!links && properties.some((prop) => prop.id === id && isLinkColumn(prop));
  const reasonOf = (prop: DatabaseProperty) => {
    const limited = scopedCellReason(prop.type, !fromSource);
    return (
      cellWriteReason(window.info, canEdit, prop, cellValue(row, prop), row.marks[prop.id]) ?? (limited && !scoped ? "mobileDatabase.needsDatabase" : limited)
    );
  };
  const editedProperty = editing && schema.properties.find(({ id }) => id === editing.propertyId);
  const busy = !!editedProperty && !reasonOf(editedProperty);
  const values = Object.fromEntries(properties.map((prop) => [prop.id, cellValue(row, prop)]));
  // Sections that change places while somebody edits would take the field away: a new arrangement waits for the end of it.
  if (!(busy || commenting || linking || inViews) || !held.current) {
    const document = window.arrangement?.document ?? null;
    const layout = resolveLayout(document, properties, values);
    const absent = layout ? layoutSections(layout).filter((section) => !isPropertiesSection(section) && !sectionApplies(section, properties, values)) : [];
    held.current = { document, layout, absent: absent.map(({ id }) => id) };
  }
  const { document, layout: stored, absent } = held.current;
  const folds = window.arrangement?.folds ?? {};
  // Keep the editor mounted while its value clears, a condition stops to hold or a different pane changes the default.
  const { sections, hidden, leftOut, pinned } = rowSections({
    document,
    layout: stored,
    folds,
    properties,
    values,
    view: reveal ? "all" : view,
    edited: busy ? editing : tapped,
    elsewhere,
  });
  const sectionName = ({ key, title }: RowSection) => title || t(key === "more" ? "arrange.more" : "row.properties");
  // Not twice, one below the other.
  const repeated = sections[0]?.headed && sectionName(sections[0]) === t("row.properties");
  const showing = opened === rowId;
  // What is put away saves what was typed and closes its picker, as when another field is opened.
  const leave = () => {
    setEditing(undefined);
    setTapped(undefined);
  };
  const modes = PROPERTIES_VIEWS.map((id) => ({
    id,
    title: t(id === "all" ? "page.propertiesAll" : id === "filled" ? "page.propertiesFilled" : "page.propertiesHidden"),
    symbol: id === view ? "checkmark" : undefined,
    subtitle: id === view ? t("mobileDatabase.rowPropertiesScope") : undefined,
  }));
  // For the pages of all rows: whoever may change the database's columns, with a copy of all of it, as on the web.
  const canArrange = fromSource && !scoped && model.supportsPropertyCommands() && canConfigureProperties(parent, schema);
  const menu = [
    ...(preference?.canChange ? modes.map((mode) => ({ ...mode, group: "view" })) : []),
    ...(canArrange ? [{ id: "arrange", title: t("arrange.title"), symbol: "slider.horizontal.below.rectangle", group: "arrange" }] : []),
  ];
  /** `under`: "hidden", among the hidden ones; "title", where it is pinned, though it stands in its section too. */
  const renderField = (prop: DatabaseProperty, under?: "hidden" | "title") => {
    const at: EditedProperty = { propertyId: prop.id, hidden: under === "hidden", pinned: under === "title" };
    const value = cellValue(row, prop);
    const mark = row.marks[prop.id];
    const reason = reasonOf(prop);
    const commit = async (value: CellValue, expected?: CellValue, relatedRows?: readonly RelatedRowDraft[], live?: CellValue, links?: LinkChange) => {
      await commitDatabaseCell(model, selection, window.info, canEdit, rowId, prop, value, cellValue(row, prop), expected, relatedRows, live, links);
      send();
    };
    const tap = (value: CellValue) => {
      if (document) setTapped(at);
      return commit(value);
    };
    const cell = (
      <Cell
        rowId={rowId}
        prop={prop}
        value={value}
        shownKey={cellKey(row, prop)}
        format={format}
        mark={mark}
        reason={reason}
        writeReason={writeReason(window.info, canEdit)}
        commit={tap}
        rowTitle={row.row.title}
        onEdit={
          reason
            ? undefined
            : () => {
                if (prop.type === "checkbox") void tap(value !== true).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
                else {
                  setTapped(undefined);
                  setEditing(at);
                }
              }
        }
      />
    );
    return editing?.propertyId === prop.id && !!editing.pinned === at.pinned && !reason ? (
      <AdvancedCellContext.Provider value={{ model, selection, weekStartsOn, online }}>
        <CellEditor
          prop={prop}
          rowId={rowId}
          value={value}
          format={format}
          rowTitle={row.row.title}
          editorRef={editor}
          retainDraft={retainDraft}
          draftSlot={model.cellDraft(selection, rowId, prop.id)}
          commit={(next, ...rest) => commit(next, undefined, ...rest)}
          cancel={() => setEditing((current) => (current === editing ? undefined : current))}
          returnKey={() => {
            void editor.current?.submit().then((ok) => {
              if (ok) setEditing(undefined);
            });
          }}
          createOption={fromSource ? createOption(prop) : undefined}
          offers={{ properties: schema.properties, values: row.row.values }}
          display={cell}
        />
      </AdvancedCellContext.Provider>
    ) : (
      cell
    );
  };
  const rowTitle = row.row.title || t("common.untitled");
  // The key goes before the title, on its line, as in every other place that names a row.
  const key = rowKey(row.row, schema.properties);
  const spokenTitle = [key && spokenKey(key), rowTitle].filter(Boolean).join(", ");
  const line = (prop: DatabaseProperty, under?: "hidden") => {
    const mark = offerMark(prop, offersIn(prop, schema.properties, row.row.values, window), t);
    return (
      <View
        key={prop.id}
        onTouchEnd={
          document
            ? () => {
                touched.current = prop.id;
              }
            : undefined
        }
        style={[styles.property, propertyInset, stackFields && styles.stacked, { borderColor: colors.separator[scheme] }]}
      >
        <Text dynamicTypeRamp={typography.propertyName.textStyle} style={[!stackFields && styles.label, openFull && styles.previewLabel, secondary]}>
          {prop.name}
        </Text>
        <View style={stackFields ? { minHeight: Math.max(hitTarget.min, typography.propertyValue.lineHeight * fontScale + space[2]) } : styles.field}>
          {renderField(prop, under)}
          {mark && <Text style={[styles.offerMark, secondary]}>{mark}</Text>}
        </View>
      </View>
    );
  };
  const editFailed = () => Alert.alert(t("mobileSidebar.editFailed"));
  const fold = (key: string, folded: boolean) => {
    leave();
    void model.foldSection(selection, key, folded).catch(editFailed);
  };
  const sectionLines = (section: RowSection) => [
    section.headed && (
      <View key={"section:" + section.key} style={propertyInset}>
        <SectionHeading title={sectionName(section)} folded={section.folded} inspector={!!openFull} onPress={() => fold(section.key, !section.folded)} />
      </View>
    ),
    ...(section.folded ? [] : section.properties.map((prop) => line(prop))),
  ];
  const hiddenLines = hidden.length > 0 && (
    <Fragment key="hidden">
      <View style={propertyInset}>
        <HiddenPropertiesLine
          count={hidden.length}
          open={showing}
          inspector={!!openFull}
          onPress={() => {
            leave();
            setOpened(showing ? undefined : rowId);
          }}
        />
      </View>
      {showing && hidden.map((prop) => line(prop, "hidden"))}
    </Fragment>
  );
  const writes = !writeReason(window.info, canEdit);
  const linksEditable = !!links && fromSource && !scoped && writes;
  const linksShown = !!links?.some(({ rows }) => rows.length > 0) || linksEditable || hasAdded(pageLinks) || (writes && !!pageLinks);
  const linksSection = (!!links || !!pageLinks) && (
    <View key="links" style={propertyInset}>
      <LinksSection
        pageId={rowId}
        item={links ? { model, selection, properties: schema.properties, row: row.row, groups: links, making: making(schema) } : undefined}
        links={pageLinks}
        edits={writes}
        adds={writes}
        offerEmpty
        editable={linksEditable}
        online={online}
        inspector={!!openFull}
        openRow={openRow}
        send={send}
        onBusy={setLinking}
      />
    </View>
  );
  const revealButton = (leftOut > 0 || reveal) && (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: reveal }} style={styles.openButton} onPress={() => setReveal(!reveal)}>
      <Text style={{ color: colors.tint[scheme] }}>{t(reveal ? "toggle.collapse" : "mobileDatabase.showAllHere")}</Text>
    </Pressable>
  );
  const menuButton = menu.length > 0 && (
    <NativeMenuButton
      label={(preference?.canChange
        ? [t("page.propertiesView"), modes.find((mode) => mode.id === view)?.title, t("mobileDatabase.rowPropertiesScope")]
        : [t("arrange.title")]
      ).join(", ")}
      symbol="slider.horizontal.3"
      color={colors.labelSecondary[scheme]}
      style={styles.menu}
      menu={JSON.stringify(menu)}
      onMenuAction={({ nativeEvent }) => {
        if (nativeEvent.id === "arrange") setArranging(canArrange);
        const mode = modes.find(({ id }) => id === nativeEvent.id);
        if (!mode || !preference) return;
        setReveal(false);
        void model.setRowPropertiesView(selection, rowId, preference.workspaceId, mode.id).catch(editFailed);
      }}
    />
  );
  const heading = openFull ? (
    <InspectorHeader title={[key, rowTitle].filter(Boolean).join(" ")} label={spokenTitle} symbol="rectangle.split.3x1" />
  ) : (
    <Text
      accessibilityRole="header"
      accessibilityLabel={spokenTitle}
      dynamicTypeRamp={typography.pageTitle.textStyle}
      style={[styles.pageTitle, propertyInset, foreground]}
    >
      {!!key && <Text style={[styles.key, secondary]}>{key + "  "}</Text>}
      {rowTitle}
    </Text>
  );
  const titleLine =
    title && !cellWriteReason(window.info, canEdit, title, row.row.title, row.marks[title.id]) ? (
      editing?.propertyId === title.id ? (
        <View style={propertyInset}>{renderField(title)}</View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityHint={t("mobileDatabase.editing", { property: title.name })}
          style={styles.openButton}
          onPress={() => setEditing({ propertyId: title.id, hidden: false })}
        >
          {heading}
        </Pressable>
      )
    ) : (
      heading
    );
  const notices = (
    <>
      {source}
      <CopyNotice {...{ model, online, outdated }} shown={selection} database={scoped ? undefined : parent} style={propertyInset} />
      {openFull && <ViewedRow pageId={rowId} />}
      {needSourceBody && online && (scoped || origin?.databaseCached) && <Text style={secondary}>{t("mobileSidebar.notAvailable")}</Text>}
    </>
  );
  const arrangeSheet = arranging && (
    <Suspense fallback={null}>
      <ArrangeSheet model={model} databaseId={databaseId} online={online} send={send} close={closeArranging} layoutId={stored?.id} />
    </Suspense>
  );
  const onTouchEnd = document
    ? () => {
        const at = touched.current;
        touched.current = undefined;
        setTapped((now) => (now?.propertyId === at ? now : undefined));
      }
    : undefined;

  if (props.openFull) {
    return (
      <ScrollView style={styles.flex} onTouchEnd={onTouchEnd} contentContainerStyle={styles.preview} keyboardShouldPersistTaps="handled">
        {titleLine}
        <PageAction
          scheme={scheme}
          label={t("database.openFull")}
          title={t("database.openFull")}
          symbol="arrow.up.left.and.arrow.down.right"
          onPress={props.openFull}
        />
        {notices}
        {properties.some(({ id }) => !elsewhere(id)) && (
          <View style={styles.section}>
            {repeated ? <View style={styles.sectionTitle} /> : <InspectorHeader title={t("row.properties")} symbol="list.bullet.rectangle" />}
            {revealButton}
            {menuButton}
          </View>
        )}
        {sections.flatMap((section) => [
          section.tab && (
            <Text key={"tab:" + section.key} accessibilityRole="header" style={[styles.tab, foreground]}>
              {section.tab.name || t("page.tabNumber", { number: section.tab.number })}
            </Text>
          ),
          ...sectionLines(section),
        ])}
        {hiddenLines}
        {linksSection}
        {arrangeSheet}
      </ScrollView>
    );
  }

  const { comments, discovery, openPage, openComments, shownRows } = props;
  const pageLayout = itemLayout(stored, absent);
  // What fills the window has its title alone, as on the web.
  const look = canvas ? { icon: "none", cover: false } : headerOf(stored);
  const off = view === "hidden" && !reveal;
  const contents = itemContents({
    layout: pageLayout,
    sections,
    hidden: hidden.length,
    // Whoever puts the properties away puts the links away with them.
    links: !off && linksShown,
    draws: (kind, section) =>
      ({
        text: !!text,
        comments: !!comments,
        backlinks: !!discovery,
        activity: model.activity.supported(),
        files: filesSupported,
        view: !!shownRows,
        plugin: kind === "plugin" && drawsSection(features, section as PluginSectionOf),
      })[kind],
    folds,
    kept: busy || linking ? rest.current : undefined,
    edited: editing?.propertyId ?? tapped?.propertyId,
  });
  rest.current = contents.rest;
  /** An item that the activity names: its database is the one of the column, or what this iPad knows of it. */
  const openItem = async (id: string, propertyId: string | null) => {
    const column = properties.find((prop) => prop.id === propertyId);
    const known = column?.config.databaseId ?? (await model.readLinkedItems([id]).catch(() => undefined))?.get(id)?.databaseId;
    if (known || pages?.has(id)) openPage?.(id, known);
    else Alert.alert(t("mobileItem.notHere"));
  };
  const draw = (part: ItemPart, place: PartPlace) => {
    if (part.kind === "properties") return <>{part.sections.flatMap(sectionLines)}{part.rest && hiddenLines}</>;
    if (part.kind === "links") return linksSection;
    const onFold = () => fold(part.key, !part.folded);
    if (part.kind === "backlinks")
      return (
        <BacklinksSection
          pageId={rowId}
          source={discovery}
          title={part.title}
          folded={part.folded}
          onFold={onFold}
          quiet={place.text && !place.side}
          open={(id, databaseId) => openPage?.(id, databaseId)}
        />
      );
    if (part.kind === "view")
      return shownRows ? (
        <ViewSection
          identity={identity}
          section={part.section}
          host={databaseId}
          pageId={rowId}
          title={pages?.get(part.section.databaseId)?.title}
          partial={pages?.get(part.section.databaseId)?.partial}
          folded={part.folded}
          onFold={onFold}
          waits={!!place.waits}
          online={online}
          outdated={outdated}
          weekStartsOn={weekStartsOn}
          rows={shownRows}
          send={send}
          onEditing={editsInView}
        />
      ) : null;
    if (part.kind === "plugin")
      return (
        <PluginSection
          identity={identity}
          section={part.section}
          pageId={rowId}
          workspaceId={preference?.workspaceId}
          folded={part.folded}
          onFold={onFold}
          waits={!!place.waits}
          online={online}
          onItems={onItems}
        />
      );
    if (part.kind === "activity")
      return (
        <ActivitySection
          model={model}
          selection={selection}
          rowId={rowId}
          title={part.title}
          folded={part.folded}
          onFold={onFold}
          whole={place.side || !place.text}
          waits={!!place.waits}
          online={online}
          open={openItem}
          openComment={
            comments && openComments
              ? (threadId) => {
                  askForThread(rowId, threadId);
                  openComments();
                }
              : undefined
          }
        />
      );
    if (part.kind === "files")
      return (
        <FilesSection
          key={rowId}
          identity={identity}
          selection={selection}
          rowId={rowId}
          rowTitle={row.row.title}
          title={part.title}
          folded={part.folded}
          onFold={onFold}
          online={online}
          editable={!writeReason(window.info, canEdit)}
        />
      );
    return (
      <View style={styles.comments}>
        <SectionHeading title={part.title || t("comments.title")} folded={part.folded} inspector={false} onPress={onFold} />
        {!part.folded && <DiscussionPanel account={identity} pageId={rowId} inline onWriting={setCommenting} />}
      </View>
    );
  };
  const icon = look.icon !== "none" && row.row.icon ? { ...row.row, pageType: "document" } : undefined;
  const header = (
    <>
      {look.cover && !!row.row.cover && (
        <View style={styles.cover}>
          <GutterBleed>
            <ItemCover row={row.row} />
          </GutterBleed>
        </View>
      )}
      {icon && look.icon === "above" && (
        <View style={[styles.iconAbove, propertyInset]}>
          <GalleryIcon row={icon} size={typography.pageIcon.size} />
        </View>
      )}
      <View style={[styles.titleLine, look.cover && !!row.row.cover && !(icon && look.icon === "above") && styles.underCover]}>
        {icon && look.icon === "beside" && (
          <View style={styles.iconBeside}>
            <GalleryIcon row={icon} size={typography.pageTitle.size} />
          </View>
        )}
        <View style={styles.title}>{titleLine}</View>
        {menuButton}
      </View>
      {pinned.length > 0 && (
        <View accessibilityLabel={t("arrange.pinned")} style={[styles.pinned, propertyInset]}>
          {pinned.map((prop) => (
            <View key={prop.id} style={styles.pin}>
              {/* A button has its name on it. */}
              {prop.type !== "button" && (
                <Text numberOfLines={1} dynamicTypeRamp={typography.propertyName.textStyle} style={[styles.pinName, secondary]}>
                  {prop.name}
                </Text>
              )}
              <View style={[styles.pinValue, editing?.pinned && editing.propertyId === prop.id && styles.pinEdited]}>{renderField(prop, "title")}</View>
            </View>
          ))}
        </View>
      )}
      {revealButton}
      {notices}
    </>
  );
  return (
    <ItemPage
      pageId={rowId}
      layout={pageLayout}
      contents={contents}
      lastTab={window.arrangement?.lastTab}
      place={props.place}
      header={header}
      draw={draw}
      text={text}
      busy={!!editing || commenting || inViews > 0}
      onChoose={(tab) => {
        leave();
        void model.rememberTab(selection, { id: tab.id, name: tab.name }).catch(() => undefined);
      }}
      onTouchEnd={onTouchEnd}
    >
      {arrangeSheet}
    </ItemPage>
  );
}

function ViewedRow({ pageId }: { pageId: string }) {
  usePageReader(pageId);
  return null;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  preview: { paddingBottom: space[3], gap: space[1] },
  inset: { paddingVertical: space[3], paddingHorizontal: space[3], gap: space[1] },
  pageTitle: { fontSize: typography.pageTitle.size, fontWeight: typography.pageTitle.weight, letterSpacing: typography.pageTitle.tracking },
  key: { fontWeight: "400", fontVariant: ["tabular-nums"] },
  cover: { marginTop: -itemPageTop },
  iconAbove: { paddingTop: space[2] },
  titleLine: { flexDirection: "row", alignItems: "flex-start", gap: space[2] },
  underCover: { paddingTop: space[4] },
  iconBeside: { minHeight: hitTarget.min, justifyContent: "center" },
  title: { flex: 1, minWidth: 0 },
  pinned: { flexDirection: "row", flexWrap: "wrap", columnGap: space[5], rowGap: space[1] },
  pin: { flexDirection: "row", alignItems: "center", maxWidth: "100%", minHeight: hitTarget.min, gap: space[1] },
  pinName: { fontSize: typography.propertyName.size, maxWidth: 160, flexShrink: 0 },
  pinValue: { flexShrink: 1, minWidth: hitTarget.min, maxWidth: 288 },
  pinEdited: { width: 240 },
  comments: { gap: space[2] },
  openButton: { minHeight: hitTarget.min, justifyContent: "center" },
  propertyInset: { paddingHorizontal: space[3] },
  tab: { fontSize: typography.inspectorSection.size, fontWeight: "700", paddingTop: space[3] },
  section: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space[2] },
  sectionTitle: { flexGrow: 1, fontSize: typography.inspectorSection.size, fontWeight: typography.inspectorSection.weight },
  menu: { width: hitTarget.min, height: hitTarget.min },
  property: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "stretch", borderBottomWidth: StyleSheet.hairlineWidth },
  stacked: { flexDirection: "column", paddingTop: space[2] },
  previewLabel: { fontSize: typography.propertyName.size, paddingHorizontal: layout.sidebarRow.horizontalPadding },
  label: { fontSize: typography.propertyName.size, width: "40%", alignSelf: "center" },
  field: { flex: 1, minWidth: 0 },
  offerMark: { paddingHorizontal: space[2], paddingBottom: space[1] },
});
