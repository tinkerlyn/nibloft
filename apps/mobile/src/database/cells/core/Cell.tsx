import { memo, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from "react";
import { AccessibilityInfo, Alert, AppState, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ViewStyle } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { type CellValue, type DatabaseProperty, type MessageKey } from "../../../reuse/database";
import { useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { colors, hitTarget, optionChip, radius, space, typography } from "../../../design/tokens";
import { createEditSession } from "./editSession";
import type { CellDraft, CellDraftSlot, DraftInput } from "./drafts";
import { editKind, editText, formatCell, markLabel, parseCellText, type CellFormat } from "./value";
import type { CellMark } from "../../model";

type Action = { label: string; run: () => void };
type CellProps = {
  prop: DatabaseProperty;
  value: CellValue;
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
};

export const Cell = memo(function Cell({
  prop,
  value,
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
}: CellProps) {
  const { scheme, t } = useAccountPresentation();
  const text = formatCell(prop, value, format) || (prop.type === "title" ? t("common.untitled") : "");
  const markText = mark && t(markLabel(mark));
  const checked = prop.type === "checkbox" && typeof value === "boolean";
  const spoken = checked ? t(value ? "group.checked" : "group.unchecked") : text || t("cell.empty");
  const option = (prop.type === "select" || prop.type === "status") && prop.config.options?.find(({ id }) => id === value);
  const optionColor = option && option.color && optionChip[option.color];
  return (
    <Pressable
      style={[styles.cell, style, selected && { backgroundColor: colors.fillSelected[scheme], borderColor: colors.tint[scheme], borderWidth: 1 }]}
      accessible
      accessibilityRole={checked ? "checkbox" : onEdit ? "button" : "text"}
      accessibilityState={{ selected, checked: checked ? value === true : undefined, disabled: !!reason }}
      accessibilityLabel={[prop.name, rowTitle || t("common.untitled"), spoken, markText].filter(Boolean).join(", ")}
      accessibilityHint={reason ? t(reason) : undefined}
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
          prop.type === "title" && styles.title,
          ["number", "currency", "percent"].includes(prop.type) && styles.number,
        ]}
      >
        {text || (mark ? "—" : "")}
      </Text>
    </Pressable>
  );
});

export type CellEditorHandle = { submit: () => Promise<boolean>; cancel: () => void };

type EditorProps = {
  prop: DatabaseProperty;
  value: CellValue;
  format: CellFormat;
  editorRef?: Ref<CellEditorHandle>;
  rowTitle?: string;
  commit: (value: CellValue) => Promise<void>;
  cancel: () => void;
  returnKey: () => void;
  retainDraft?: () => () => void;
  draftSlot?: CellDraftSlot;
};

