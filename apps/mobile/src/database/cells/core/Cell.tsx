import { memo } from "react";
import { Linking, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ViewStyle } from "react-native";
import { NativeCheckbox } from "../../../../modules/popover";
import { NativeShellSymbol } from "../../../../modules/shell";
import { SafeAreaView } from "react-native-safe-area-context";
import { type CellValue, type DatabaseProperty, type MessageKey } from "../../../reuse/database";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { colors, hitTarget, optionChip, radius, space, typography } from "../../../design/tokens";
import type { useCellDraftEditor } from "./useCellDraftEditor";
import { formatCell, markLabel, type CellFormat, type editKind } from "./value";
import type { CellMark } from "../../model";
import { notOffered, optionsToChoose, type OfferRow } from "../../offers";
import { optionName } from "../../schema/options";
import { optionMark } from "../../statusMark";

/** Whose text can hold the key of a row. */
const keyTypes: ReadonlySet<string> = new Set(["unique_id", "relation", "rollup"]);

type Action = { label: string; run: () => void };
type CellProps = {
  prop: DatabaseProperty;
  value: CellValue;
  /** Of an ID column: the row's key. */
  shownKey?: string;
  format: CellFormat;
  rowTitle: string;
  mark?: CellMark;
  reason?: MessageKey;
  selected?: boolean;
  onFocus?: () => void;
  onEdit?: () => void;
  rowActions?: readonly Action[];
  onMenu?: () => void;
  style?: ViewStyle;
  lines?: 1 | 2;
  /** A tap opens the row instead of editing (the title in a table). */
  opens?: boolean;
  /** Said after the value: that the row is blocked. */
  note?: string;
};

export const Cell = memo(function Cell({
  prop,
  value,
  shownKey,
  format,
  rowTitle,
  mark,
  reason,
  selected,
  onFocus,
  onEdit,
  rowActions,
  onMenu,
  style,
  lines = 1,
  opens,
  note,
}: CellProps) {
  const { scheme, t } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const text = formatCell(prop, value, format, account, shownKey) || (prop.type === "title" ? t("common.untitled") : "");
  const markText = mark && t(markLabel(mark));
  const checked = prop.type === "checkbox" && typeof value === "boolean";
  const spoken = checked
    ? t(value ? "group.checked" : "group.unchecked")
    : (keyTypes.has(prop.type) ? formatCell(prop, value, { ...format, spoken: true }, account, shownKey) : text) || t("cell.empty");
  const option = (prop.type === "select" || prop.type === "status") && prop.config.options?.find(({ id }) => id === value);
  const optionColor = option && option.color && optionChip[option.color];
  return (
    <Pressable
      style={[styles.cell, style, selected && { backgroundColor: colors.fillSelected[scheme], borderColor: colors.tint[scheme], borderWidth: 1 }]}
      accessible
      accessibilityRole={checked ? "checkbox" : onEdit ? "button" : "text"}
      accessibilityState={{ selected, checked: checked ? value === true : undefined, disabled: !!reason }}
      accessibilityLabel={[prop.name, rowTitle || t("common.untitled"), spoken, note, markText].filter(Boolean).join(", ")}
      accessibilityHint={opens ? t("common.open") : reason ? t(reason) : undefined}
      accessibilityActions={rowActions?.map(({ label }, index) => ({ name: String(index), label }))}
      onAccessibilityAction={rowActions && (({ nativeEvent }) => rowActions[Number(nativeEvent.actionName)]?.run())}
      onLongPress={onMenu}
      onPress={onEdit ?? onFocus}
    >
      {mark && (
        <Text style={{ color: colors.labelSecondary[scheme] }} allowFontScaling={false} aria-hidden>
          {mark.source === "missing" ? "◌" : mark.stale ? "◷" : "≈"}
        </Text>
      )}
      {prop.type === "checkbox" ? (
        <NativeCheckbox
          checked={value === true}
          color={colors.tint[scheme]}
          uncheckedColor={colors.labelSecondary[scheme]}
          style={styles.checkbox}
          accessibilityElementsHidden
          importantForAccessibility="no"
        />
      ) : (
        <Text
          numberOfLines={lines}
          style={[
            styles.value,
            { color: colors.labelPrimary[scheme] },
            optionColor && {
              color: optionColor.label[scheme],
              backgroundColor: optionColor.fill[scheme],
              paddingHorizontal: space[1],
              borderRadius: radius.chip,
            },
            ["number", "currency", "percent"].includes(prop.type) && styles.number,
          ]}
        >
          {optionMark(prop, option) + text || (mark ? "—" : "")}
        </Text>
      )}
      {prop.type === "url" && typeof value === "string" && /^https?:\/\//i.test(value) && (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={t("common.open") + ", " + value}
          hitSlop={space[1]}
          onPress={() => void Linking.openURL(value).catch(() => undefined)}
          style={styles.link}
        >
          <NativeShellSymbol name="arrow.up.right" color={colors.tint[scheme]} style={styles.linkGlyph} />
        </Pressable>
      )}
    </Pressable>
  );
});

type CoreEditorProps = Omit<ReturnType<typeof useCellDraftEditor>, "dismissEdit" | "unparsed" | "copyDraft" | "followsCell"> & {
  prop: DatabaseProperty;
  kind: ReturnType<typeof editKind>;
  label: string;
  spokenLabel: string;
  /** Where some options are offered for some rows only. */
  row?: OfferRow;
  close: () => void;
  returnKey: () => void;
};

