import { type ComponentRef, useRef, useState } from "react";
import { Alert, Modal, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSheetBar, NativeSheetContent } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { Banner } from "../search/states";
import { captureInput } from "../reuse/capture";
import { nativePageId } from "../sync/native";
import type { Capture, CaptureQueue } from "./queue";

type Props = { queue?: CaptureQueue; edit?: Capture; destination: string; supported: boolean; close(): void };
const empty = { text: "", title: "", url: "" };

export function CaptureSheet({ queue, edit, destination, supported, close }: Props) {
  const { scheme, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const field = useRef<ComponentRef<typeof TextInput>>(null);
  const id = useRef<string>(undefined);
  const writing = useRef(false);
  const confirming = useRef(false);
  const initial = { text: edit?.input.text ?? "", title: edit?.input.title ?? "", url: edit?.input.url ?? "" };
  const [values, setValues] = useState(initial);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<"saved" | "failed">();
  const valid = captureInput.safeParse(values).success;
  const dirty = values.text !== initial.text || values.title !== initial.title || values.url !== initial.url;

  function dismiss() {
    if (writing.current || confirming.current) return;
    if (!dirty) return close();
    confirming.current = true;
    Alert.alert(t("mobileCapture.discardTitle"), t("mobileCapture.discardMessage"), [
      {
        text: t("mobileCapture.keepEditing"),
        style: "cancel",
        onPress: () => {
          confirming.current = false;
        },
      },
      { text: t("mobileCapture.discard"), style: "destructive", onPress: close },
    ]);
  }

  async function submit() {
    if (!queue || writing.current || !valid) return;
    writing.current = true;
    setPending(true);
    setStatus(undefined);
    try {
      id.current ??= nativePageId();
      if (edit) {
        if (!(await queue.edit(edit.id, values, id.current))) throw new Error();
        close();
      } else {
        await queue.confirm(values, id.current);
        id.current = undefined;
        setValues(empty);
        setStatus("saved");
        field.current?.focus();
      }
    } catch {
      setStatus("failed");
    } finally {
      writing.current = false;
      setPending(false);
    }
  }

  const foreground = { color: colors.labelPrimary[scheme] };
  const border = { borderColor: colors.separator[scheme] };
  const disabled = pending || !queue || !valid;
  const change = (key: keyof typeof empty, value: string) => {
    setValues((previous) => ({ ...previous, [key]: value }));
    if (status) setStatus(undefined);
  };

  return (
    <Modal onRequestClose={dismiss} allowSwipeDismissal={!dirty && !pending} presentationStyle="formSheet" animationType="slide">
      <SafeAreaView style={{ flex: 1, backgroundColor: colors.background[scheme] }}>
        <NativeSheetContent
          style={styles.content}
          prefersLargeDetent={fontScale >= 1.8}
          acceptsSubmit
          onAccessibilityEscape={dismiss}
          onSheetCommand={({ nativeEvent }) => (nativeEvent.command === "close" ? dismiss() : void submit())}
        >
          <NativeSheetBar
            style={styles.bar}
            title={t(edit ? "mobileCapture.edit" : "inbox.capture")}
            cancel={t("common.cancel")}
            primary={t(edit ? "common.save" : "inbox.add")}
            canSubmit={!disabled}
            onSheetCommand={({ nativeEvent }) => (nativeEvent.command === "close" ? dismiss() : void submit())}
          />
          <ScrollView contentContainerStyle={styles.sheet} keyboardShouldPersistTaps="handled">
            <Text style={foreground}>{t("capture.goesTo", { title: destination })}</Text>
            {!supported && <Banner glyph="tray" message={t("mobileCapture.unsupported")} />}
            <TextInput
              ref={field}
              autoFocus
              accessibilityLabel={t("mobileCapture.note")}
              placeholder={t("inbox.placeholder")}
              placeholderTextColor={colors.labelSecondary[scheme]}
              multiline
              maxLength={100_000}
              value={values.text}
              onChangeText={(text) => change("text", text)}
              style={[styles.input, styles.note, foreground, border]}
            />
            <TextInput
              accessibilityLabel={t("mobileCapture.title")}
              placeholder={t("mobileCapture.title")}
              placeholderTextColor={colors.labelSecondary[scheme]}
              maxLength={500}
              value={values.title}
              onChangeText={(text) => change("title", text)}
              style={[styles.input, foreground, border]}
            />
            <TextInput
              accessibilityLabel={t("mobileCapture.link")}
              placeholder={t("mobileCapture.link")}
              placeholderTextColor={colors.labelSecondary[scheme]}
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={4000}
              value={values.url}
              onChangeText={(text) => change("url", text)}
              style={[styles.input, foreground, border]}
            />
            {status && (
              <Text accessibilityRole="alert" style={foreground}>
                {t(status === "saved" ? "mobileCapture.saved" : "mobileCapture.failed")}
              </Text>
            )}
          </ScrollView>
        </NativeSheetContent>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  content: { flex: 1, paddingTop: space[2] },
  bar: { height: 50 },
  sheet: { gap: space[2], padding: space[4] },
  input: { minHeight: hitTarget.min, padding: space[2], borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.control, fontSize: typography.button.size },
  note: { minHeight: 116, textAlignVertical: "top" },
});
