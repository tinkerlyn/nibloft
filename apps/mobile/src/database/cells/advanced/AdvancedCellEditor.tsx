import { useRef } from "react";
import { KeyboardAvoidingView, Modal, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { colors, space, typography } from "../../../design/tokens";
import { valueSchema, type CellValue, type DatabaseProperty, type DateValue, type FileValue, type MessageKey } from "../../../reuse/database";
import { DatabaseKeys, type GridKeysHandle } from "../../table/DatabaseKeys";
import type { DraftInput } from "../core/drafts";
import type { CellFormat } from "../core/value";
import { EditorButton, EditorText } from "./controls";
import { dateDraft } from "./date";
import { readDateDraft, readRelationDraft } from "./draft";
import { DateFields } from "./DateFields";
import { FileFields } from "./FileFields";
import { PersonFields } from "./PersonFields";
import { RelationFields } from "./RelationFields";
import { linkLimit } from "./registry";

type Props = {
  prop: DatabaseProperty;
  rowId?: string;
  rowTitle?: string;
  value: CellValue;
  format: CellFormat;
  input: DraftInput;
  error?: MessageKey;
  recovered: boolean;
  showError: (key: MessageKey, input: DraftInput) => void;
  cancelEdit: () => void;
  dismissEdit: () => void;
  unparsed?: DraftInput;
  copyDraft: () => void;
  /** The draft follows the cell's current value while the editor is open (file cells). */
  followsCell?: boolean;
  change: (input: DraftInput) => void;
  save: () => void;
  blur: () => void;
  returnKey: () => void;
  tabKey?: (key: "tab" | "backtab") => void;
};

export function AdvancedCellEditor({
  prop,
  rowId,
  rowTitle,
  value,
  format,
  input,
  error,
  recovered,
  showError,
  cancelEdit,
  dismissEdit,
  change,
  save,
  blur,
  returnKey,
  tabKey,
  unparsed,
  copyDraft,
  followsCell,
}: Props) {
  const { t, scheme, dateOrder } = useAccountPresentation();
  const keys = useRef<GridKeysHandle>(null);
  const label = t("mobileDatabase.editing", { property: prop.name });
  const date = prop.type === "date" ? readDateDraft(input, prop, dateOrder) : undefined;
  const relation = prop.type === "relation" ? readRelationDraft(input) : undefined;
  let draft = value;
  if (prop.type !== "date" && typeof input === "string") {
    try {
      const parsed = valueSchema(prop.type).safeParse(JSON.parse(input));
      if (parsed.success) draft = parsed.data;
    } catch {
      /* Leave the unreadable draft intact for Copy. */
    }
  }
  const setValue = (next: CellValue) => change(JSON.stringify(next));

  // Route the swipe attempt to JS before UIKit dismisses the sheet or blurs a field.
  return (
    <Modal
      visible
      animationType="none"
      presentationStyle="formSheet"
      allowSwipeDismissal={false}
      onRequestClose={dismissEdit}
      onShow={() => {
        void keys.current?.activateGrid().catch(() => undefined);
      }}
    >
      <SafeAreaView style={[styles.flex, { backgroundColor: colors.background[scheme] }]} accessibilityViewIsModal onAccessibilityEscape={cancelEdit}>
        <KeyboardAvoidingView style={styles.flex} behavior="padding">
          <DatabaseKeys
            ref={keys}
            style={styles.flex}
            editing={false}
            onGridKey={({ nativeEvent: { key } }) => {
              if (key === "escape") cancelEdit();
              else if (key === "return") returnKey();
              else if (key === "tab" || key === "backtab") tabKey?.(key);
            }}
          >
            <ScrollView keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
              <Text accessibilityRole="header" maxFontSizeMultiplier={2} style={[styles.heading, { color: colors.labelPrimary[scheme] }]}>
                {label}
              </Text>
              {rowTitle && <EditorText tone="secondary">{rowTitle}</EditorText>}
              {typeof unparsed === "string" && (
                <View>
                  <EditorText tone="secondary">{unparsed}</EditorText>
                  <EditorButton label={t("common.copy")} onPress={copyDraft} />
                </View>
              )}
              {prop.type === "date" && (
                <DateFields
                  draft={date ?? dateDraft(value as DateValue | null)}
                  setDraft={(next) => change(JSON.stringify(next))}
                  onBlur={blur}
                  submit={returnKey}
                />
              )}
              {prop.type === "person" && (
                <PersonFields
                  rowId={rowId}
                  value={draft as string[] | null}
                  limit={linkLimit(prop)}
                  people={format.people}
                  setValue={setValue}
                  onBlur={blur}
                  submit={returnKey}
                />
              )}
              {prop.type === "relation" && (
                <RelationFields
                  prop={prop}
                  value={relation ? relation.value : (value as string[] | null)}
                  relatedRows={relation?.relatedRows ?? []}
                  setValue={(value, relatedRows) => change(JSON.stringify({ value, relatedRows }))}
                  onBlur={blur}
                  submit={returnKey}
                />
              )}
              {prop.type === "file" && (
                <FileFields
                  prop={prop}
                  rowId={rowId}
                  rowTitle={rowTitle}
                  value={draft as FileValue[] | null}
                  cell={value as FileValue[] | null}
                  followsCell={followsCell}
                  setValue={setValue}
                />
              )}
              {recovered && <EditorText tone="secondary">{t("mobileDatabase.recoveredDraft")}</EditorText>}
              {error && <EditorButton label={t(error)} onPress={() => (error === "mobileSidebar.syncConflicted" ? save() : showError(error, input))} />}
            </ScrollView>
            <View style={[styles.footer, { borderColor: colors.separator[scheme] }]}>
              <EditorButton label={t("common.cancel")} onPress={cancelEdit} />
              <EditorButton label={t("common.save")} onPress={save} />
            </View>
          </DatabaseKeys>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: space[4], gap: space[2] },
  heading: { fontSize: typography.stateTitle.size, fontWeight: typography.stateTitle.weight },
  footer: { flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", padding: space[2], borderTopWidth: StyleSheet.hairlineWidth },
});