export function CoreCellEditor({
  prop,
  kind,
  label,
  spokenLabel,
  row,
  input,
  change,
  error,
  recovered,
  submit,
  cancel: cancelEdit,
  blur,
  showError,
  close,
  returnKey,
}: CoreEditorProps) {
  const { scheme, t } = useAccountPresentation();
  const ink = { color: colors.labelPrimary[scheme] };
  const accent = { color: colors.tint[scheme] };

  function saveOption(choices: string[]) {
    change(choices);
    void submit().then((saved) => {
      if (saved) close();
    });
  }

  if (kind === "options") {
    const multiple = prop.type === "multi_select";
    const choices = input as string[];
    return (
      <Modal visible animationType="none" presentationStyle="formSheet" onRequestClose={cancelEdit}>
        <SafeAreaView style={[styles.options, { backgroundColor: colors.background[scheme] }]} accessibilityViewIsModal>
          <View style={styles.optionHeader}>
            <Text accessibilityRole="header" style={[styles.title, styles.value, ink]}>
              {label}
            </Text>
            <Pressable accessibilityRole="button" onPress={cancelEdit} style={styles.option}>
              <Text style={accent}>{t("common.cancel")}</Text>
            </Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled">
            <Pressable accessibilityRole="button" style={styles.option} onPress={() => saveOption([])}>
              <Text style={accent}>{t("cell.empty")}</Text>
            </Pressable>
            {(row ? optionsToChoose(prop, choices, row) : (prop.config.options ?? [])).map((option) => {
              const selected = choices.includes(option.id);
              const mark = notOffered(option, row, t);
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole={multiple ? "checkbox" : "button"}
                  accessibilityState={multiple ? { checked: selected } : { selected }}
                  style={styles.option}
                  onPress={() => {
                    if (multiple) change(selected ? choices.filter((id) => id !== option.id) : [...choices, option.id]);
                    else saveOption([option.id]);
                  }}
                >
                  <Text style={ink}>
                    {selected ? "✓  " : ""}
                    {optionName(option, t)}
                  </Text>
                  {mark && <Text style={{ color: colors.labelSecondary[scheme] }}>{mark}</Text>}
                </Pressable>
              );
            })}
          </ScrollView>
          {error && (
            <Text style={ink} accessibilityLiveRegion="polite">
              {t(error)}
            </Text>
          )}
          {multiple && (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                void submit().then((ok) => {
                  if (ok) close();
                });
              }}
              style={styles.option}
            >
              <Text style={accent}>{t("common.save")}</Text>
            </Pressable>
          )}
        </SafeAreaView>
      </Modal>
    );
  }
  return (
    <View style={[styles.editor, { borderColor: error ? colors.danger[scheme] : colors.tint[scheme], backgroundColor: colors.background[scheme] }]}>
      <TextInput
        autoFocus
        accessibilityLabel={spokenLabel}
        accessibilityHint={error ? t(error) : recovered ? t("mobileDatabase.recoveredDraft") : undefined}
        value={input as string}
        onChangeText={change}
        autoCapitalize={prop.type === "title" || prop.type === "text" ? "sentences" : "none"}
        autoCorrect={prop.type === "title" || prop.type === "text"}
        inputMode={
          prop.type === "email"
            ? "email"
            : prop.type === "phone"
              ? "tel"
              : prop.type === "url"
                ? "url"
                : prop.type === "number" || prop.type === "currency" || prop.type === "percent"
                  ? "decimal"
                  : "text"
        }
        returnKeyType="done"
        submitBehavior="submit"
        onSubmitEditing={returnKey}
        onBlur={blur}
        style={[styles.value, styles.input, ink]}
        selectionColor={colors.tint[scheme]}
      />
      {error && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(error)}
          onPress={() => (error === "mobileSidebar.syncConflicted" ? void submit() : showError(error, input))}
          style={styles.cancel}
        >
          <Text style={{ color: colors.danger[scheme] }}>!</Text>
        </Pressable>
      )}
      <Pressable accessibilityRole="button" accessibilityLabel={t("common.cancel")} onPress={cancelEdit} hitSlop={space[1]} style={styles.cancel}>
        <Text style={accent}>×</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  cell: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[1], paddingHorizontal: space[2], overflow: "hidden" },
  value: { flexShrink: 1, fontSize: typography.contentBody.size },
  title: { fontWeight: "600" },
  number: { fontVariant: ["tabular-nums"], textAlign: "right", flex: 1 },
  checkbox: { width: 22, height: 22 },
  link: { marginLeft: "auto", minWidth: 28, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center" },
  linkGlyph: { width: 16, height: 16 },
  editor: { flex: 1, borderWidth: 1, flexDirection: "row", alignItems: "center", overflow: "hidden" },
  input: { flex: 1, paddingHorizontal: space[2], minWidth: 0 },
  cancel: { paddingHorizontal: space[2], justifyContent: "center", minHeight: hitTarget.min },
  options: { flex: 1, padding: space[4], gap: space[2] },
  optionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" },
  option: { minHeight: hitTarget.min, justifyContent: "center", paddingVertical: space[2], paddingHorizontal: space[2] },
});
