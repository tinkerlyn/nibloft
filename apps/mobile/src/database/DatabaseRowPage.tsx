import { useCallback, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { CellValue } from "../reuse/database";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { colors, hitTarget, space, typography } from "../design/tokens";
import { CellEditor, type CellEditorHandle } from "./cells/core/Cell";
import { cellFormat, cellValue, cellWriteReason, writeReason } from "./cells/core/value";
import { DatabaseCell } from "../plugins/DatabaseCell";
import { DownloadedPluginDocument } from "../plugins/fallback/PluginDocument";
import { PluginPage } from "../plugins/fallback/PluginPage";
import { fallbackPageType } from "../plugins/fallback/page";
import { hasDocumentBody } from "../reuse/sidebar";
import { commitDatabaseCell } from "./writes";
import { useDatabase, useDatabaseRow } from "./useDatabase";

type Props = {
  identity: AccountIdentity;
  databaseId: string;
  rowId: string;
  online: boolean;
  weekStartsOn: 0 | 1;
  canEdit: boolean;
  openFull?: () => void;
  send: () => void;
};

export function DatabaseRowPage({ identity, databaseId, rowId, online, weekStartsOn, canEdit, openFull, send }: Props) {
  const { locale, dateOrder, t, scheme } = useAccountPresentation();
  const selection = useMemo(() => ({ databaseId }), [databaseId]);
  const { model, failed, refreshing } = useDatabase(identity, selection, online);
  const state = useDatabaseRow(model, selection, rowId, weekStartsOn);
  const [editing, setEditing] = useState<{ propertyId: string }>();
  const retainDraft = useCallback(() => model?.protectViewing(selection) ?? (() => undefined), [model, selection]);
  const editor = useRef<CellEditorHandle>(null);
  const window = state?.window;
  const row = window?.rows[0];
  const foreground = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  if (!window || !row || !model)
    return (
      <Text style={[styles.content, secondary]}>
        {refreshing || (model && !state) ? t("common.loading") : state?.failed || failed ? t("mobileSidebar.loadFailed") : t("mobileSidebar.accessLost")}
      </Text>
    );
  const { schema, rollupTargets } = window.info;
  const typedRow = { kind: "row", pageType: row.row.pageType };
  const pluginType = fallbackPageType(typedRow);
  const format = cellFormat(locale, dateOrder, { people: window.people, related: window.related, rollupTargets });
  return (
    <ScrollView style={styles.flex} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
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
        const reason = cellWriteReason(window.info, canEdit, prop, value, mark);
        const commit = async (value: CellValue, expected?: CellValue) => {
          await commitDatabaseCell(model, selection, window.info, canEdit, rowId, prop, value, cellValue(row, prop), expected);
          send();
        };
        return (
          <View key={prop.id} style={[styles.property, { borderColor: colors.separator[scheme] }]}>
            <Text style={[styles.label, secondary]}>{prop.name}</Text>
            <View style={styles.field}>
              {editing?.propertyId === prop.id && !reason ? (
                <CellEditor
                  prop={prop}
                  value={value}
                  format={format}
                  rowTitle={row.row.title}
                  editorRef={editor}
                  retainDraft={retainDraft}
                  draftSlot={model.cellDraft(selection, rowId, prop.id)}
                  commit={commit}
                  cancel={() => setEditing((current) => (current === editing ? undefined : current))}
                  returnKey={() => {
                    void editor.current?.submit().then((ok) => {
                      if (ok) setEditing(undefined);
                    });
                  }}
                />
              ) : (
                <DatabaseCell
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
              )}
            </View>
          </View>
        );
      })}
      {!openFull &&
        (pluginType ? <PluginPage type={pluginType} pageId={rowId} /> : hasDocumentBody(typedRow) ? <DownloadedPluginDocument pageId={rowId} otherwise={null} /> : null)}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: space[3], gap: space[1] },
  pageTitle: { fontSize: typography.stateTitle.size, fontWeight: "600" },
  openButton: { minHeight: hitTarget.min, justifyContent: "center" },
  property: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "stretch", borderBottomWidth: StyleSheet.hairlineWidth },
  label: { width: "40%", alignSelf: "center" },
  field: { flex: 1, minWidth: 0 },
});
