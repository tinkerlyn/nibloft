import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { usePageInset } from "../shell/GutterFrame";
import { Alert, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { NativeMenuButton } from "../../modules/popover";
import { PROPERTIES_VIEWS, spokenKey, type CellValue, type DatabaseProperty, type LinkChange } from "../reuse/database";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { InspectorHeader, InspectorMessage } from "../design/InspectorSection";
import { PageAction } from "../design/PageAction";
import { colors, hitTarget, layout, space, typeScale, typography } from "../design/tokens";
import { AdvancedCellContext } from "./cells/advanced/context";
import { scopedCellReason } from "./cells/advanced/registry";
import { Cell, CellEditor, type CellEditorHandle } from "./cells";
import { cellFormat, cellKey, cellValue, cellWriteReason, rowKey, writeReason } from "./cells/core/value";
import { usePageReader } from "../downloads/ReaderActions";
import { DocumentReader, useDocumentEditable, type CatalogPages } from "../document/read/DocumentReader";
import { PluginPage } from "../plugins/fallback/PluginPage";
import { fallbackPageType } from "../plugins/fallback/page";
import { hasDocumentBody } from "../reuse/sidebar";
import { commitDatabaseCell, optionCreator } from "./writes";
import type { Place } from "../document/places";
import { useScroller } from "../tabs/scroller";
import type { NotSent } from "../sync";
import { nativePageId } from "../sync/native";
import type { DatabaseSelection, RelatedRowDraft } from "./model";
import { ProjectionAction } from "./ProjectionAction";
import { CopyNotice } from "./CopyNotice";
import { offerMark, offersIn } from "./offers";
import { useDatabase, useDatabaseRow } from "./useDatabase";
import { canConfigureProperties } from "./schema/choices";
import { HiddenPropertiesLine, SectionHeading } from "./PropertySections";
import { LinksSection } from "./links/LinksSection";
import { isLinkColumn } from "../reuse/links";
import { rowSections, type EditedProperty } from "./rowSections";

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
      renderSurface: (pageId: string, type: "file" | "notebook" | "whiteboard") => ReactNode;
    }
);

