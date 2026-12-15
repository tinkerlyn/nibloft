import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { CellValue } from "../reuse/database";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { colors, hitTarget, space, typography } from "../design/tokens";
import { AdvancedCellContext } from "./cells/advanced/context";
import { scopedCellReason } from "./cells/advanced/registry";
import { Cell, CellEditor, type CellEditorHandle } from "./cells";
import { cellFormat, cellValue, cellWriteReason, writeReason } from "./cells/core/value";
import { DocumentReader } from "../document/read/DocumentReader";
import type { Reader } from "../document/read/Prose";
import { PluginPage } from "../plugins/fallback/PluginPage";
import { fallbackPageType } from "../plugins/fallback/page";
import { hasDocumentBody } from "../reuse/sidebar";
import { commitDatabaseCell, optionCreator } from "./writes";
import type { NotSent } from "../sync";
import { nativePageId } from "../sync/native";
import type { RelatedRowDraft } from "./model";
import { useDatabase, useDatabaseRow } from "./useDatabase";

type Props = {
  identity: AccountIdentity;
  databaseId: string;
  rowId: string;
  held: readonly NotSent[];
  online: boolean;
  weekStartsOn: 0 | 1;
  canEdit: boolean;
  scoped?: boolean;
  send: () => void;
} & (
  | { openFull: () => void }
  | {
      openFull?: undefined;
      pages: Reader["pages"];
      offline: boolean;
      renderSurface: (pageId: string, type: "file" | "notebook" | "whiteboard") => ReactNode;
    }
);

export function DatabaseRowPage(props: Props) {
  const { identity, databaseId, rowId, online, weekStartsOn, canEdit, scoped, openFull, send } = props;
  const { locale, dateOrder, t, scheme } = useAccountPresentation();
  const selection = useMemo(() => (scoped ? { databaseId, rowId } : { databaseId }), [databaseId, rowId, scoped]);
  const { model, failed, refreshing } = useDatabase(identity, selection, online);
  const state = useDatabaseRow(model, selection, rowId, weekStartsOn);
  const [editing, setEditing] = useState<{ propertyId: string }>();
  const retainDraft = useCallback(() => model?.protectViewing(selection) ?? (() => undefined), [model, selection]);
  const editor = useRef<CellEditorHandle>(null);
  const window = state?.window;
  const latestInfo = useRef(window?.info);
  latestInfo.current = window?.info;
  const row = window?.rows[0];
  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  if (!window || !row || !model) {
    const refused = props.held.some(
      ({ command }) => command.type === "row.create" && command.payload.databaseId === databaseId && command.payload.id === rowId,
    );
    const message = refused
      ? [t("mobileDatabase.createFailed"), t("mobileDatabase.reviewCreation")].join(" ")
      : refreshing || (model && !state)
        ? t("common.loading")
        : state?.failed || failed
          ? t("mobileSidebar.loadFailed")
          : t("mobileSidebar.accessLost");
    return <Text style={[styles.content, secondary]}>{message}</Text>;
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
  const content = (
    <ScrollView style={surface ? styles.surfaceProperties : styles.flex} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text accessibilityRole="header" style={[styles.pageTitle, foreground]}>
        {row.row.title || t("common.untitled")}
      </Text>
      {openFull && (
        <Pressable accessibilityRole="button" onPress={openFull} style={styles.openButton}>
          <Text style={{ color: colors.tint[scheme] }}>{t("database.openFull")}</Text>
        </Pressable>
      )}
      <Text accessibilityRole="header" style={secondary}>
        {t("row.properties")}
      </Text>
      {schema.properties.map((prop) => {
        const value = cellValue(row, prop);
        const mark = row.marks[prop.id];
        const reason = scopedCellReason(prop.type, !!scoped) ?? cellWriteReason(window.info, canEdit, prop, value, mark);
        const commit = async (value: CellValue, expected?: CellValue, relatedRows?: readonly RelatedRowDraft[]) => {
          await commitDatabaseCell(model, selection, window.info, canEdit, rowId, prop, value, cellValue(row, prop), expected, relatedRows);
          send();
        };
        const cell = (
          <Cell
            rowId={rowId}
            prop={prop}
            value={value}
            format={format}
            mark={mark}
            reason={reason}
            writeReason={writeReason(window.info, canEdit)}
            commit={commit}
            rowTitle={row.row.title}
            onEdit={
              reason
                ? undefined
                : () => {
                    if (prop.type === "checkbox") void commit(value !== true).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
                    else setEditing({ propertyId: prop.id });
                  }
            }
          />
        );
        return (
          <View key={prop.id} style={[styles.property, { borderColor: colors.separator[scheme] }]}>
            <Text style={[styles.label, secondary]}>{prop.name}</Text>
            <View style={styles.field}>
              {editing?.propertyId === prop.id && !reason ? (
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
                    commit={(next, rows) => commit(next, undefined, rows)}
                    cancel={() => setEditing((current) => (current === editing ? undefined : current))}
                    returnKey={() => {
                      void editor.current?.submit().then((ok) => {
                        if (ok) setEditing(undefined);
                      });
                    }}
                    createOption={scoped ? undefined : createOption(prop)}
                    display={cell}
                  />
                </AdvancedCellContext.Provider>
              ) : (
                cell
              )}
            </View>
          </View>
        );
      })}
      {!props.openFull &&
        (pluginType ? (
          <PluginPage type={pluginType} pageId={rowId} />
        ) : hasDocumentBody(typedRow) ? (
          <DocumentReader
            pageId={rowId}
            pages={props.pages}
            otherwise={<Text style={secondary}>{t(props.offline ? "mobileSidebar.notDownloadedMessage" : "mobileSidebar.notAvailable")}</Text>}
          />
        ) : null)}
    </ScrollView>
  );
  return surface ? (
    <View style={styles.flex}>
      {content}
      {surface}
    </View>
  ) : (
    content
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  surfaceProperties: { flexGrow: 0, maxHeight: "40%" },
  content: { padding: space[3], gap: space[1] },
  pageTitle: { fontSize: typography.stateTitle.size, fontWeight: "600" },
  openButton: { minHeight: hitTarget.min, justifyContent: "center" },
  property: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "stretch", borderBottomWidth: StyleSheet.hairlineWidth },
  label: { width: "40%", alignSelf: "center" },
  field: { flex: 1, minWidth: 0 },
});