export function CellEditor({ prop, value, format, editorRef, rowTitle, commit, cancel, returnKey, retainDraft, draftSlot }: EditorProps) {
  const { scheme, t, dateOrder } = useAccountPresentation();
  const [slot] = useState(draftSlot);
  const [initial] = useState(value);
  const kind = editKind(prop, initial);
  const [recovery] = useState(() => {
    try {
      const entry = slot?.read();
      return { draft: entry && ((kind === "options") === Array.isArray(entry.input)) ? entry : undefined, failed: false };
    } catch {
      return { failed: true };
    }
  });
  const [error, setError] = useState<MessageKey | undefined>(() => recovery.failed ? "mobileSidebar.editFailed" : undefined);
  const [session] = useState(() => createEditSession(initial, slot?.fingerprint, recovery.draft?.base));
  const [input, setInput] = useState<DraftInput>(() => {
    if (recovery.draft) return recovery.draft.input;
    if (kind !== "options") return editText(prop, initial, format);
    if (typeof initial === "string") return [initial];
    return Array.isArray(initial) ? initial.filter((id): id is string => typeof id === "string") : [];
  });
  const inputRef = useRef(input);
  const dirty = useRef(Boolean(recovery.draft));
  const checkpoint = useRef(recovery.draft);
  const savedWhileTyping = useRef<{ before: CellValue; after: CellValue } | undefined>(undefined);
  const pending = useRef<{ input: DraftInput; result: Promise<boolean> } | undefined>(undefined);
  const mounted = useRef(false);
  const latest = useRef<{ submit: (reason?: "unmount" | "background" | "replace") => Promise<boolean>; close: () => void; discard: () => void } | undefined>(undefined);
  const ink = { color: colors.labelPrimary[scheme] };
  const accent = { color: colors.tint[scheme] };
  const label = t("mobileDatabase.editing", { property: prop.name });
  const spokenLabel = rowTitle ? label + ", " + rowTitle : label;

  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(spokenLabel);
  }, [spokenLabel]);

  function showError(key: MessageKey, input: DraftInput) {
    const text = Array.isArray(input) ? input.join(", ") : input;
    Alert.alert(t(key), recovery.draft || checkpoint.current ? t("mobileDatabase.recoveredDraft") : undefined, [
      ...(slot ? [{ text: t("common.copy"), onPress: () => void slot.copy(text).catch(() => undefined) }] : []),
      { text: t("common.close") },
    ]);
  }

  function refuse(key: MessageKey, input: DraftInput, reason?: "unmount" | "background" | "replace") {
    if (!mounted.current) showError(key, input);
    else {
      setError(key);
      AccessibilityInfo.announceForAccessibility(t(key));
      if (key === "mobileSidebar.syncConflicted" && reason !== "background") {
        Alert.alert(t(key), undefined, [
          { text: t("common.cancel"), style: "cancel" },
          { text: t("mobileDiscussion.keepServer"), onPress: () => latest.current?.discard() },
          {
            text: t("mobileDatabase.replaceValue"),
            onPress: () => void latest.current?.submit("replace").then((saved) => { if (saved && mounted.current) latest.current?.close(); }),
          },
        ]);
      }
    }
    return false;
  }

  function persist(input: DraftInput) {
    if (!slot) return;
    const entry: CellDraft = { base: session.base, input };
    try {
      // Checkpoint while the app is active. iOS can terminate before an AppState callback reaches JS.
      slot.write(entry);
      checkpoint.current = entry;
    } catch {
      if (mounted.current) setError("mobileSidebar.editFailed");
      else showError("mobileSidebar.editFailed", input);
    }
  }

  function clearDraft() {
    if (!slot || !checkpoint.current) return;
    try {
      if (JSON.stringify(slot.read()) === JSON.stringify(checkpoint.current)) slot.write(null);
      checkpoint.current = undefined;
    } catch {
      showError("mobileSidebar.editFailed", inputRef.current);
    }
  }

  function change(input: DraftInput) {
    setError(undefined);
    inputRef.current = input;
    dirty.current = true;
    persist(input);
    setInput(input);
  }

  async function save(input: DraftInput, reason?: "unmount" | "background" | "replace") {
    const candidate = Array.isArray(input)
      ? prop.type === "multi_select" ? (input.length ? input : null) : (input[0] ?? null)
      : !recovery.draft && input === editText(prop, initial, format)
        ? initial
        : parseCellText(prop, input, format.numberLocale, dateOrder);
    // The journal can finish before the view delivers its optimistic value as a prop.
    const justSaved = savedWhileTyping.current;
    const current = justSaved && JSON.stringify(value) === JSON.stringify(justSaved.before) ? justSaved.after : value;
    const outcome = await session.submit(current, candidate, commit, reason === "replace");
    if (outcome === "saved" || outcome === "unchanged") {
      if (inputRef.current !== input) {
        const nextBase = outcome === "saved" ? candidate! : current;
        if (outcome === "saved") savedWhileTyping.current = { before: value, after: nextBase };
        session.continueFrom(nextBase);
        persist(inputRef.current);
        return false;
      }
      clearDraft();
      dirty.current = false;
      if (outcome === "saved") AccessibilityInfo.announceForAccessibility(t("common.saved"));
      return true;
    }
    if (outcome === "invalid") return refuse(["number", "currency", "percent"].includes(prop.type) ? "cell.invalidNumber" : "mobileDatabase.invalidValue", input, reason);
    if (outcome === "conflict") return refuse("mobileSidebar.syncConflicted", input, reason);
    if (outcome === "failed") return refuse("mobileSidebar.editFailed", input, reason);
    return false;
  }

  function submit(reason?: "unmount" | "background" | "replace"): Promise<boolean> {
    const active = pending.current;
    if (active) {
      return active.result.then(() => {
        const leaving = reason === "unmount" || reason === "background";
        if (leaving && dirty.current && active.input !== inputRef.current) return latest.current?.submit(reason) ?? false;
        return false;
      });
    }
    const input = inputRef.current;
    const result = save(input, reason).finally(() => { pending.current = undefined; });
    pending.current = { input, result };
    return result;
  }

  function saveOption(choices: string[]) {
    change(choices);
    void submit().then((saved) => { if (saved && mounted.current) cancel(); });
  }

  function cancelEdit() {
    session.cancel();
    dirty.current = false;
    clearDraft();
    cancel();
  }

  useLayoutEffect(() => {
    latest.current = { submit, close: cancel, discard: cancelEdit };
  });
  useEffect(() => {
    let suspending = false;
    const subscription = AppState.addEventListener("change", async (state) => {
      if ((state !== "inactive" && state !== "background") || suspending || !dirty.current) return;
      suspending = true;
      const save = async () => {
        if (await latest.current?.submit("background") && mounted.current) latest.current?.close();
      };
      try {
        if (slot) await slot.background(save);
        else await save();
      } finally {
        suspending = false;
      }
    });
    return () => subscription.remove();
  }, [slot]);
  useLayoutEffect(() => {
    mounted.current = true;
    const release = retainDraft?.();
    return () => {
      mounted.current = false;
      // React can immediately remount effects in development. Only a genuine removal closes this draft.
      queueMicrotask(() => {
        if (mounted.current) {
          release?.();
          return;
        }
        const editor = latest.current;
        if (editor) void editor.submit("unmount").finally(release);
        else release?.();
        editor?.close();
      });
    };
  }, [kind, retainDraft]);
  useImperativeHandle(editorRef, () => ({ submit, cancel: cancelEdit }));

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
            <Pressable
              accessibilityRole="button"
              style={styles.option}
              onPress={() => saveOption([])}
            >
              <Text style={accent}>{t("cell.empty")}</Text>
            </Pressable>
            {prop.config.options?.map((option) => {
              const selected = choices.includes(option.id);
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
                    {option.name}
                  </Text>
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
                  if (ok) cancel();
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
        accessibilityHint={error ? t(error) : recovery.draft ? t("mobileDatabase.recoveredDraft") : undefined}
        value={input as string}
        onChangeText={change}
        autoCapitalize={prop.type === "title" || prop.type === "text" ? "sentences" : "none"}
        autoCorrect={prop.type === "title" || prop.type === "text"}
        inputMode={prop.type === "email" ? "email" : prop.type === "phone" ? "tel" : prop.type === "url" ? "url" : "text"}
        returnKeyType="done"
        submitBehavior="submit"
        onSubmitEditing={returnKey}
        onBlur={() => {
          void submit().then((saved) => {
            if (saved && mounted.current) cancel();
          });
        }}
        style={[styles.value, styles.input, ink]}
        selectionColor={colors.tint[scheme]}
      />
      {error && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(error)}
          onPress={() => error === "mobileSidebar.syncConflicted" ? void submit() : showError(error, input)}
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
  editor: { flex: 1, borderWidth: 1, flexDirection: "row", alignItems: "center", overflow: "hidden" },
  input: { flex: 1, paddingHorizontal: space[2], minWidth: 0 },
  cancel: { paddingHorizontal: space[2], justifyContent: "center", minHeight: hitTarget.min },
  options: { flex: 1, padding: space[4], gap: space[2] },
  optionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" },
  option: { minHeight: hitTarget.min, justifyContent: "center", paddingVertical: space[2], paddingHorizontal: space[2] },
});