export function DatabaseRowPage(props: Props) {
  const { identity, databaseId, rowId, online, outdated, weekStartsOn, canEdit, scoped, openFull, send, openRow } = props;
  const inset = usePageInset();
  // In a page frame the frame's gutter replaces the properties' own inset, and the scrolling content applies it.
  const framed = inset ? { paddingHorizontal: inset } : undefined;
  const { locale, dateOrder, t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const stackFields = !!openFull && fontScale >= typeScale.accessibility;
  const single = useMemo(() => ({ databaseId, rowId }), [databaseId, rowId]);
  const parent = useMemo(() => ({ databaseId }), [databaseId]);
  const { model, failed } = useDatabase(identity, single);
  // A full row whose body opens in the native editor: its title and properties stay above the editor.
  const editable = useDocumentEditable(rowId, props.openFull ? undefined : props.pages);
  const state = useDatabaseRow(model, scoped ? single : parent, rowId, weekStartsOn);
  const origin = state?.window?.rowOrigin;
  const fromSource = !!origin && !origin.individual;
  const selection: DatabaseSelection = fromSource ? parent : single;
  const [editing, setEditing] = useState<EditedProperty>();
  const retainDraft = useCallback(() => model?.protectViewing(selection) ?? (() => undefined), [model, selection]);
  const editor = useRef<CellEditorHandle>(null);
  const scroller = useScroller();
  const window = state?.window;
  const latestInfo = useRef(window?.info);
  latestInfo.current = window?.info;
  const row = window?.rows[0];
  const preference = window?.rowProperties;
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
  const arrangement = useRef(window?.arrangement);
  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const bodyGranted = origin?.databaseHasRow || (!props.openFull && props.pages?.has(rowId));
  const narrow = <ProjectionAction key="narrow" model={model} selection={single} online={online} silent={!!window} follow={!fromSource} />;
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
          <ProjectionAction model={model} selection={single} online={online} silent />
        </View>
        {props.renderSurface(rowId, "file")}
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
        {!refused && narrow}
      </ScrollView>
    );
  }
  const { schema, rollupTargets } = window.info;
  const pageType = row.row.pageType;
  const typedRow = { kind: "row", pageType };
  const pluginType = fallbackPageType(typedRow);
  const format = cellFormat(locale, dateOrder, { people: window.people, related: window.related, rollupTargets });
  const createOption = optionCreator(model, selection, window.info, () => latestInfo.current, nativePageId, send);
  // The inspector keeps its compact properties preview. On a full page, let the
  // native canvas own its gestures and scroll only the properties above it.
  const surface =
    !props.openFull && (pageType === "file" || pageType === "notebook" || pageType === "whiteboard") ? props.renderSurface(rowId, pageType) : null;
  const propertyInset = !openFull && !framed && styles.propertyInset;
  const reader =
    !props.openFull && !pluginType && hasDocumentBody(typedRow) && bodyGranted ? (
      <DocumentReader
        pageId={rowId}
        pages={props.pages}
        otherwise={<Text style={secondary}>{t(props.offline ? "mobileDownloads.unavailableOffline" : "mobileSidebar.notAvailable")}</Text>}
        fill={editable}
        place={props.place}
        scroller={scroller}
      />
    ) : null;
  // The editor is the page's one scroller of its text, so the properties scroll on their own above it, as above a canvas.
  const bodyEditor = !surface && editable && reader;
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
  // Sections that change places while somebody edits would take the field away: a new arrangement waits for the end of it.
  if (!busy || !arrangement.current) arrangement.current = window.arrangement;
  const { document = null, folds = {} } = arrangement.current ?? {};
  // Keep the editor mounted while its value clears, a condition stops to hold or a different pane changes the default.
  const { sections, hidden, leftOut } = rowSections({
    document,
    folds,
    properties,
    values: Object.fromEntries(properties.map((prop) => [prop.id, cellValue(row, prop)])),
    view: reveal ? "all" : view,
    edited: busy ? editing : tapped,
    elsewhere,
  });
  const sectionName = ({ key, title }: (typeof sections)[number]) => title || t(key === "more" ? "arrange.more" : "row.properties");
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
  const renderField = (prop: DatabaseProperty, isHidden = false) => {
    const value = cellValue(row, prop);
    const mark = row.marks[prop.id];
    const reason = reasonOf(prop);
    const commit = async (value: CellValue, expected?: CellValue, relatedRows?: readonly RelatedRowDraft[], live?: CellValue, links?: LinkChange) => {
      await commitDatabaseCell(model, selection, window.info, canEdit, rowId, prop, value, cellValue(row, prop), expected, relatedRows, live, links);
      send();
    };
    const tap = (value: CellValue) => {
      if (document) setTapped({ propertyId: prop.id, hidden: isHidden });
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
                  setEditing({ propertyId: prop.id, hidden: isHidden });
                }
              }
        }
      />
    );
    return editing?.propertyId === prop.id && !reason ? (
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
  const line = (prop: DatabaseProperty, isHidden = false) => {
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
          {renderField(prop, isHidden)}
          {mark && <Text style={[styles.offerMark, secondary]}>{mark}</Text>}
        </View>
      </View>
    );
  };
  const heading = openFull ? (
    <InspectorHeader title={[key, rowTitle].filter(Boolean).join(" ")} label={spokenTitle} symbol="rectangle.split.3x1" />
  ) : (
    <Text
      accessibilityRole="header"
      accessibilityLabel={spokenTitle}
      dynamicTypeRamp={typography.stateTitle.textStyle}
      style={[styles.pageTitle, propertyInset, foreground]}
    >
      {!!key && <Text style={[styles.key, secondary]}>{key + "  "}</Text>}
      {rowTitle}
    </Text>
  );
  const content = (
    <ScrollView
      ref={scroller.view}
      onLayout={({ nativeEvent }) => {
        scroller.height = nativeEvent.layout.height;
      }}
      onScrollBeginDrag={scroller.dragged}
      onTouchEnd={
        document
          ? () => {
              const at = touched.current;
              touched.current = undefined;
              setTapped((now) => (now?.propertyId === at ? now : undefined));
            }
          : undefined
      }
      style={surface || bodyEditor ? styles.surfaceProperties : styles.flex}
      contentContainerStyle={openFull ? styles.preview : { ...styles.content, ...framed }}
      keyboardShouldPersistTaps="handled"
    >
      {title && !cellWriteReason(window.info, canEdit, title, row.row.title, row.marks[title.id]) ? (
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
      )}
      {openFull && (
        <PageAction
          scheme={scheme}
          label={t("database.openFull")}
          title={t("database.openFull")}
          symbol="arrow.up.left.and.arrow.down.right"
          onPress={openFull}
        />
      )}
      {narrow}
      {source}
      <CopyNotice {...{ model, online, outdated }} shown={selection} database={scoped ? undefined : parent} style={propertyInset} />
      {openFull && <ViewedRow pageId={rowId} />}
      {needSourceBody && online && (scoped || origin?.databaseCached) && <Text style={secondary}>{t("mobileSidebar.notAvailable")}</Text>}
      {properties.some(({ id }) => !elsewhere(id)) && (
        <View style={[styles.section, propertyInset]}>
          {repeated ? (
            <View style={styles.sectionTitle} />
          ) : openFull ? (
            <InspectorHeader title={t("row.properties")} symbol="list.bullet.rectangle" />
          ) : (
            <Text accessibilityRole="header" dynamicTypeRamp={typography.inspectorSection.textStyle} style={[styles.sectionTitle, secondary]}>
              {t("row.properties")}
            </Text>
          )}
          {(leftOut > 0 || reveal) && (
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: reveal }} style={styles.openButton} onPress={() => setReveal(!reveal)}>
              <Text style={{ color: colors.tint[scheme] }}>{t(reveal ? "toggle.collapse" : "mobileDatabase.showAllHere")}</Text>
            </Pressable>
          )}
          {menu.length > 0 && (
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
                void model.setRowPropertiesView(selection, rowId, preference.workspaceId, mode.id).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
              }}
            />
          )}
        </View>
      )}
      {sections.flatMap((section) => [
        section.tab && (
          <View key={"tab:" + section.key} style={propertyInset}>
            <Text accessibilityRole="header" style={[styles.tab, { color: colors.labelPrimary[scheme] }]}>
              {section.tab.name || t("page.tabNumber", { number: section.tab.number })}
            </Text>
          </View>
        ),
        section.headed && (
          <View key={"section:" + section.key} style={propertyInset}>
            <SectionHeading
              title={sectionName(section)}
              folded={section.folded}
              inspector={!!openFull}
              onPress={() => {
                leave();
                void model.foldSection(selection, section.key, !section.folded).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
              }}
            />
          </View>
        ),
        ...(section.folded ? [] : section.properties.map((prop) => line(prop))),
      ])}
      {hidden.length > 0 && (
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
      )}
      {showing && hidden.map((prop) => line(prop, true))}
      {links && (
        <View style={propertyInset}>
          <LinksSection
            item={{ model, selection, properties: schema.properties, row: row.row, groups: links }}
            editable={fromSource && !scoped && !writeReason(window.info, canEdit)}
            online={online}
            inspector={!!openFull}
            openRow={openRow}
            send={send}
          />
        </View>
      )}
      {!props.openFull && (pluginType ? <PluginPage type={pluginType} pageId={rowId} /> : bodyEditor ? null : reader)}
      {arranging && (
        <Suspense fallback={null}>
          <ArrangeSheet model={model} databaseId={databaseId} online={online} send={send} close={closeArranging} />
        </Suspense>
      )}
    </ScrollView>
  );
  return surface ? (
    <View style={styles.flex}>
      {content}
      {surface}
    </View>
  ) : bodyEditor ? (
    <View style={styles.flex}>
      {content}
      <View style={[styles.editor, framed]}>{bodyEditor}</View>
    </View>
  ) : (
    content
  );
}

function ViewedRow({ pageId }: { pageId: string }) {
  usePageReader(pageId);
  return null;
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  surfaceProperties: { flexGrow: 0, maxHeight: "40%" },
  editor: { flex: 1, minHeight: 0, paddingTop: space[2] },
  preview: { paddingBottom: space[3], gap: space[1] },
  content: { ...layout.page, paddingVertical: space[3], gap: space[1] },
  inset: { paddingVertical: space[3], paddingHorizontal: space[3], gap: space[1] },
  pageTitle: { fontSize: typography.stateTitle.size, fontWeight: "600" },
  key: { fontWeight: "400", fontVariant: ["tabular-nums"] },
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
